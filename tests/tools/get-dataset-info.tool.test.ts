/**
 * @fileoverview Tests for oecd_get_dataset_info tool.
 * @module tests/tools/get-dataset-info.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { oecdGetDatasetInfo } from '@/mcp-server/tools/definitions/get-dataset-info.tool.js';
import { UpstreamBudget } from '@/services/oecd-http/upstream-budget.js';
import {
  getStructureService,
  initStructureService,
} from '@/services/oecd-structure/oecd-structure-service.js';
import { declaredRecovery, toolWireError, toolWireFailure } from '../helpers/error-contract.js';
import { cacheableJson, noResultsFound } from '../helpers/oecd-response.js';
import {
  installScriptedFetch,
  json,
  observe,
  PROXY_PAGE,
  runUntil,
  type ScriptedAnswer,
  type ScriptedFetch,
  STALL,
} from '../helpers/scripted-fetch.js';

/** Answer every request with a fresh copy of one response — a body reads once. */
function respondWith(build: Response): void {
  const init = {
    headers: build.headers,
    status: build.status,
    statusText: build.statusText,
  };
  const body = build.clone().text();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async () => new Response(await body, init)),
  );
}

const FAKE_BASE = 'https://fake.oecd.test';

// Real API format: positions are 0-based, enumeration is a string URN, timeDimensions is an array.
const DSD_RESPONSE = {
  data: {
    dataStructures: [
      {
        annotations: [],
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'FREQ',
                position: 0,
                name: 'Frequency',
                localRepresentation: {
                  enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_FREQ(1.0)',
                },
              },
              {
                id: 'REF_AREA',
                position: 1,
                name: { en: 'Reference Area' },
                localRepresentation: {
                  enumeration:
                    'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD.SDD.NAD:CL_AREA(1.0)',
                },
              },
              {
                id: 'MEASURE',
                position: 2,
                name: 'Measure',
                localRepresentation: {},
              },
            ],
            timeDimensions: [
              {
                id: 'TIME_PERIOD',
                name: { en: 'Time Period' },
              },
            ],
          },
        },
      },
    ],
  },
};

describe('oecdGetDatasetInfo', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
    respondWith(Response.json(DSD_RESPONSE));
  });

  it('returns dimensions and time dimension for a valid flow_ref', async () => {
    const ctx = createMockContext({ errors: oecdGetDatasetInfo.errors });
    const input = oecdGetDatasetInfo.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
    });
    const result = await oecdGetDatasetInfo.handler(input, ctx);

    expect(result.source).toBe('OECD');
    expect(result.flow_ref).toBe('OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I');
    expect(result.dimensions).toHaveLength(3);
    expect(result.dimensions[0]).toMatchObject({ id: 'FREQ', position: 1, name: 'Frequency' });
    expect(result.dimensions[1]).toMatchObject({
      id: 'REF_AREA',
      position: 2,
      codelist_ref: 'OECD.SDD.NAD,CL_AREA',
    });
    expect(result.time_dimension).toMatchObject({ id: 'TIME_PERIOD' });
    // key_example should have 2 dots for 3 dimensions
    expect(result.key_example.split('.').length).toBe(3);
  });

  it('throws ctx.fail(invalid_flow_ref) for malformed flow_ref', async () => {
    const input = oecdGetDatasetInfo.input.parse({ flow_ref: 'BAD_FORMAT' });
    await expect(toolWireError(oecdGetDatasetInfo, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_flow_ref',
        recovery: { hint: declaredRecovery(oecdGetDatasetInfo, 'invalid_flow_ref') },
      },
    });
  });

  it('names a throttled structure read rate_limited with a wait-it-out hint', async () => {
    // OECD charges one throttle budget across the data and structure endpoints,
    // so a refused structure read is an ordinary outcome — and the hint matters
    // most here, since withRetry has already spent its attempts and its backoff
    // by the time the refusal surfaces.
    respondWith(
      new Response(
        'You have exceeded the number of requests currently permitted in the OECD Data API.',
        { status: 429, headers: { 'retry-after': '99999' } },
      ),
    );
    const input = oecdGetDatasetInfo.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
    });

    await expect(toolWireError(oecdGetDatasetInfo, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: {
        reason: 'rate_limited',
        retryable: true,
        recovery: { hint: declaredRecovery(oecdGetDatasetInfo, 'rate_limited') },
      },
    });
  });

  it('names an exhausted outage upstream_unavailable', async () => {
    respondWith(new Response('boom', { status: 503 }));
    const input = oecdGetDatasetInfo.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
    });

    await expect(toolWireError(oecdGetDatasetInfo, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'upstream_unavailable',
        retryable: true,
        recovery: { hint: declaredRecovery(oecdGetDatasetInfo, 'upstream_unavailable') },
      },
    });
  }, 20_000);

  it('names a status it does not model upstream_error rather than passing the code bare', async () => {
    // An Unauthorized on a keyless public API tells the caller nothing about
    // what to do next. The reason and its hint do.
    respondWith(new Response('Unauthorized', { status: 401 }));
    const input = oecdGetDatasetInfo.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
    });

    await expect(toolWireError(oecdGetDatasetInfo, input)).resolves.toMatchObject({
      data: {
        reason: 'upstream_error',
        recovery: { hint: declaredRecovery(oecdGetDatasetInfo, 'upstream_error') },
      },
    });
  });

  it('throws ctx.fail(dataflow_not_found) when DSD response is empty', async () => {
    respondWith(Response.json({ data: { dataStructures: [] } }));
    const ctx = createMockContext({ errors: oecdGetDatasetInfo.errors });
    const input = oecdGetDatasetInfo.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_MISSING@DF_MISSING',
    });
    await expect(oecdGetDatasetInfo.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dataflow_not_found' },
    });
  });

  it('throws ctx.fail(dataflow_not_found) when datastructure is missing from the 200 response', async () => {
    // A dataflow entry with no datastructure beside it and no external
    // reference to follow resolves nowhere, which the service reports as a
    // NotFound the tool maps to its contract entry.
    respondWith(
      Response.json({ data: { dataflows: [{ agencyID: 'OECD.SDD.NAD', id: 'DSD_X@DF_X' }] } }),
    );
    const ctx = createMockContext({ errors: oecdGetDatasetInfo.errors });
    const input = oecdGetDatasetInfo.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_X@DF_X',
    });
    await expect(oecdGetDatasetInfo.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dataflow_not_found' },
    });
  });

  it('rejects a flow_ref carrying path characters', async () => {
    const ctx = createMockContext({ errors: oecdGetDatasetInfo.errors });
    const input = oecdGetDatasetInfo.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@../../etc/passwd',
    });
    await expect(oecdGetDatasetInfo.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_flow_ref' },
    });
  });

  it('formats output with dimension table and key example', () => {
    const output = {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimensions: [
        { id: 'FREQ', name: 'Frequency', position: 1, codelist_ref: 'OECD,CL_FREQ' },
        { id: 'REF_AREA', name: 'Reference Area', position: 2, codelist_ref: undefined },
      ],
      time_dimension: { id: 'TIME_PERIOD', name: 'Time Period', position: 3 },
      key_example: '.',
      source: 'OECD' as const,
    };
    const blocks = oecdGetDatasetInfo.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('FREQ');
    expect(text).toContain('REF_AREA');
    expect(text).toContain('TIME_PERIOD');
    expect(text).toContain('Source: OECD');
  });

  it('returns name, full description with links, and resources on both surfaces with zero extra requests', async () => {
    const http = createFetchMock();
    http.install();
    try {
      const flowRef = 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I';
      const refUrl = `${FAKE_BASE}/dataflow/OECD.SDD.NAD/DSD_NAAG@DF_NAAG_I?references=datastructure`;
      http.route({
        match: refUrl,
        respond: () =>
          Response.json({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.SDD.NAD',
                  id: 'DSD_NAAG@DF_NAAG_I',
                  name: 'National Accounts *at a Glance*',
                  description:
                    '<p>Quarterly GDP growth (*real* &amp; _adjusted_ &lt;5%). See ' +
                    '<a href="https://webfs-sdd.oecd.org/files/QNA Guide (2026).pdf">QNA [User] Guide</a> ' +
                    'or <a href="mailto: STAT.Contact@oecd.org">STAT.Contact@oecd.org</a>.</p>',
                  annotations: [
                    {
                      type: 'EXT_RESOURCE',
                      text: 'Bulk *ZIP*|https://webfs-sti.oecd.org/EXGR.zip',
                    },
                    {
                      type: 'EXT_RESOURCE',
                      text: 'Excel File|https://webfs-ctp.oecd.org/itid.xlsx|https://upload.wikimedia.org/icon.svg',
                    },
                  ],
                },
              ],
              dataStructures: DSD_RESPONSE.data.dataStructures,
            },
          }),
      });
      initStructureService();

      const result = await runToolContract(oecdGetDatasetInfo, { flow_ref: flowRef });

      expect(result.isError).toBeFalsy();
      expect(http.calls.map((c) => c.request.url)).toEqual([refUrl]);
      expect(result.structuredContent).toMatchObject({
        flow_ref: flowRef,
        name: 'National Accounts *at a Glance*',
        description:
          'Quarterly GDP growth (*real* & _adjusted_ <5%). See ' +
          '[QNA \\[User\\] Guide](https://webfs-sdd.oecd.org/files/QNA%20Guide%20%282026%29.pdf) ' +
          'or [STAT.Contact@oecd.org](mailto:STAT.Contact@oecd.org).',
        resources: [
          { label: 'Bulk *ZIP*', url: 'https://webfs-sti.oecd.org/EXGR.zip' },
          { label: 'Excel File', url: 'https://webfs-ctp.oecd.org/itid.xlsx' },
        ],
      });

      const md = new MarkdownIt({ html: true });
      const text = (result.content[0] as { text: string }).text;
      const tokens = md.parse(text, {});
      const inlineChildren = tokens.flatMap((t) => t.children ?? []);
      const links = inlineChildren
        .map((t, i) =>
          t.type === 'link_open'
            ? { href: t.attrGet('href'), label: inlineChildren[i + 1]?.content }
            : null,
        )
        .filter((x) => x !== null);

      expect(links).toEqual([
        {
          href: 'https://webfs-sdd.oecd.org/files/QNA%20Guide%20%282026%29.pdf',
          label: 'QNA [User] Guide',
        },
        {
          href: 'mailto:STAT.Contact@oecd.org',
          label: 'STAT.Contact@oecd.org',
        },
        {
          href: 'https://webfs-sti.oecd.org/EXGR.zip',
          label: 'Bulk *ZIP*',
        },
        {
          href: 'https://webfs-ctp.oecd.org/itid.xlsx',
          label: 'Excel File',
        },
      ]);
      // Plain text punctuation in name, description, and resource labels must not turn into emphasis or raw HTML.
      expect(inlineChildren.some((t) => t.type === 'em_open')).toBe(false);
      expect(inlineChildren.some((t) => t.type === 'html_inline')).toBe(false);
      const renderedText = inlineChildren
        .map((t) => (t.type === 'text' || t.type === 'code_inline' ? t.content : ''))
        .join('');
      expect(renderedText).toContain('National Accounts *at a Glance*');
      expect(renderedText).toContain('Quarterly GDP growth (*real* & _adjusted_ <5%).');
    } finally {
      http.restore();
    }
  });

  it('omits name, description, and resources when the upstream payload carries none', async () => {
    const result = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('name');
    expect(result.structuredContent).not.toHaveProperty('description');
    expect(result.structuredContent).not.toHaveProperty('resources');
  });

  it('prevents accidental images and unsafe links when formatting descriptions with Markdown syntax', () => {
    const blocks = oecdGetDatasetInfo.format!({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      description:
        'Alert![Guide](https://oecd.org/g) and [bad](javascript:alert(1)) and [outer [inner](https://oecd.org/i)',
      dimensions: [{ id: 'FREQ', name: 'Frequency', position: 1 }],
      key_example: '.',
      source: 'OECD',
    });
    const md = new MarkdownIt({ html: true });
    const text = (blocks[0] as { text: string }).text;
    const tokens = md.parse(text, {}).flatMap((t) => t.children ?? []);

    expect(tokens.some((t) => t.type === 'image')).toBe(false);
    const hrefs = tokens.filter((t) => t.type === 'link_open').map((t) => t.attrGet('href'));
    expect(hrefs).toEqual(['https://oecd.org/g', 'https://oecd.org/i']);
  });

  it('round-trips escaped backslashes and brackets in description link labels through CommonMark', () => {
    const blocks = oecdGetDatasetInfo.format!({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      description:
        'See [foo\\\\](https://oecd.org/bs) and [foo\\\\\\[bar\\]](https://oecd.org/bs2).',
      dimensions: [{ id: 'FREQ', name: 'Frequency', position: 1 }],
      key_example: '.',
      source: 'OECD',
    });
    const md = new MarkdownIt({ html: true });
    const text = (blocks[0] as { text: string }).text;
    const inlineChildren = md.parse(text, {}).flatMap((t) => t.children ?? []);
    const links: Array<{ href: string | number | null; label: string }> = [];
    for (let idx = 0; idx < inlineChildren.length; idx++) {
      if (inlineChildren[idx]?.type === 'link_open') {
        const href = inlineChildren[idx]!.attrGet('href');
        const labelParts: string[] = [];
        for (let j = idx + 1; j < inlineChildren.length; j++) {
          if (inlineChildren[j]?.type === 'link_close') break;
          if (inlineChildren[j]?.type === 'text') labelParts.push(inlineChildren[j]!.content);
        }
        links.push({ href, label: labelParts.join('') });
      }
    }

    expect(links).toEqual([
      { href: 'https://oecd.org/bs', label: 'foo\\' },
      { href: 'https://oecd.org/bs2', label: 'foo\\[bar]' },
    ]);
  });

  describe('description formatter linear-time scaling', () => {
    const BASE_CHARS = 5_000;
    const SIZES = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
    const TRIALS = 5;
    const CHARS_PER_MEASUREMENT = 640_000;
    const CPU_CEILING_US = 200_000;

    function formatDesc(description: string): string {
      const blocks = oecdGetDatasetInfo.format!({
        flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
        description,
        dimensions: [{ id: 'FREQ', name: 'Frequency', position: 1 }],
        key_example: '.',
        source: 'OECD',
      });
      return (blocks[0] as { text: string }).text;
    }

    function cpuPerCallUs(description: string, expectedFragment: string): number {
      const calls = Math.max(1, Math.round(CHARS_PER_MEASUREMENT / description.length));
      let last = '';
      const start = process.threadCpuUsage();
      for (let i = 0; i < calls; i++) last = formatDesc(description);
      const { user, system } = process.threadCpuUsage(start);
      expect(last).toContain(expectedFragment);
      return (user + system) / calls;
    }

    function expectLinear(build: (n: number) => { input: string; expectedFragment: string }): void {
      const base = build(BASE_CHARS);
      for (const size of SIZES) {
        const sample = build(size);
        let leastGrowth = Number.POSITIVE_INFINITY;
        let leastCpu = Number.POSITIVE_INFINITY;
        for (let trial = 0; trial < TRIALS; trial++) {
          const baseline = cpuPerCallUs(base.input, base.expectedFragment);
          const cpu = cpuPerCallUs(sample.input, sample.expectedFragment);
          leastGrowth = Math.min(leastGrowth, cpu / baseline);
          leastCpu = Math.min(leastCpu, cpu);
        }
        expect(leastGrowth, `growth at ${size} characters`).toBeLessThan(4 * (size / BASE_CHARS));
        expect(leastCpu, `CPU per call at ${size} characters`).toBeLessThan(CPU_CEILING_US);
      }
    }

    it.each<[string, (n: number) => { input: string; expectedFragment: string }]>([
      [
        'nested unclosed [ openers',
        (n) => ({
          input: `${'[a'.repeat(Math.floor(n / 2))}[ok](https://oecd.org)`,
          expectedFragment: '[ok](https://oecd.org)',
        }),
      ],
      [
        'repeated unclosed [label]( openers',
        (n) => {
          const unit = '[x](https://oecd.org/';
          return {
            input: `${unit.repeat(Math.floor(n / unit.length))}tail`,
            expectedFragment: 'tail',
          };
        },
      ],
      [
        'one long line ending in a break',
        (n) => ({ input: `${'a b '.repeat(Math.floor(n / 4))}\nz`, expectedFragment: '\\\nz' }),
      ],
      [
        'breaks throughout',
        (n) => ({ input: `${'  \r\n'.repeat(Math.floor(n / 4))}ok`, expectedFragment: 'ok' }),
      ],
    ])('scales linearly on %s', (_shape, build) => expectLinear(build), 0);
  });
});

// ── Combined refs whose @-prefix is not the datastructure id ──────────────────

/**
 * `OECD.CFE.EDS,DSD_REG_LAB@DF_RATES` is backed by `DSD_REG_LABOUR`, so the
 * `@`-prefix names no datastructure at all. The response is keyed to the real
 * one, as OECD's own payload is.
 */
const MISMATCHED_PREFIX_DSD_RESPONSE = {
  data: {
    dataflows: [{ agencyID: 'OECD.CFE.EDS', id: 'DSD_REG_LAB@DF_RATES' }],
    dataStructures: [
      {
        id: 'DSD_REG_LABOUR',
        annotations: [],
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              { id: 'FREQ', position: 0, name: 'Frequency' },
              { id: 'REF_AREA', position: 1, name: 'Reference Area' },
            ],
            timeDimensions: [{ id: 'TIME_PERIOD', name: 'Time Period' }],
          },
        },
      },
    ],
  },
};

const MISMATCHED_FLOW_REF = 'OECD.CFE.EDS,DSD_REG_LAB@DF_RATES';
const MISMATCHED_DATAFLOW_URL = `${FAKE_BASE}/dataflow/OECD.CFE.EDS/DSD_REG_LAB@DF_RATES?references=datastructure`;
const MISTYPED_DATAFLOW_URL = `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_MM?references=datastructure`;

describe('oecdGetDatasetInfo prefix/datastructure mismatch', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    http.restore();
  });

  it('resolves a dataflow whose @-prefix names no datastructure', async () => {
    http.route(
      {
        // The route the prefix would address, answering as OECD does for these.
        match: `${FAKE_BASE}/datastructure/OECD.CFE.EDS/DSD_REG_LAB`,
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
      {
        match: MISMATCHED_DATAFLOW_URL,
        respond: () => Response.json(MISMATCHED_PREFIX_DSD_RESPONSE),
      },
    );

    const result = await runToolContract(oecdGetDatasetInfo, { flow_ref: MISMATCHED_FLOW_REF });

    expect(result.isError).toBeFalsy();
    // The dataflow's own reference answers, so the prefix route is never asked.
    expect(http.calls.map((c) => c.request.url)).toEqual([MISMATCHED_DATAFLOW_URL]);
    expect(result.structuredContent).toMatchObject({
      flow_ref: MISMATCHED_FLOW_REF,
      dimensions: [
        { id: 'FREQ', position: 1 },
        { id: 'REF_AREA', position: 2 },
      ],
      time_dimension: { id: 'TIME_PERIOD', position: 3 },
    });
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('REF_AREA');
  });

  it('reports a dataflow OECD does not publish as not-found after one request, though its datastructure exists', async () => {
    // The real flow is DF_IALFS_UNE_M. Its datastructure route answers for any
    // dataflow id paired with DSD_LFS, so only the dataflow route can say no.
    http.route(
      {
        match: `${FAKE_BASE}/datastructure/OECD.SDD.TPS/DSD_LFS`,
        respond: () => cacheableJson(DSD_RESPONSE),
      },
      { match: MISTYPED_DATAFLOW_URL, respond: () => noResultsFound() },
    );

    const { error, text } = await toolWireFailure(oecdGetDatasetInfo, {
      flow_ref: 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_MM',
    });

    expect(http.calls.map((c) => c.request.url)).toEqual([MISTYPED_DATAFLOW_URL]);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'dataflow_not_found',
        recovery: { hint: declaredRecovery(oecdGetDatasetInfo, 'dataflow_not_found') },
      },
    });
    expect(error.message).toContain('OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_MM');
    expect(text).toContain('(reason dataflow_not_found');
  });

  it('rejects a prefix carrying path characters before any request is issued', async () => {
    const ctx = createMockContext({ errors: oecdGetDatasetInfo.errors });
    const input = oecdGetDatasetInfo.input.parse({
      flow_ref: 'OECD.CFE.EDS,../../etc/passwd@DF_RATES',
    });
    await expect(oecdGetDatasetInfo.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_flow_ref' },
    });
    expect(http.calls).toHaveLength(0);
  });
});

// ── Dimension names ───────────────────────────────────────────────────────────

/**
 * OECD's datastructure response carries no `name` on a dimension, so without a
 * concept-scheme lookup the Name column just repeats the ID column.
 */
const NAMELESS_DSD_RESPONSE = {
  data: {
    dataStructures: [
      {
        id: 'DSD_NAMAIN1',
        annotations: [],
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'INSTR_ASSET',
                position: 0,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_NA(1.0).INSTR_ASSET',
              },
              {
                id: 'ADJUSTMENT',
                position: 1,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_NA(1.0).ADJUSTMENT',
              },
            ],
            timeDimensions: [{ id: 'TIME_PERIOD' }],
          },
        },
      },
    ],
  },
};

const CONCEPT_SCHEME_RESPONSE = {
  data: {
    conceptSchemes: [
      {
        concepts: [
          { id: 'INSTR_ASSET', name: 'Financial instruments and non-financial assets' },
          { id: 'ADJUSTMENT', name: { en: 'Adjustment' } },
        ],
      },
    ],
  },
};

const NAMAIN_FLOW_REF = 'OECD.SDD.NAD,DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD';
/** The dataflow's own route, which answers with the datastructure revision it references. */
const REFERENCE_URL = `${FAKE_BASE}/dataflow/OECD.SDD.NAD/DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD?references=datastructure`;
/** The fixture URNs reference `CS_NA(1.0)`, and that version is what gets addressed. */
const SCHEME_URL = `${FAKE_BASE}/conceptscheme/OECD.SDD.NAD/CS_NA/1.0`;

describe('oecdGetDatasetInfo dimension names', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    http.restore();
  });

  it('reports what an opaque dimension id means', async () => {
    http.route(
      { match: REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const ctx = createMockContext({ errors: oecdGetDatasetInfo.errors });
    const input = oecdGetDatasetInfo.input.parse({ flow_ref: NAMAIN_FLOW_REF });
    const result = await oecdGetDatasetInfo.handler(input, ctx);

    // One structure request and the concept scheme; the datastructure route is never asked.
    expect(http.calls.map((c) => c.request.url)).toEqual([REFERENCE_URL, SCHEME_URL]);
    expect(result.dimensions[0]).toMatchObject({
      id: 'INSTR_ASSET',
      name: 'Financial instruments and non-financial assets',
    });
    expect(result.dimensions[1]).toMatchObject({ id: 'ADJUSTMENT', name: 'Adjustment' });

    const text = (oecdGetDatasetInfo.format!(result)[0] as { text: string }).text;
    expect(text).toContain('Financial instruments and non-financial assets');
  });

  it.each([true, false])(
    'identifies the edition even if the list fails (list succeeds: %s)',
    async (listOK) => {
      const response = {
        data: {
          dataStructures: NAMELESS_DSD_RESPONSE.data.dataStructures,
          dataflows: [
            {
              agencyID: 'OECD.SDD.NAD',
              id: 'DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD',
              version: '1.1',
            },
          ],
        },
      };
      http.route(
        { match: REFERENCE_URL.replace('?', '/1.1?'), respond: () => Response.json(response) },
        { match: REFERENCE_URL, respond: () => Response.json(response) },
        { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
        {
          match: `${FAKE_BASE}/contentconstraint/OECD.SDD.NAD/CR_A_DSD_NAMAIN1%40DF_QNA_EXPENDITURE_GROWTH_OECD/1.1?detail=allstubs`,
          respond: noResultsFound,
        },
        {
          match: REFERENCE_URL.replace(/\?.*$/, '/all'),
          respond: () =>
            listOK
              ? Response.json({
                  data: {
                    dataflows: [
                      { ...response.data.dataflows[0], version: '1.0' },
                      response.data.dataflows[0],
                    ],
                  },
                })
              : new Response('Forbidden', { status: 403 }),
        },
      );

      const result = await runToolContract(oecdGetDatasetInfo, {
        flow_ref: NAMAIN_FLOW_REF,
        ...(listOK ? { version: '1.1' } : {}),
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ version: '1.1' });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Edition: 1.1') });
      if (listOK) {
        expect(result.structuredContent).toMatchObject({ published_versions: ['1.0', '1.1'] });
        expect(result.structuredContent).not.toHaveProperty('notice');
        expect(result.content[0]).toMatchObject({
          text: expect.stringContaining('Published editions: 1.0, 1.1'),
        });
      } else {
        const expectedNotice =
          'Published editions could not be read, so earlier editions may exist. Call again to list them.';
        expect(result.structuredContent).not.toHaveProperty('published_versions');
        expect(result.structuredContent).toMatchObject({ notice: expectedNotice });
        const allText = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
        expect(allText).toContain(expectedNotice);
      }
    },
  );

  it('answers with ids rather than failing when the concept scheme is down', async () => {
    http.route(
      { match: REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => new Response('Forbidden', { status: 403 }) },
    );

    const ctx = createMockContext({ errors: oecdGetDatasetInfo.errors });
    const input = oecdGetDatasetInfo.input.parse({ flow_ref: NAMAIN_FLOW_REF });
    const result = await oecdGetDatasetInfo.handler(input, ctx);

    expect(result.dimensions.map((d) => d.name)).toEqual(['INSTR_ASSET', 'ADJUSTMENT']);
    expect(result).toMatchObject({ concept_lookup_failed_for: ['INSTR_ASSET', 'ADJUSTMENT'] });
    expect(oecdGetDatasetInfo.format!(result)[0]).toMatchObject({
      text: expect.stringContaining('Concept-name lookup failed for INSTR_ASSET, ADJUSTMENT.'),
    });
  });

  it('reports the published alternatives when an explicit edition does not exist', async () => {
    const flow = { agencyID: 'OECD.SDD.NAD', id: 'DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD' };
    http.route(
      { match: REFERENCE_URL.replace('?', '/999.999?'), respond: noResultsFound },
      { match: REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      {
        match: REFERENCE_URL.replace(/\?.*$/, '/all'),
        respond: () =>
          Response.json({
            data: {
              dataflows: [
                { ...flow, version: '1.0' },
                { ...flow, version: '1.1' },
              ],
            },
          }),
      },
    );
    const { error, text } = await toolWireFailure(oecdGetDatasetInfo, {
      flow_ref: NAMAIN_FLOW_REF,
      version: '999.999',
    });
    expect(error.data).toMatchObject({
      reason: 'dataflow_not_found',
      recovery: { hint: declaredRecovery(oecdGetDatasetInfo, 'dataflow_not_found') },
    });
    expect(error.message).toContain('edition 999.999. Published editions: 1.0, 1.1.');
    expect(text).toContain('Published editions: 1.0, 1.1.');
  });

  it('reports a missing pinned concept scheme without using its latest revision', async () => {
    const reference = REFERENCE_URL.replace('?', '/1.1?');
    http.route(
      { match: reference, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: noResultsFound },
      {
        match: SCHEME_URL.replace(/\/1\.0$/, ''),
        respond: () => Response.json(CONCEPT_SCHEME_RESPONSE),
      },
      { match: REFERENCE_URL.replace(/\?.*$/, '/all'), respond: noResultsFound },
      {
        match: `${FAKE_BASE}/contentconstraint/OECD.SDD.NAD/CR_A_DSD_NAMAIN1%40DF_QNA_EXPENDITURE_GROWTH_OECD/1.1?detail=allstubs`,
        respond: noResultsFound,
      },
    );
    const result = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: NAMAIN_FLOW_REF,
      version: '1.1',
    });
    expect(result.structuredContent).toMatchObject({
      version: '1.1',
      concept_lookup_failed_for: ['INSTR_ASSET', 'ADJUSTMENT'],
      dimensions: [{ name: 'INSTR_ASSET' }, { name: 'ADJUSTMENT' }],
    });
    expect(http.calls.map((call) => call.request.url)).not.toContain(
      SCHEME_URL.replace(/\/1\.0$/, ''),
    );
  });

  it('marks only the failed scheme’s time dimension while retaining other resolved labels', async () => {
    const response = structuredClone(NAMELESS_DSD_RESPONSE);
    Object.assign(
      response.data.dataStructures[0]!.dataStructureComponents.dimensionList.timeDimensions[0]!,
      {
        conceptIdentity:
          'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_TIME(1.0).TIME_PERIOD',
      },
    );
    http.route(
      { match: REFERENCE_URL, respond: () => Response.json(response) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
      {
        match: `${FAKE_BASE}/conceptscheme/OECD.SDD.NAD/CS_TIME/1.0`,
        respond: () => Response.json({}),
      },
    );

    const ctx = createMockContext({ errors: oecdGetDatasetInfo.errors });
    const result = await oecdGetDatasetInfo.handler({ flow_ref: NAMAIN_FLOW_REF }, ctx);
    expect(result).toMatchObject({
      concept_lookup_failed_for: ['TIME_PERIOD'],
      dimensions: [
        { id: 'INSTR_ASSET', name: 'Financial instruments and non-financial assets', position: 1 },
        { id: 'ADJUSTMENT', name: 'Adjustment', position: 2 },
      ],
      time_dimension: { id: 'TIME_PERIOD', name: 'TIME_PERIOD' },
    });
    expect(oecdGetDatasetInfo.format!(result)[0]).toMatchObject({
      text: expect.stringContaining('Concept-name lookup failed for TIME_PERIOD.'),
    });
  });

  it('runs editions and data_last_updated concurrently, combines notices when both fail, and renders format parity', async () => {
    const constraintUrl = `${FAKE_BASE}/contentconstraint/OECD.SDD.NAD/CR_A_DSD_NAMAIN1%40DF_QNA_EXPENDITURE_GROWTH_OECD/1.1?detail=allstubs`;
    const versionsUrl = REFERENCE_URL.replace(/\?.*$/, '/all');
    const response = {
      data: {
        dataStructures: NAMELESS_DSD_RESPONSE.data.dataStructures,
        dataflows: [
          {
            agencyID: 'OECD.SDD.NAD',
            id: 'DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD',
            version: '1.1',
            annotations: [
              {
                type: 'DEFAULT',
                title: 'INSTR_ASSET=EXP_HEALTH,ADJUSTMENT=_T,TIME_PERIOD_START=2015,LASTNPERIODS=5',
              },
            ],
          },
        ],
      },
    };

    http.route(
      { match: REFERENCE_URL, respond: () => Response.json(response) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
      {
        match: versionsUrl,
        respond: () =>
          Response.json({
            data: { dataflows: [{ ...response.data.dataflows[0], version: '1.1' }] },
          }),
      },
      {
        match: constraintUrl,
        respond: () =>
          Response.json({
            data: { contentConstraints: [{ validFrom: '2026-12-24T02:05:44Z' }] },
          }),
      },
    );

    const ok = await runToolContract(oecdGetDatasetInfo, { flow_ref: NAMAIN_FLOW_REF });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toMatchObject({
      version: '1.1',
      data_last_updated: '2026-12-24T02:05:44Z',
      published_versions: ['1.1'],
      default_selection: {
        key: 'EXP_HEALTH._T',
        start_period: '2015',
        last_n_periods: 5,
      },
    });
    expect(ok.structuredContent).not.toHaveProperty('notice');
    const okText = (ok.content[0] as { text: string }).text;
    expect(okText).toContain('Edition: 1.1 (data last updated: 2026-12-24T02:05:44Z)');
    expect(okText).toContain('key=`EXP_HEALTH._T`');
    expect(okText).not.toContain('\\_T');
    // Verify CommonMark round-trip of underscores inside default_selection.
    const md = new MarkdownIt({ html: true });
    const inline = md.parse(okText, {}).flatMap((t) => t.children ?? []);
    expect(inline.some((t) => t.type === 'em_open')).toBe(false);
    const plain = inline
      .map((t) => (t.type === 'text' || t.type === 'code_inline' ? t.content : ''))
      .join('');
    expect(plain).toContain('key=EXP_HEALTH._T');
    expect(plain).toContain('start_period=2015');
    expect(plain).toContain('last_n_periods=5');

    // Both enrichments fail → single combined notice on both surfaces.
    initStructureService();
    http.reset();
    http.route(
      { match: REFERENCE_URL, respond: () => Response.json(response) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
      { match: versionsUrl, respond: () => new Response('Busy', { status: 503 }) },
      { match: constraintUrl, respond: () => new Response('Busy', { status: 503 }) },
    );

    const bothFailed = await runToolContract(oecdGetDatasetInfo, { flow_ref: NAMAIN_FLOW_REF });
    expect(bothFailed.isError).toBeFalsy();
    const expectedCombined =
      'Published editions could not be read, so earlier editions may exist. Call again to list them. The data last-updated date could not be read. Call again to check it.';
    expect(bothFailed.structuredContent).toMatchObject({
      version: '1.1',
      notice: expectedCombined,
    });
    expect(bothFailed.structuredContent).not.toHaveProperty('published_versions');
    expect(bothFailed.structuredContent).not.toHaveProperty('data_last_updated');
    const combinedText = bothFailed.content
      .map((b) => (b as { text?: string }).text ?? '')
      .join('\n');
    expect(combinedText).toContain(expectedCombined);
  });

  it('trims flow_ref and version, and uses canonicalFlowRef for follow-up enrichments on lowercase flow_ref', async () => {
    const lowerRefUrl = `${FAKE_BASE}/dataflow/oecd.sdd.nad/dsd_namain1@df_qna_expenditure_growth_oecd/1.1?references=datastructure`;
    const canonicalVersionsUrl = REFERENCE_URL.replace(/\?.*$/, '/all');
    const canonicalConstraintUrl = `${FAKE_BASE}/contentconstraint/OECD.SDD.NAD/CR_A_DSD_NAMAIN1%40DF_QNA_EXPENDITURE_GROWTH_OECD/1.1?detail=allstubs`;
    const response = {
      data: {
        dataStructures: NAMELESS_DSD_RESPONSE.data.dataStructures,
        dataflows: [
          {
            agencyID: 'OECD.SDD.NAD',
            id: 'DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD',
            version: '1.1',
          },
        ],
      },
    };
    http.route(
      { match: lowerRefUrl, respond: () => Response.json(response) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
      {
        match: canonicalVersionsUrl,
        respond: () =>
          Response.json({
            data: {
              dataflows: [
                { ...response.data.dataflows[0], version: '1.0' },
                response.data.dataflows[0],
              ],
            },
          }),
      },
      {
        match: canonicalConstraintUrl,
        respond: () =>
          Response.json({
            data: { contentConstraints: [{ validFrom: '2026-12-24T02:05:44Z' }] },
          }),
      },
    );

    const result = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: ' oecd.sdd.nad , dsd_namain1@df_qna_expenditure_growth_oecd ',
      version: ' 1.1 ',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      flow_ref: 'oecd.sdd.nad,dsd_namain1@df_qna_expenditure_growth_oecd',
      version: '1.1',
      published_versions: ['1.0', '1.1'],
      data_last_updated: '2026-12-24T02:05:44Z',
    });
    expect(http.calls.map((c) => c.request.url)).toContain(canonicalVersionsUrl);
    expect(http.calls.map((c) => c.request.url)).toContain(canonicalConstraintUrl);
  });

  it('renders all default_selection fields in format() and advertises pinned invalid_flow_ref recovery', () => {
    const blocks = oecdGetDatasetInfo.format!({
      flow_ref: NAMAIN_FLOW_REF,
      version: '1.1',
      data_last_updated: '2026-12-24T02:05:44Z',
      dimensions: [{ id: 'FREQ', name: 'Frequency', position: 1 }],
      key_example: '.',
      default_selection: {
        key: 'A',
        start_period: '2015',
        end_period: '2024',
        last_n_observations: 3,
        last_n_periods: 5,
      },
      source: 'OECD',
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Edition: 1.1 (data last updated: 2026-12-24T02:05:44Z)');
    expect(text).toContain('**Key example (all wildcards):** `.`');
    expect(text).toContain(
      '**Default selection:** key=`A`, start_period=2015, end_period=2024, last_n_observations=3, last_n_periods=5',
    );
    expect(declaredRecovery(oecdGetDatasetInfo, 'invalid_flow_ref')).toBe(
      'Obtain valid flow_ref values from oecd_search_datasets — search by the dataflow ID if you only lack the agency — and pass one unchanged, e.g. "OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I".',
    );
  });
});

// ── The dataflow reference ────────────────────────────────────────────────────

/**
 * What the dataflow route answers: the dataflow entry, carrying the
 * `NonProductionDataflow` annotation OECD puts on every catalogued flow, beside
 * the datastructure revision it references.
 */
const REFERENCE_RESPONSE = {
  data: {
    dataflows: [
      {
        agencyID: 'OECD.SDD.NAD',
        id: 'DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD',
        annotations: [{ type: 'NonProductionDataflow', text: 'true' }],
      },
    ],
    dataStructures: NAMELESS_DSD_RESPONSE.data.dataStructures,
  },
};

describe('oecdGetDatasetInfo dataflow reference', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    // A fresh service holds an empty cache, so no earlier test's structure is served here.
    initStructureService();
  });

  afterEach(() => {
    http.restore();
  });

  it('reports no non_production status on either surface, since OECD annotates every flow alike', async () => {
    http.route(
      { match: REFERENCE_URL, respond: () => Response.json(REFERENCE_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const result = await runToolContract(oecdGetDatasetInfo, { flow_ref: NAMAIN_FLOW_REF });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ flow_ref: NAMAIN_FLOW_REF });
    expect(result.structuredContent).not.toHaveProperty('non_production');
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Financial instruments and non-financial assets');
    expect(text).not.toContain('non_production');
    expect(JSON.stringify(z.toJSONSchema(oecdGetDatasetInfo.output))).not.toContain(
      'non_production',
    );
  });

  it('answers a repeat call inside max-age without a request', async () => {
    http.route(
      { match: REFERENCE_URL, respond: () => cacheableJson(REFERENCE_RESPONSE) },
      { match: SCHEME_URL, respond: () => cacheableJson(CONCEPT_SCHEME_RESPONSE) },
    );

    const first = await runToolContract(oecdGetDatasetInfo, { flow_ref: NAMAIN_FLOW_REF });
    expect(http.calls.map((c) => c.request.url)).toEqual([REFERENCE_URL, SCHEME_URL]);

    const repeat = await runToolContract(oecdGetDatasetInfo, { flow_ref: NAMAIN_FLOW_REF });

    expect(http.calls).toHaveLength(2);
    expect(repeat.isError).toBeFalsy();
    expect(repeat.structuredContent).toEqual(first.structuredContent);
    expect(repeat.content).toEqual(first.content);
    // The names came from the stored concept scheme, not from the ids.
    expect(repeat.structuredContent).toMatchObject({
      dimensions: [
        { name: 'Financial instruments and non-financial assets' },
        { name: 'Adjustment' },
      ],
    });
  });

  /**
   * A dataflow the configured root catalogues as a pointer and only the root it
   * points to defines. The configured root's datastructure route 404s, and a 404
   * is never stored; the repeat call still sends nothing.
   */
  it('answers a repeat call for a dataflow its delegated root defines without a request', async () => {
    const delegatedRoot = `${FAKE_BASE}/sti-public/rest`;
    const flowRef = 'OECD.STI.PIE,DSD_TIVA_MAINLV@DF_MAINLV';
    const flowPath = '/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV?references=datastructure';
    http.route(
      {
        match: `${FAKE_BASE}${flowPath}`,
        respond: () =>
          cacheableJson({
            data: {
              dataStructures: [],
              dataflows: [
                {
                  agencyID: 'OECD.STI.PIE',
                  id: 'DSD_TIVA_MAINLV@DF_MAINLV',
                  isExternalReference: true,
                  links: [
                    {
                      rel: 'external',
                      href: `${delegatedRoot}/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV/1.2`,
                    },
                  ],
                },
              ],
            },
          }),
      },
      {
        match: `${FAKE_BASE}/datastructure/OECD.STI.PIE/DSD_TIVA_MAINLV`,
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
      { match: `${delegatedRoot}${flowPath}`, respond: () => cacheableJson(NAMELESS_DSD_RESPONSE) },
      {
        match: `${delegatedRoot}/conceptscheme/OECD.SDD.NAD/CS_NA/1.0`,
        respond: () => cacheableJson(CONCEPT_SCHEME_RESPONSE),
      },
    );

    const first = await runToolContract(oecdGetDatasetInfo, { flow_ref: flowRef });
    const cold = http.calls.length;
    const repeat = await runToolContract(oecdGetDatasetInfo, { flow_ref: flowRef });

    expect({ cold, warm: http.calls.length - cold }).toEqual({ cold: 4, warm: 0 });
    expect(repeat.isError).toBeFalsy();
    expect(repeat.structuredContent).toEqual(first.structuredContent);
    expect(repeat.content).toEqual(first.content);
    expect(repeat.structuredContent).toMatchObject({
      dimensions: [{ name: 'Financial instruments and non-financial assets' }, {}],
    });
  });
});

// ── Upstream failure wiring ───────────────────────────────────────────────────

/**
 * How each upstream failure reaches this tool's caller. The mechanisms — the
 * reason mapping and the call's budget — are tabled at the HTTP boundary; these
 * prove the tool is wired to them, one case per side of each branch.
 */
describe('oecdGetDatasetInfo upstream failure wiring', () => {
  const input = { flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I' };
  let configured: { baseUrl: string; timeoutMs: number };
  let fake: ScriptedFetch | undefined;

  function serve(datastructure: ScriptedAnswer): ScriptedFetch {
    fake = installScriptedFetch(() => datastructure);
    return fake;
  }

  beforeEach(() => {
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    const config = getServerConfig();
    configured = { baseUrl: config.baseUrl, timeoutMs: config.timeoutMs };
    // The default OECD_TIMEOUT_MS: a stalled ladder runs into the budget, not out of attempts.
    config.timeoutMs = 30_000;
    initStructureService();
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.assign(getServerConfig(), configured);
    initStructureService();
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it('names a datastructure body that is not JSON upstream_unreadable, after one request', async () => {
    const http = serve(PROXY_PAGE);
    const hint = declaredRecovery(oecdGetDatasetInfo, 'upstream_unreadable');

    const { error, text } = await toolWireFailure(oecdGetDatasetInfo, input);

    expect(http.requests.map((r) => r.url)).toEqual([
      `${FAKE_BASE}/dataflow/OECD.SDD.NAD/DSD_NAAG@DF_NAAG_I?references=datastructure`,
    ]);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unreadable', recovery: { hint }, retryable: false },
    });
    expect(error.message).toContain('not JSON (declared content type: text/html)');
    expect(text).toContain(hint);
  });

  it('names a datastructure 422 upstream_error, carrying the status and OECD’s text', async () => {
    serve({ body: 'Semantic error in the structure query', kind: 'answer', status: 422 });

    const error = await toolWireError(oecdGetDatasetInfo, input);

    expect(error.data).toMatchObject({
      reason: 'upstream_error',
      recovery: { hint: declaredRecovery(oecdGetDatasetInfo, 'upstream_error') },
    });
    expect(error.message).toContain(
      'OECD answered HTTP 422: Semantic error in the structure query',
    );
  });

  it('ends a stalled datastructure read as upstream_timeout when the call’s budget runs out', async () => {
    vi.useFakeTimers({ now: 0 });
    const http = serve(STALL);

    const call = observe(toolWireError(oecdGetDatasetInfo, input));
    const { outcome, pendingBefore } = await runUntil(call, 50_000);

    expect(pendingBefore).toBe(true);
    expect(call.settledAtMs).toBe(50_000);
    expect(http.requests).toHaveLength(2);
    expect(outcome).toMatchObject({
      status: 'fulfilled',
      value: {
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'upstream_timeout',
          recovery: { hint: declaredRecovery(oecdGetDatasetInfo, 'upstream_timeout') },
        },
      },
    });
  });

  it('lets a failure with no OECD answer behind it through as itself', async () => {
    getServerConfig().baseUrl = 'ftp://fake.oecd.test';
    initStructureService();
    const http = serve(json(DSD_RESPONSE));

    const error = await toolWireError(oecdGetDatasetInfo, input);

    expect(http.requests).toHaveLength(0);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_url' },
    });
  });
});

// ── Optional key availability (#96) and related_dataflows (#99) ───────────────

describe('oecdGetDatasetInfo key availability (#96) and related_dataflows (#99)', () => {
  const http = createFetchMock();
  const SHA_FLOW_REF = 'OECD.ELS.HD,DSD_SHA@DF_SHA';
  const SHA_KEY = 'USA..EXP_HEALTH.PT_B1GQ._T.._T.._T...';
  const SHA_ZERO_KEY = 'ZZZ..EXP_HEALTH.PT_B1GQ._T.._T.._T...';
  const RSOECD_FLOW_REF = 'OECD.CTP.TPS,DSD_REV_COMP_OECD@DF_RSOECD';
  const ETR_XBRD_FLOW_REF = 'OECD.CTP.TPS,DSD_ETR@DF_ETR_XBRD';

  const SHA_DIMS = [
    { id: 'REF_AREA', cl: 'OECD:CL_AREA(1.1)', name: 'Reference area' },
    { id: 'FREQ', cl: 'SDMX:CL_FREQ(2.1)', name: 'Frequency' },
    { id: 'MEASURE', cl: 'OECD.ELS.HD:CL_MEASURE_SHA(1.1)', name: 'Measure' },
    { id: 'UNIT_MEASURE', cl: 'OECD:CL_UNIT_MEASURE(1.7)', name: 'Unit of measure' },
    {
      id: 'FINANCING_SCHEME',
      cl: 'OECD.ELS.HD:CL_FINANCING_SCHEME(1.0)',
      name: 'Financing scheme',
    },
    {
      id: 'FINANCING_SCHEME_REV',
      cl: 'OECD.ELS.HD:CL_FINANCING_SCHEME_REV(1.0)',
      name: 'Financing scheme revenues',
    },
    { id: 'FUNCTION', cl: 'OECD.ELS.HD:CL_HEALTH_FUNCTION(1.1)', name: 'Health care function' },
    { id: 'MODE_PROVISION', cl: 'OECD.ELS.HD:CL_MODE_PROVISION(1.0)', name: 'Mode of provision' },
    {
      id: 'PROVIDER',
      cl: 'OECD.ELS.HD:CL_HEALTH_CARE_PROVIDER(1.0)',
      name: 'Health care provider',
    },
    {
      id: 'FACTOR_PROVISION',
      cl: 'OECD.ELS.HD:CL_FACTOR_PROVISION(1.1)',
      name: 'Factor of provision',
    },
    { id: 'ASSET_TYPE', cl: 'OECD.ELS.HD:CL_ASSET_TYPE(1.0)', name: 'Asset type' },
    { id: 'PRICE_BASE', cl: 'OECD:CL_PRICES(1.0)', name: 'Price base' },
  ];

  const SHA_DSD_RESPONSE = {
    data: {
      dataflows: [
        {
          agencyID: 'OECD.ELS.HD',
          id: 'DSD_SHA@DF_SHA',
          version: '1.1',
          name: 'Health expenditure and financing',
          structure:
            'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.ELS.HD:DSD_SHA(1.1)',
        },
      ],
      dataStructures: [
        {
          id: 'DSD_SHA',
          agencyID: 'OECD.ELS.HD',
          version: '1.1',
          dataStructureComponents: {
            dimensionList: {
              dimensions: SHA_DIMS.map((d, position) => ({
                id: d.id,
                position,
                name: d.name,
                localRepresentation: {
                  enumeration: `urn:sdmx:org.sdmx.infomodel.codelist.Codelist=${d.cl}`,
                },
              })),
              timeDimensions: [{ id: 'TIME_PERIOD', position: 12, name: 'Time period' }],
            },
          },
        },
      ],
    },
  };

  /** Compact real-shape capture of `DF_SHA` v1.1 `USA..EXP_HEALTH.PT_B1GQ._T.._T.._T...`. */
  const SHA_AREAS_60 = Array.from({ length: 60 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`);
  const SHA_PROVIDERS_22 = Array.from({ length: 22 }, (_, i) => (i === 0 ? '_T' : `HP${i}`));
  const SHA_FUNCTIONS_16 = [
    '_T',
    'HC11',
    'HC12',
    'HC13',
    'HC14',
    'HC2',
    'HC3',
    'HC4',
    'HC5',
    'HC6',
    'HC7',
    'HC9',
    'HCR1',
    'HCR2',
    'HCR3',
    'HCR4',
  ];

  const SHA_AVAIL_USA_V11 = {
    data: {
      contentConstraints: [
        {
          id: 'CC',
          type: 'Actual',
          annotations: [{ id: 'obs_count', title: '56', type: 'sdmx_metrics' }],
          constraintAttachment: {
            dataflows: [
              'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.ELS.HD:DSD_SHA@DF_SHA(1.1)',
            ],
          },
          cubeRegions: [
            {
              isIncluded: true,
              keyValues: [
                { id: 'REF_AREA', values: SHA_AREAS_60 },
                { id: 'FREQ', values: ['A'] },
                { id: 'MEASURE', values: ['EXP_HEALTH'] },
                { id: 'UNIT_MEASURE', values: ['PT_B1GQ', 'USD_PPP_PS'] },
                { id: 'FINANCING_SCHEME', values: ['_T', 'HF1', 'HF2'] },
                { id: 'FINANCING_SCHEME_REV', values: ['_Z'] },
                { id: 'FUNCTION', values: SHA_FUNCTIONS_16 },
                { id: 'MODE_PROVISION', values: ['_T'] },
                { id: 'PROVIDER', values: SHA_PROVIDERS_22 },
                { id: 'FACTOR_PROVISION', values: ['_Z'] },
                { id: 'ASSET_TYPE', values: ['_Z'] },
                { id: 'PRICE_BASE', values: ['_Z'] },
                {
                  id: 'TIME_PERIOD',
                  timeRange: {
                    startPeriod: { period: '1970-01-01T00:00:00', isInclusive: true },
                    endPeriod: { period: '2025-12-31T23:59:59', isInclusive: true },
                  },
                },
              ],
            },
          ],
        },
      ],
      codelists: [
        {
          agencyID: 'OECD',
          id: 'CL_AREA',
          version: '1.1',
          codes: [
            ...SHA_AREAS_60.map((id) => ({ id, name: `Country ${id}` })),
            // Parent-only hierarchy code with no data — must be filtered out
            { id: 'WXOECD', name: 'Non-OECD economies' },
          ],
        },
        { agencyID: 'SDMX', id: 'CL_FREQ', version: '2.1', codes: [{ id: 'A', name: 'Annual' }] },
        {
          agencyID: 'OECD.ELS.HD',
          id: 'CL_MEASURE_SHA',
          version: '1.1',
          codes: [{ id: 'EXP_HEALTH', name: 'Expenditure' }],
        },
        {
          agencyID: 'OECD',
          id: 'CL_UNIT_MEASURE',
          version: '1.7',
          codes: [
            { id: 'USD_PPP_PS', name: 'US dollars per person, PPP' },
            { id: 'PT_B1GQ', name: 'Percentage of GDP' },
          ],
        },
        {
          agencyID: 'OECD.ELS.HD',
          id: 'CL_FINANCING_SCHEME',
          version: '1.0',
          codes: [
            { id: '_T', name: 'Total' },
            { id: 'HF1', name: 'Government/compulsory schemes' },
            { id: 'HF2', name: 'Voluntary health care payment schemes' },
          ],
        },
        {
          agencyID: 'OECD.ELS.HD',
          id: 'CL_FINANCING_SCHEME_REV',
          version: '1.0',
          codes: [{ id: '_Z', name: 'Not applicable' }],
        },
        {
          agencyID: 'OECD.ELS.HD',
          id: 'CL_HEALTH_FUNCTION',
          version: '1.1',
          codes: [
            { id: '_T', name: 'Total' },
            // Parent-only codes without data in cubeRegions — must be filtered out
            { id: 'HC1', name: 'Curative care' },
            { id: 'HCNOTPUB', name: 'Functions (supplementary)' },
            { id: 'M', name: 'Memorandum items' },
            ...SHA_FUNCTIONS_16.filter((c) => c !== '_T').map((id) => ({
              id,
              name: `Function ${id}`,
            })),
          ],
        },
        {
          agencyID: 'OECD.ELS.HD',
          id: 'CL_MODE_PROVISION',
          version: '1.0',
          codes: [{ id: '_T', name: 'Total' }],
        },
        {
          agencyID: 'OECD.ELS.HD',
          id: 'CL_HEALTH_CARE_PROVIDER',
          version: '1.0',
          codes: SHA_PROVIDERS_22.map((id) => ({
            id,
            name: id === '_T' ? 'Total' : `Provider ${id}`,
          })),
        },
        {
          agencyID: 'OECD.ELS.HD',
          id: 'CL_FACTOR_PROVISION',
          version: '1.1',
          codes: [{ id: '_Z', name: 'Not applicable' }],
        },
        {
          agencyID: 'OECD.ELS.HD',
          id: 'CL_ASSET_TYPE',
          version: '1.0',
          codes: [{ id: '_Z', name: 'Not applicable' }],
        },
        {
          agencyID: 'OECD',
          id: 'CL_PRICES',
          version: '1.0',
          codes: [{ id: '_Z', name: 'Not applicable' }],
        },
      ],
    },
  };

  /** Zero-observation capture shape: 11 of 12 codelists omit `codes`, inverted time range. */
  const SHA_AVAIL_ZERO = {
    data: {
      contentConstraints: [
        {
          id: 'CC',
          type: 'Actual',
          annotations: [{ id: 'obs_count', title: '0', type: 'sdmx_metrics' }],
          constraintAttachment: {
            dataflows: [
              'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.ELS.HD:DSD_SHA@DF_SHA(1.1)',
            ],
          },
          cubeRegions: [
            {
              isIncluded: true,
              keyValues: [
                { id: 'REF_AREA', values: SHA_AREAS_60 },
                {
                  id: 'TIME_PERIOD',
                  timeRange: {
                    startPeriod: { period: '9999-01-01T00:00:00', isInclusive: true },
                    endPeriod: { period: '0001-12-31T23:59:59', isInclusive: true },
                  },
                },
              ],
            },
          ],
        },
      ],
      codelists: [
        {
          agencyID: 'OECD',
          id: 'CL_AREA',
          version: '1.1',
          codes: [
            ...SHA_AREAS_60.map((id) => ({ id, name: `Country ${id}` })),
            { id: 'WXOECD', name: 'Non-OECD economies' },
          ],
        },
        { agencyID: 'SDMX', id: 'CL_FREQ', version: '2.1' },
        { agencyID: 'OECD.ELS.HD', id: 'CL_MEASURE_SHA', version: '1.1' },
        { agencyID: 'OECD', id: 'CL_UNIT_MEASURE', version: '1.7' },
        { agencyID: 'OECD.ELS.HD', id: 'CL_FINANCING_SCHEME', version: '1.0' },
        { agencyID: 'OECD.ELS.HD', id: 'CL_FINANCING_SCHEME_REV', version: '1.0' },
        { agencyID: 'OECD.ELS.HD', id: 'CL_HEALTH_FUNCTION', version: '1.1' },
        { agencyID: 'OECD.ELS.HD', id: 'CL_MODE_PROVISION', version: '1.0' },
        { agencyID: 'OECD.ELS.HD', id: 'CL_HEALTH_CARE_PROVIDER', version: '1.0' },
        { agencyID: 'OECD.ELS.HD', id: 'CL_FACTOR_PROVISION', version: '1.1' },
        { agencyID: 'OECD.ELS.HD', id: 'CL_ASSET_TYPE', version: '1.0' },
        { agencyID: 'OECD', id: 'CL_PRICES', version: '1.0' },
      ],
    },
  };

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    vi.useRealTimers();
    http.restore();
  });

  function routeShaBase(): void {
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.ELS.HD/DSD_SHA@DF_SHA/1.1?references=datastructure`,
        respond: () => cacheableJson(SHA_DSD_RESPONSE),
      },
      {
        match: `${FAKE_BASE}/dataflow/OECD.ELS.HD/DSD_SHA@DF_SHA?references=datastructure`,
        respond: () => cacheableJson(SHA_DSD_RESPONSE),
      },
      {
        match: `${FAKE_BASE}/dataflow/OECD.ELS.HD/DSD_SHA@DF_SHA/all`,
        respond: () => cacheableJson({ data: { dataflows: SHA_DSD_RESPONSE.data.dataflows } }),
      },
      {
        match: `${FAKE_BASE}/contentconstraint/OECD.ELS.HD/CR_A_DSD_SHA%40DF_SHA/1.1?detail=allstubs`,
        respond: () =>
          cacheableJson({
            data: { contentConstraints: [{ validFrom: '2026-12-20T00:00:00Z' }] },
          }),
      },
    );
  }

  it('characterization: without key on a flow without RELATED_DATA, sends no availability or v2 stub requests and omits new fields', async () => {
    routeShaBase();

    const result = await runToolContract(oecdGetDatasetInfo, { flow_ref: SHA_FLOW_REF });

    expect(result.isError).toBeFalsy();
    const urls = http.calls.map((c) => c.request.url);
    expect(urls.some((u) => u.includes('/availableconstraint/'))).toBe(false);
    expect(urls.some((u) => u.includes('/v2/structure/dataflow/'))).toBe(false);
    expect(result.structuredContent).not.toHaveProperty('time_range');
    expect(result.structuredContent).not.toHaveProperty('observation_count');
    expect(result.structuredContent).not.toHaveProperty('related_dataflows');
    const dims = (result.structuredContent as { dimensions: Array<Record<string, unknown>> })
      .dimensions;
    expect(dims).toHaveLength(12);
    expect(dims.every((d) => !('available_count' in d) && !('available_codes' in d))).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('| Pos | Dimension ID | Name | Codelist |');
    expect(text).not.toContain('Available');
    expect(text).not.toContain('Related dataflows');
  });

  it('treats blank and whitespace-only key as omitted with zero availability requests', async () => {
    routeShaBase();

    for (const blankKey of ['', '   \t  ']) {
      const result = await runToolContract(oecdGetDatasetInfo, {
        flow_ref: SHA_FLOW_REF,
        key: blankKey,
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('time_range');
      expect(result.structuredContent).not.toHaveProperty('observation_count');
      const dims = (result.structuredContent as { dimensions: Array<Record<string, unknown>> })
        .dimensions;
      expect(dims.every((d) => !('available_count' in d) && !('available_codes' in d))).toBe(true);
    }
    expect(http.calls.some((c) => c.request.url.includes('/availableconstraint/'))).toBe(false);
  });

  it('returns per-dimension available_count, inlined available_codes <= 20, filtered parent-only codes, overflow notice, and caches repeats', async () => {
    routeShaBase();
    const availUrl = `${FAKE_BASE}/availableconstraint/OECD.ELS.HD,DSD_SHA%40DF_SHA,1.1/${SHA_KEY}/all/all?mode=available&references=codelist`;
    http.route({
      match: availUrl,
      respond: () =>
        Response.json(SHA_AVAIL_USA_V11, {
          headers: { 'cache-control': 'public,max-age=7200' },
        }),
    });

    const first = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: SHA_FLOW_REF,
      version: '1.1',
      key: SHA_KEY,
    });
    expect(first.isError).toBeFalsy();
    expect(http.calls.filter((c) => c.request.url === availUrl)).toHaveLength(1);

    const sc = first.structuredContent as {
      dimensions: Array<{
        available_codes?: Array<{ id: string; name: string }>;
        available_count?: number;
        id: string;
      }>;
      notice?: string;
      observation_count?: number;
      time_range?: { end: string; start: string };
    };
    expect(sc.observation_count).toBe(56);
    expect(sc.time_range).toEqual({ start: '1970-01-01', end: '2025-12-31' });
    expect(sc.dimensions).toHaveLength(12);
    expect(sc.dimensions.every((d) => typeof d.available_count === 'number')).toBe(true);

    const byId = new Map(sc.dimensions.map((d) => [d.id, d]));
    // REF_AREA (60) and PROVIDER (22) exceed 20 -> omit available_codes
    expect(byId.get('REF_AREA')).toMatchObject({ available_count: 60 });
    expect(byId.get('REF_AREA')?.available_codes).toBeUndefined();
    expect(byId.get('PROVIDER')).toMatchObject({ available_count: 22 });
    expect(byId.get('PROVIDER')?.available_codes).toBeUndefined();

    // FUNCTION (16 <= 20) preserves codelist order and strips parent-only HCNOTPUB, M, HC1
    const fn = byId.get('FUNCTION');
    expect(fn?.available_count).toBe(16);
    expect(fn?.available_codes?.map((c) => c.id)).toEqual(SHA_FUNCTIONS_16);
    expect(fn?.available_codes?.some((c) => ['HCNOTPUB', 'M', 'HC1'].includes(c.id))).toBe(false);

    // UNIT_MEASURE preserves codelist order (USD_PPP_PS before PT_B1GQ even though cubeRegions had PT_B1GQ first)
    expect(byId.get('UNIT_MEASURE')?.available_codes).toEqual([
      { id: 'USD_PPP_PS', name: 'US dollars per person, PPP' },
      { id: 'PT_B1GQ', name: 'Percentage of GDP' },
    ]);

    // Overflow notice names REF_AREA, PROVIDER, oecd_get_dimension_values, key, and version
    expect(sc.notice).toContain('REF_AREA');
    expect(sc.notice).toContain('PROVIDER');
    expect(sc.notice).toContain('oecd_get_dimension_values');
    expect(sc.notice).toContain(SHA_KEY);
    expect(sc.notice).toContain('1.1');

    // content[] renders summary, Available column, code-spanned codes, and escaped notice with no \_T
    const text = first.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Time range: 1970-01-01 to 2025-12-31');
    expect(text).toContain('Observations: 56');
    expect(text).toContain('| Pos | Dimension ID | Name | Codelist | Available |');
    expect(text).toContain('`_T` (Total)');
    expect(text).not.toContain('\\_T');
    expect(text).toContain(`\`${SHA_KEY}\``);
    const md = new MarkdownIt({ html: true });
    const inline = md.parse(text, {}).flatMap((t) => t.children ?? []);
    expect(inline.some((t) => t.type === 'em_open')).toBe(false);

    // Repeat call with same key hits ResponseCache (0 extra requests)
    const callsAfterFirst = http.calls.length;
    const second = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: SHA_FLOW_REF,
      version: '1.1',
      key: SHA_KEY,
    });
    expect(http.calls).toHaveLength(callsAfterFirst);
    expect(second.structuredContent).toEqual(first.structuredContent);
  });

  it('handles zero-observation keys (codes: undefined, inverted range, absent dimensions, diagnoseKey notice)', async () => {
    routeShaBase();
    const availUrl = `${FAKE_BASE}/availableconstraint/OECD.ELS.HD,DSD_SHA%40DF_SHA,1.1/${SHA_ZERO_KEY}/all/all?mode=available&references=codelist`;
    http.route({ match: availUrl, respond: () => cacheableJson(SHA_AVAIL_ZERO) });

    const result = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: SHA_FLOW_REF,
      version: '1.1',
      key: SHA_ZERO_KEY,
    });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as {
      dimensions: Array<{
        available_codes?: Array<{ id: string; name: string }>;
        available_count?: number;
        id: string;
      }>;
      notice?: string;
      observation_count?: number;
      time_range?: unknown;
    };
    expect(sc.observation_count).toBe(0);
    expect(sc.time_range).toBeUndefined();
    const byId = new Map(sc.dimensions.map((d) => [d.id, d]));
    expect(byId.get('REF_AREA')).toMatchObject({ available_count: 60 });
    expect(byId.get('REF_AREA')?.available_codes).toBeUndefined();
    expect(byId.get('FREQ')).toMatchObject({ available_count: 0, available_codes: [] });
    expect(byId.get('FUNCTION')).toMatchObject({ available_count: 0, available_codes: [] });
    expect(sc.notice).toContain('REF_AREA "ZZZ" has no data given the other segments');
    expect(sc.notice).toContain('oecd_get_dimension_values');
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Observations: 0');
    expect(text).toContain('**FREQ** (0): none');
  });

  it('resolves shared codelists by codelist_ref and falls back to { id, name: id } for uncoded dimensions and unlisted codes', async () => {
    const flowRef = 'OECD.STI.PIE,DSD_TIVA_MAINLV@DF_MAINLV';
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV?references=datastructure`,
        respond: () =>
          Response.json({
            data: {
              dataflows: [
                { agencyID: 'OECD.STI.PIE', id: 'DSD_TIVA_MAINLV@DF_MAINLV', version: '1.3' },
              ],
              dataStructures: [
                {
                  id: 'DSD_TIVA_MAINLV',
                  dataStructureComponents: {
                    dimensionList: {
                      dimensions: [
                        {
                          id: 'REF_AREA',
                          position: 0,
                          name: 'Reference area',
                          localRepresentation: {
                            enumeration:
                              'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_AREA(1.13)',
                          },
                        },
                        {
                          id: 'COUNTERPART_AREA',
                          position: 1,
                          name: 'Counterpart area',
                          localRepresentation: {
                            enumeration:
                              'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_AREA(1.13)',
                          },
                        },
                        {
                          id: 'FREE_DIM',
                          position: 2,
                          name: 'Uncoded dimension',
                          localRepresentation: {},
                        },
                      ],
                    },
                  },
                },
              ],
            },
          }),
      },
      {
        match: `${FAKE_BASE}/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV/all`,
        respond: () => Response.json({ data: { dataflows: [] } }),
      },
      {
        match: `${FAKE_BASE}/contentconstraint/OECD.STI.PIE/CR_A_DSD_TIVA_MAINLV%40DF_MAINLV/1.3?detail=allstubs`,
        respond: () => noResultsFound(),
      },
      {
        match: `${FAKE_BASE}/availableconstraint/OECD.STI.PIE,DSD_TIVA_MAINLV%40DF_MAINLV/all/all/all?mode=available&references=codelist`,
        respond: () =>
          Response.json({
            data: {
              contentConstraints: [
                {
                  annotations: [{ id: 'obs_count', title: '12', type: 'sdmx_metrics' }],
                  constraintAttachment: {
                    dataflows: [
                      'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.STI.PIE:DSD_TIVA_MAINLV@DF_MAINLV(1.3)',
                    ],
                  },
                  cubeRegions: [
                    {
                      isIncluded: true,
                      keyValues: [
                        { id: 'REF_AREA', values: ['USA', 'EXTRA_CODE'] },
                        { id: 'COUNTERPART_AREA', values: ['AUS', 'WLD'] },
                        { id: 'FREE_DIM', values: ['CUSTOM_1'] },
                      ],
                    },
                  ],
                },
              ],
              codelists: [
                {
                  agencyID: 'OECD',
                  id: 'CL_AREA',
                  version: '1.13',
                  codes: [
                    { id: 'AUS', name: 'Australia' },
                    { id: 'USA', name: 'United States' },
                    { id: 'WLD', name: 'World' },
                  ],
                },
              ],
            },
          }),
      },
    );

    const result = await runToolContract(oecdGetDatasetInfo, { flow_ref: flowRef, key: 'all' });
    expect(result.isError).toBeFalsy();
    const dims = (
      result.structuredContent as {
        dimensions: Array<{
          available_codes?: Array<{ id: string; name: string }>;
          available_count?: number;
          id: string;
        }>;
      }
    ).dimensions;
    expect(dims).toEqual([
      expect.objectContaining({
        id: 'REF_AREA',
        available_count: 2,
        available_codes: [
          { id: 'USA', name: 'United States' },
          { id: 'EXTRA_CODE', name: 'EXTRA_CODE' },
        ],
      }),
      expect.objectContaining({
        id: 'COUNTERPART_AREA',
        available_count: 2,
        available_codes: [
          { id: 'AUS', name: 'Australia' },
          { id: 'WLD', name: 'World' },
        ],
      }),
      expect.objectContaining({
        id: 'FREE_DIM',
        available_count: 1,
        available_codes: [{ id: 'CUSTOM_1', name: 'CUSTOM_1' }],
      }),
    ]);
  });

  it('rejects invalid_key before fetching structure (bad chars) or before availability (wrong segment count), and trims extra trailing empty segments', async () => {
    routeShaBase();
    const badCharError = await toolWireFailure(oecdGetDatasetInfo, {
      flow_ref: SHA_FLOW_REF,
      key: 'USA;DROP',
    });
    expect(http.calls).toHaveLength(0);
    expect(badCharError.error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_key',
        recovery: { hint: declaredRecovery(oecdGetDatasetInfo, 'invalid_key') },
      },
    });
    expect(declaredRecovery(oecdGetDatasetInfo, 'invalid_key')).toMatch(
      /^Use oecd_get_dataset_info to check dimension order and count, then rebuild the\b/,
    );

    const shortError = await toolWireError(oecdGetDatasetInfo, {
      flow_ref: SHA_FLOW_REF,
      key: 'USA.A',
    });
    expect(shortError).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_key' },
    });
    expect(http.calls.some((c) => c.request.url.includes('/availableconstraint/'))).toBe(false);

    const longError = await toolWireError(oecdGetDatasetInfo, {
      flow_ref: SHA_FLOW_REF,
      key: `${SHA_KEY}.2024`,
    });
    expect(longError).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_key' },
    });
    expect(http.calls.some((c) => c.request.url.includes('/availableconstraint/'))).toBe(false);

    // Extra trailing empty segments are trimmed to dimension count before fetching availability
    const availUrl = `${FAKE_BASE}/availableconstraint/OECD.ELS.HD,DSD_SHA%40DF_SHA/${SHA_KEY}/all/all?mode=available&references=codelist`;
    http.route({ match: availUrl, respond: () => cacheableJson(SHA_AVAIL_USA_V11) });
    const trimmed = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: SHA_FLOW_REF,
      key: `${SHA_KEY}..`,
    });
    expect(trimmed.isError).toBeFalsy();
    expect(http.calls.some((c) => c.request.url === availUrl)).toBe(true);
  });

  it('keeps availability on the full UpstreamBudget while 1.5s enrichments time out, and degrades availability HTTP/edition errors cleanly', async () => {
    vi.useFakeTimers({ now: 0 });
    routeShaBase();
    const availUrl = `${FAKE_BASE}/availableconstraint/OECD.ELS.HD,DSD_SHA%40DF_SHA/${SHA_KEY}/all/all?mode=available&references=codelist`;
    http.reset();
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.ELS.HD/DSD_SHA@DF_SHA?references=datastructure`,
        respond: () => Response.json(SHA_DSD_RESPONSE),
      },
      {
        match: `${FAKE_BASE}/dataflow/OECD.ELS.HD/DSD_SHA@DF_SHA/all`,
        respond: (req) =>
          new Promise<Response>((_res, rej) => {
            req.signal.addEventListener('abort', () => rej(req.signal.reason), { once: true });
          }),
      },
      {
        match: `${FAKE_BASE}/contentconstraint/OECD.ELS.HD/CR_A_DSD_SHA%40DF_SHA/1.1?detail=allstubs`,
        respond: (req) =>
          new Promise<Response>((_res, rej) => {
            req.signal.addEventListener('abort', () => rej(req.signal.reason), { once: true });
          }),
      },
      {
        match: availUrl,
        respond: (req) =>
          new Promise<Response>((resolve, reject) => {
            const t = setTimeout(() => resolve(Response.json(SHA_AVAIL_USA_V11)), 2500);
            req.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                reject(req.signal.reason);
              },
              { once: true },
            );
          }),
      },
    );

    const pending = runToolContract(oecdGetDatasetInfo, { flow_ref: SHA_FLOW_REF, key: SHA_KEY });
    await vi.advanceTimersByTimeAsync(3000);
    const result = await pending;

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      observation_count: 56,
      time_range: { start: '1970-01-01', end: '2025-12-31' },
    });
    expect(result.structuredContent).not.toHaveProperty('published_versions');
    expect(result.structuredContent).not.toHaveProperty('data_last_updated');
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'Published editions could not be read',
    );
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'The data last-updated date could not be read',
    );

    // Availability 503 failure keeps structure intact, omits availability fields, emits notice
    vi.useRealTimers();
    initStructureService();
    http.reset();
    routeShaBase();
    http.route({ match: availUrl, respond: () => new Response('Busy', { status: 503 }) });
    const degraded = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: SHA_FLOW_REF,
      key: SHA_KEY,
    });
    expect(degraded.isError).toBeFalsy();
    expect(degraded.structuredContent).not.toHaveProperty('observation_count');
    expect(degraded.structuredContent).not.toHaveProperty('time_range');
    const degradedDims = (
      degraded.structuredContent as { dimensions: Array<Record<string, unknown>> }
    ).dimensions;
    expect(degradedDims.every((d) => !('available_count' in d) && !('available_codes' in d))).toBe(
      true,
    );
    expect((degraded.structuredContent as { notice?: string }).notice).toContain(
      'OECD answered HTTP 503',
    );
  });

  it('resolves bare-comma cross-agency related_dataflows via v2 stub read in annotation order, uses warm catalog with 0 requests, and renders format()', async () => {
    const etrDsd = {
      data: {
        dataflows: [
          {
            agencyID: 'OECD.CTP.TPS',
            id: 'DSD_ETR@DF_ETR_XBRD',
            version: '2.1',
            name: 'Effective tax rates - cross-border',
            annotations: [
              {
                type: 'RELATED_DATA',
                title:
                  'V2/structure/dataflow/,/DSD_RDTAX@DF_RDTAX,DSD_RDTAX@DF_RDSUB,DSD_ETR@DF_ETR_BASELINE,DSD_ETR@DF_ETR_IBRD/latest',
              },
            ],
          },
        ],
        dataStructures: DSD_RESPONSE.data.dataStructures,
      },
    };
    const stubUrl = `${FAKE_BASE}/v2/structure/dataflow/*/DSD_RDTAX@DF_RDTAX,DSD_RDTAX@DF_RDSUB,DSD_ETR@DF_ETR_BASELINE,DSD_ETR@DF_ETR_IBRD/latest?detail=allstubs`;
    let seenStubAccept: string | null = null;
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.CTP.TPS/DSD_ETR@DF_ETR_XBRD?references=datastructure`,
        respond: () => cacheableJson(etrDsd),
      },
      {
        match: `${FAKE_BASE}/dataflow/OECD.CTP.TPS/DSD_ETR@DF_ETR_XBRD/all`,
        respond: () => cacheableJson({ data: { dataflows: etrDsd.data.dataflows } }),
      },
      {
        match: `${FAKE_BASE}/contentconstraint/OECD.CTP.TPS/CR_A_DSD_ETR%40DF_ETR_XBRD/2.1?detail=allstubs`,
        respond: () => noResultsFound(),
      },
      {
        match: stubUrl,
        respond: (req) => {
          seenStubAccept = req.headers.get('accept');
          // OECD returns stubs sorted alphabetically — tool MUST preserve annotation order!
          return Response.json(
            {
              data: {
                dataflows: [
                  {
                    agencyID: 'OECD.CTP.TPS',
                    id: 'DSD_ETR@DF_ETR_BASELINE',
                    name: 'Effective tax rates - Corporate tax statistics',
                    version: '2.1',
                  },
                  {
                    agencyID: 'OECD.CTP.TPS',
                    id: 'DSD_ETR@DF_ETR_IBRD',
                    name: 'Effective tax rates for income based tax incentives',
                    version: '2.1',
                  },
                  {
                    agencyID: 'OECD.STI.STP',
                    id: 'DSD_RDTAX@DF_RDSUB',
                    name: 'Implied tax subsidy rates on R&D expenditures',
                    version: '1.0',
                  },
                  {
                    agencyID: 'OECD.STI.STP',
                    id: 'DSD_RDTAX@DF_RDTAX',
                    name: 'R&D tax expenditure and direct government funding of BERD',
                    version: '1.0',
                  },
                ],
              },
            },
            { headers: { 'cache-control': 'public,max-age=7200' } },
          );
        },
      },
    );

    const cold = await runToolContract(oecdGetDatasetInfo, { flow_ref: ETR_XBRD_FLOW_REF });
    expect(cold.isError).toBeFalsy();
    expect(seenStubAccept).toBe('application/vnd.sdmx.structure+json;version=2.0');
    expect(http.calls.some((c) => c.request.url === `${FAKE_BASE}/dataflow`)).toBe(false);
    expect(cold.structuredContent).toMatchObject({
      related_dataflows: [
        {
          flow_ref: 'OECD.STI.STP,DSD_RDTAX@DF_RDTAX',
          name: 'R&D tax expenditure and direct government funding of BERD',
        },
        {
          flow_ref: 'OECD.STI.STP,DSD_RDTAX@DF_RDSUB',
          name: 'Implied tax subsidy rates on R&D expenditures',
        },
        {
          flow_ref: 'OECD.CTP.TPS,DSD_ETR@DF_ETR_BASELINE',
          name: 'Effective tax rates - Corporate tax statistics',
        },
        {
          flow_ref: 'OECD.CTP.TPS,DSD_ETR@DF_ETR_IBRD',
          name: 'Effective tax rates for income based tax incentives',
        },
      ],
    });
    const text = (cold.content[0] as { text: string }).text;
    expect(text).toContain('**Related dataflows:**');
    expect(text).toContain(
      '- OECD.STI.STP,DSD_RDTAX@DF_RDTAX — R&D tax expenditure and direct government funding of BERD',
    );
    expect(text).not.toContain('\\_');

    // Repeat call uses cached v2 stub response (0 extra stub calls)
    const stubCallsAfterCold = http.calls.filter((c) => c.request.url === stubUrl).length;
    expect(stubCallsAfterCold).toBe(1);
    await runToolContract(oecdGetDatasetInfo, { flow_ref: ETR_XBRD_FLOW_REF });
    expect(http.calls.filter((c) => c.request.url === stubUrl)).toHaveLength(1);
  });

  it('degrades stub failure on explicit-agency vs bare-comma RELATED_DATA and ignores self-only / categoryscheme annotations', async () => {
    const explicitFlow = 'OECD.SDD.NAD,DSD_EGDNA_CONS_HHT@DF_CONS_HHT';
    const explicitStubUrl = `${FAKE_BASE}/v2/structure/dataflow/OECD.SDD.NAD/DSD_EGDNA_CONS_INC@DF_CONS_INC,DSD_EGDNA_CONS_MSI@DF_CONS_MSI/latest?detail=allstubs`;
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.SDD.NAD/DSD_EGDNA_CONS_HHT@DF_CONS_HHT?references=datastructure`,
        respond: () =>
          Response.json({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.SDD.NAD',
                  id: 'DSD_EGDNA_CONS_HHT@DF_CONS_HHT',
                  version: '1.0',
                  annotations: [
                    {
                      type: 'RELATED_DATA',
                      title:
                        'V2/structure/dataflow/OECD.SDD.NAD/DSD_EGDNA_CONS_INC@DF_CONS_INC,DSD_EGDNA_CONS_HHT@DF_CONS_HHT,DSD_EGDNA_CONS_MSI@DF_CONS_MSI/latest',
                    },
                  ],
                },
              ],
              dataStructures: DSD_RESPONSE.data.dataStructures,
            },
          }),
      },
      {
        match: `${FAKE_BASE}/dataflow/OECD.SDD.NAD/DSD_EGDNA_CONS_HHT@DF_CONS_HHT/all`,
        respond: () => new Response('Busy', { status: 503 }),
      },
      {
        match: `${FAKE_BASE}/contentconstraint/OECD.SDD.NAD/CR_A_DSD_EGDNA_CONS_HHT%40DF_CONS_HHT/1.0?detail=allstubs`,
        respond: () => noResultsFound(),
      },
      { match: explicitStubUrl, respond: () => new Response('Busy', { status: 503 }) },
    );

    const degradedExplicit = await runToolContract(oecdGetDatasetInfo, { flow_ref: explicitFlow });
    expect(degradedExplicit.isError).toBeFalsy();
    // Self-link stripped; explicit-agency links survive without `name`; notices combined
    expect(degradedExplicit.structuredContent).toMatchObject({
      related_dataflows: [
        { flow_ref: 'OECD.SDD.NAD,DSD_EGDNA_CONS_INC@DF_CONS_INC' },
        { flow_ref: 'OECD.SDD.NAD,DSD_EGDNA_CONS_MSI@DF_CONS_MSI' },
      ],
    });
    const rels = (
      degradedExplicit.structuredContent as { related_dataflows: Array<Record<string, unknown>> }
    ).related_dataflows;
    expect(rels.every((r) => !('name' in r))).toBe(true);
    expect((degradedExplicit.structuredContent as { notice?: string }).notice).toContain(
      'Published editions could not be read',
    );
    expect((degradedExplicit.structuredContent as { notice?: string }).notice).toContain(
      'Related dataflow',
    );

    // Self-only + categoryscheme flow omits related_dataflows and issues 0 v2 stub requests
    initStructureService();
    http.reset();
    http.route({
      match: `${FAKE_BASE}/dataflow/OECD.CTP.TPS/DSD_REV_COMP_OECD@DF_RSOECD?references=datastructure`,
      respond: () =>
        Response.json({
          data: {
            dataflows: [
              {
                agencyID: 'OECD.CTP.TPS',
                id: 'DSD_REV_COMP_OECD@DF_RSOECD',
                annotations: [
                  {
                    type: 'RELATED_DATA',
                    title: 'categoryscheme/OECD/OECDCS1/latest/TAX?references=dataflow',
                  },
                  {
                    type: 'RELATED_DATA',
                    title: 'V2/structure/dataflow/OECD.CTP.TPS/DSD_REV_COMP_OECD@DF_RSOECD/latest',
                  },
                ],
              },
            ],
            dataStructures: DSD_RESPONSE.data.dataStructures,
          },
        }),
    });
    const selfOnly = await runToolContract(oecdGetDatasetInfo, { flow_ref: RSOECD_FLOW_REF });
    expect(selfOnly.isError).toBeFalsy();
    expect(selfOnly.structuredContent).not.toHaveProperty('related_dataflows');
    expect(selfOnly.structuredContent).not.toHaveProperty('notice');
    expect(http.calls.some((c) => c.request.url.includes('/v2/structure/dataflow/'))).toBe(false);
  });

  it('handles exact 20/21 inline threshold, dot-only key + case-only _t notice escaping, warm catalog peek, and passes definition linter', async () => {
    const boundaryFlow = 'OECD.TEST,DSD_BOUND@DF_BOUND';
    const codes20 = Array.from({ length: 20 }, (_, i) => (i === 0 ? '_T' : `C${i}`));
    const codes21 = Array.from({ length: 21 }, (_, i) => `P${i}`);
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.TEST/DSD_BOUND@DF_BOUND?references=datastructure`,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.TEST',
                  id: 'DSD_BOUND@DF_BOUND',
                  annotations: [
                    {
                      type: 'RELATED_DATA',
                      title: 'V2/structure/dataflow/,/DSD_COMP@DF_COMP/latest',
                    },
                  ],
                },
              ],
              dataStructures: [
                {
                  id: 'DSD_BOUND',
                  dataStructureComponents: {
                    dimensionList: {
                      dimensions: [
                        {
                          id: 'EXACT_20',
                          position: 0,
                          name: 'Exactly twenty',
                          localRepresentation: {
                            enumeration:
                              'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_20(1.0)',
                          },
                        },
                        {
                          id: 'OVER_21',
                          position: 1,
                          name: 'Twenty one',
                          localRepresentation: {
                            enumeration:
                              'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_21(1.0)',
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          }),
      },
      {
        match: `${FAKE_BASE}/dataflow`,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.OTHER',
                  id: 'DSD_COMP@DF_COMP',
                  name: 'Companion *flow* [test]',
                },
              ],
            },
          }),
      },
      {
        match: `${FAKE_BASE}/availableconstraint/OECD.TEST,DSD_BOUND%40DF_BOUND/_t./all/all?mode=available&references=codelist`,
        respond: () =>
          cacheableJson({
            data: {
              contentConstraints: [
                {
                  annotations: [{ id: 'obs_count', title: '10', type: 'sdmx_metrics' }],
                  cubeRegions: [
                    {
                      isIncluded: true,
                      keyValues: [
                        { id: 'EXACT_20', values: codes20 },
                        { id: 'OVER_21', values: codes21 },
                      ],
                    },
                  ],
                },
              ],
              codelists: [
                {
                  agencyID: 'OECD',
                  id: 'CL_20',
                  version: '1.0',
                  codes: codes20.map((id) => ({ id, name: id === '_T' ? 'Total' : `Item ${id}` })),
                },
                {
                  agencyID: 'OECD',
                  id: 'CL_21',
                  version: '1.0',
                  codes: codes21.map((id) => ({ id, name: `Over ${id}` })),
                },
              ],
            },
          }),
      },
      {
        match: `${FAKE_BASE}/availableconstraint/OECD.TEST,DSD_BOUND%40DF_BOUND/all/all/all?mode=available&references=codelist`,
        respond: () =>
          cacheableJson({
            data: {
              contentConstraints: [
                {
                  annotations: [{ id: 'obs_count', title: '10', type: 'sdmx_metrics' }],
                  cubeRegions: [
                    {
                      isIncluded: true,
                      keyValues: [{ id: 'EXACT_20', values: codes20 }],
                    },
                  ],
                },
              ],
              codelists: [
                {
                  agencyID: 'OECD',
                  id: 'CL_20',
                  version: '1.0',
                  codes: codes20.map((id) => ({ id, name: id === '_T' ? 'Total' : `Item ${id}` })),
                },
              ],
            },
          }),
      },
    );

    // Warm catalog first -> related_dataflows resolves with 0 v2 stub requests
    await getStructureService().fetchDataflows(new UpstreamBudget());

    const res = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: boundaryFlow,
      key: '_t.',
    });
    expect(res.isError).toBeFalsy();
    expect(http.calls.some((c) => c.request.url.includes('/v2/structure/dataflow/'))).toBe(false);
    const sc = res.structuredContent as {
      dimensions: Array<{ available_codes?: unknown[]; available_count?: number; id: string }>;
      notice?: string;
      related_dataflows?: Array<{ flow_ref: string; name?: string }>;
    };
    expect(sc.dimensions[0]?.available_count).toBe(20);
    expect(sc.dimensions[0]?.available_codes).toHaveLength(20);
    expect(sc.dimensions[1]?.available_count).toBe(21);
    expect(sc.dimensions[1]?.available_codes).toBeUndefined();
    expect(sc.related_dataflows).toEqual([
      { flow_ref: 'OECD.OTHER,DSD_COMP@DF_COMP', name: 'Companion *flow* [test]' },
    ]);
    expect(sc.notice).toContain('EXACT_20 "_t" matches "_T" only by case');
    expect(sc.notice).toContain('OVER_21: 21');
    expect(sc.notice).not.toContain('EXACT_20: 20');
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    // enrichmentTrailer wraps "_t" and "_T" in code spans without \_
    expect(text).toContain('"`_t`"');
    expect(text).toContain('"`_T`"');
    expect(text).not.toContain('\\_t');
    expect(text).not.toContain('\\_T');
    // Markdown metacharacters in related dataflow name are escaped
    expect(text).toContain('Companion \\*flow\\* \\[test\\]');

    // Dot-only key ".." on 2-dim flow (3 segments != 2) triggers dotOnlyKeyNotice
    const dotOnly = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: boundaryFlow,
      key: '..',
    });
    expect(dotOnly.isError).toBeFalsy();
    expect((dotOnly.structuredContent as { notice?: string }).notice).toContain(
      'The dot-only key has 3 segments; this dataflow has 2 dimensions. Selected all series.',
    );

    // Definition linter reports zero errors and zero warnings (format-parity + describe-on-fields)
    const report = validateDefinitions({ tools: [oecdGetDatasetInfo] });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('#95: resolves archived OECD dataflow (case-insensitive) via /archive/rest with key availability, archived: true, and non-updated notice', async () => {
    const archiveRoot = `${FAKE_BASE}/archive/rest`;
    http.route(
      {
        match: `${archiveRoot}/dataflow/OECD/DF_EO83_OUTLOOK83?references=datastructure`,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD',
                  id: 'DF_EO83_OUTLOOK83',
                  version: '1.0',
                  name: 'Economic Outlook No 83 - June 2008 - Public version',
                },
              ],
              dataStructures: [
                {
                  id: 'DSD_EO83_OUTLOOK83',
                  dataStructureComponents: {
                    dimensionList: {
                      dimensions: [
                        {
                          id: 'LOCATION',
                          position: 0,
                          conceptIdentity:
                            'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD:CS_EO83_OUTLOOK83(1.0).LOCATION',
                          localRepresentation: {
                            enumeration:
                              'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_EO83_OUTLOOK83__LOCATION(1.0)',
                          },
                        },
                        { id: 'VARIABLE', position: 1 },
                        { id: 'FREQUENCY', position: 2 },
                      ],
                      timeDimensions: [{ id: 'TIME_PERIOD', position: 3 }],
                    },
                  },
                },
              ],
            },
          }),
      },
      {
        match: `${archiveRoot}/conceptscheme/OECD/CS_EO83_OUTLOOK83/1.0`,
        respond: () =>
          cacheableJson({
            data: {
              conceptSchemes: [
                {
                  id: 'CS_EO83_OUTLOOK83',
                  concepts: [{ id: 'LOCATION', name: 'Country' }],
                },
              ],
            },
          }),
      },
      {
        match: `${archiveRoot}/dataflow/OECD/DF_EO83_OUTLOOK83/all`,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [{ agencyID: 'OECD', id: 'DF_EO83_OUTLOOK83', version: '1.0' }],
            },
          }),
      },
      {
        match: `${archiveRoot}/contentconstraint/OECD/CR_A_DF_EO83_OUTLOOK83/1.0?detail=allstubs`,
        respond: () =>
          cacheableJson({
            data: { contentConstraints: [{ validFrom: '2024-04-26T16:13:25Z' }] },
          }),
      },
      {
        match: `${archiveRoot}/availableconstraint/OECD,DF_EO83_OUTLOOK83/USA..A/all/all?mode=available&references=codelist`,
        respond: () =>
          cacheableJson({
            data: {
              contentConstraints: [
                {
                  annotations: [{ id: 'obs_count', title: '9251', type: 'sdmx_metrics' }],
                  constraintAttachment: {
                    dataflows: [
                      'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD:DF_EO83_OUTLOOK83(1.0)',
                    ],
                  },
                  cubeRegions: [
                    {
                      isIncluded: true,
                      keyValues: [
                        { id: 'LOCATION', values: ['USA', 'FRA'] },
                        { id: 'VARIABLE', values: ['GDPV', 'UNR'] },
                        { id: 'FREQUENCY', values: ['A'] },
                        {
                          id: 'TIME_PERIOD',
                          timeRange: {
                            startPeriod: { period: '1960-01-01T00:00:00' },
                            endPeriod: { period: '2009-12-31T23:59:59' },
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
              codelists: [
                {
                  agencyID: 'OECD',
                  id: 'CL_EO83_OUTLOOK83__LOCATION',
                  version: '1.0',
                  codes: [
                    { id: 'USA', name: 'United States' },
                    { id: 'FRA', name: 'France' },
                  ],
                },
              ],
            },
          }),
      },
    );

    const res = await runToolContract(oecdGetDatasetInfo, {
      flow_ref: 'oecd,DF_EO83_OUTLOOK83',
      key: 'USA..A',
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      flow_ref: 'oecd,DF_EO83_OUTLOOK83',
      archived: true,
      version: '1.0',
      data_last_updated: '2024-04-26T16:13:25Z',
      observation_count: 9251,
      time_range: { start: '1960-01-01', end: '2009-12-31' },
      notice: expect.stringContaining('archived OECD dataflow that OECD no longer updates'),
    });
    const sc = res.structuredContent as {
      dimensions: Array<{ available_codes?: Array<{ id: string; name: string }>; id: string }>;
    };
    expect(sc.dimensions[0]?.available_codes).toEqual([
      { id: 'USA', name: 'United States' },
      { id: 'FRA', name: 'France' },
    ]);
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Status: archived (no longer updated by OECD)');
    expect(text).toContain('archived OECD dataflow that OECD no longer updates');
  });
});
