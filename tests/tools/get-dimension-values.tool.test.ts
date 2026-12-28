/**
 * @fileoverview Tests for oecd_get_dimension_values tool.
 * @module tests/tools/get-dimension-values.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { oecdGetDimensionValues } from '@/mcp-server/tools/definitions/get-dimension-values.tool.js';
import * as availabilityModule from '@/services/oecd-structure/availability.js';
import { initStructureService } from '@/services/oecd-structure/oecd-structure-service.js';
import { declaredRecovery, toolWireError, toolWireFailure } from '../helpers/error-contract.js';
import { cacheableJson, noResultsFound } from '../helpers/oecd-response.js';
import {
  installScriptedFetch,
  json,
  observe,
  PROXY_PAGE,
  rejectionOf,
  runUntil,
  type ScriptedAnswer,
  type ScriptedFetch,
  STALL,
} from '../helpers/scripted-fetch.js';

/**
 * Before the imports run: `tool()` emits the input schema once at definition
 * time, and the `limit` schema's getters read the server config, so importing
 * the tool parses that config. The base URL and timeout have to be in the
 * environment by then.
 */
vi.hoisted(() => {
  process.env.OECD_BASE_URL = 'https://fake.oecd.test';
  process.env.OECD_TIMEOUT_MS = '5000';
});

/** OECD's own wording for the request-rate throttle, which is charged across every endpoint. */
const THROTTLE_BODY =
  'You have exceeded the number of requests currently permitted in the OECD Data API.';

/**
 * A throttle naming a wait longer than the retry budget, so the refusal surfaces
 * on the first attempt instead of spending the backoff inside the test.
 */
function throttleResponse(): Response {
  return new Response(THROTTLE_BODY, { status: 429, headers: { 'retry-after': '99999' } });
}

const FAKE_BASE = 'https://fake.oecd.test';

/** The dataflow route every structure lookup for `OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I` starts at. */
const REFERENCE_URL = `${FAKE_BASE}/dataflow/OECD.SDD.NAD/DSD_NAAG@DF_NAAG_I?references=datastructure`;

// Real API format: positions are 0-based, enumeration is a string URN, timeDimensions is an array.
// DSD with one dimension that has a codelist and one that doesn't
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
                id: 'MEASURE',
                position: 1,
                name: 'Measure',
                localRepresentation: {},
              },
            ],
            timeDimensions: [
              {
                id: 'TIME_PERIOD',
                name: 'Time Period',
              },
            ],
          },
        },
      },
    ],
  },
};

const CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          { id: 'A', name: 'Annual' },
          { id: 'Q', name: 'Quarterly' },
          { id: 'M', name: 'Monthly' },
        ],
      },
    ],
  },
};

describe('oecdGetDimensionValues', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  it('returns codes for a dimension with a codelist', async () => {
    // First fetch → DSD, second fetch → codelist
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(DSD_RESPONSE))
        .mockResolvedValueOnce(Response.json(CODELIST_RESPONSE)),
    );

    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
    });
    const result = await oecdGetDimensionValues.handler(input, ctx);

    expect(result.source).toBe('OECD');
    expect(result.code_count).toBe(3);
    expect(result.codes).toEqual([
      { id: 'A', name: 'Annual' },
      { id: 'Q', name: 'Quarterly' },
      { id: 'M', name: 'Monthly' },
    ]);
  });

  it('enriches with a notice for a dimension with no codelist reference', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(DSD_RESPONSE)));

    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'MEASURE',
    });
    const result = await oecdGetDimensionValues.handler(input, ctx);

    expect(result.code_count).toBe(0);
    expect(result.codes).toHaveLength(0);

    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toMatch(/no fixed codelist/i);
    expect(notice).toMatch(/free-form/i);
  });

  it('leaves the notice unset when the dimension has a codelist', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(DSD_RESPONSE))
        .mockResolvedValueOnce(Response.json(CODELIST_RESPONSE)),
    );

    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
    });
    await oecdGetDimensionValues.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('reads the codelist at the version the dimension references', async () => {
    /**
     * The unversioned endpoint answers with the root's current latest, which
     * for a codelist that has moved on since the datastructure was published
     * offers codes the dimension rejects.
     */
    const http = createFetchMock();
    http.route(
      { match: REFERENCE_URL, respond: () => Response.json(DSD_RESPONSE) },
      {
        match: `${FAKE_BASE}/codelist/OECD/CL_FREQ/1.0`,
        respond: () => Response.json(CODELIST_RESPONSE),
      },
      // Latest, carrying a code the referenced revision does not have.
      {
        match: `${FAKE_BASE}/codelist/OECD/CL_FREQ`,
        respond: () =>
          Response.json({ data: { codelists: [{ codes: [{ id: 'W', name: 'Weekly' }] }] } }),
      },
    );
    http.install();

    try {
      const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
      const input = oecdGetDimensionValues.input.parse({
        flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
        dimension_id: 'FREQ',
      });
      const result = await oecdGetDimensionValues.handler(input, ctx);

      expect(result.codes.map((c) => c.id)).toEqual(['A', 'Q', 'M']);
      expect(http.calls.map((c) => c.request.url)).toEqual([
        REFERENCE_URL,
        `${FAKE_BASE}/codelist/OECD/CL_FREQ/1.0`,
      ]);
    } finally {
      http.restore();
    }
  });

  it('reports a missing pinned codelist without using its latest revision', async () => {
    const http = createFetchMock();
    const reference = REFERENCE_URL.replace('?', '/1.1?');
    const pinned = `${FAKE_BASE}/codelist/OECD/CL_FREQ/1.0`;
    http.route(
      { match: reference, respond: () => Response.json(DSD_RESPONSE) },
      { match: pinned, respond: noResultsFound },
      {
        match: `${FAKE_BASE}/codelist/OECD/CL_FREQ`,
        respond: () => Response.json(CODELIST_RESPONSE),
      },
    );
    http.install();
    try {
      const { error, text } = await toolWireFailure(oecdGetDimensionValues, {
        flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
        dimension_id: 'FREQ',
        version: '1.1',
      });
      const hint = declaredRecovery(oecdGetDimensionValues, 'codelist_not_found');
      expect(error.data).toMatchObject({ reason: 'codelist_not_found', recovery: { hint } });
      expect(text).toContain(hint);
      expect(http.calls.map((call) => call.request.url)).toEqual([reference, pinned]);
    } finally {
      http.restore();
    }
  });

  it('throws ctx.fail(invalid_flow_ref) for malformed flow_ref', async () => {
    // No request is issued for a string that is not a flow reference, so
    // "not found" would assert something this tool never checked — and its hint
    // sends the caller to re-look-up a reference they may already hold.
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'BAD',
      dimension_id: 'FREQ',
    });
    await expect(toolWireError(oecdGetDimensionValues, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_flow_ref',
        recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'invalid_flow_ref') },
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws ctx.fail(dataflow_not_found) when 200 response has empty dataStructures', async () => {
    // A ref that no route resolves to a datastructure is a NotFound from the
    // service; the tool maps it to the dataflow_not_found contract entry. A
    // fresh Response per call, since a body reads once and more than one route
    // is tried.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ data: { dataStructures: [] } }))),
    );
    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_MISSING@DF_MISSING',
      dimension_id: 'FREQ',
    });
    await expect(oecdGetDimensionValues.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dataflow_not_found' },
    });
  });

  it('throws ctx.fail(dimension_not_found) for an unknown dimension_id', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(DSD_RESPONSE)));
    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'NONEXISTENT',
    });
    await expect(oecdGetDimensionValues.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dimension_not_found' },
    });
  });

  it('names a throttled datastructure read rate_limited, not an unexplained refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => Promise.resolve(throttleResponse())),
    );
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
    });

    await expect(toolWireError(oecdGetDimensionValues, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: {
        reason: 'rate_limited',
        retryable: true,
        recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'rate_limited') },
      },
    });
  });

  it('names a throttled codelist read too, which no datastructure catch covers', async () => {
    // The codelist is fetched after the datastructure resolves, outside the
    // catch that handles it. OECD charges the throttle across every endpoint,
    // so the refusal lands on whichever of the two is in flight.
    const http = createFetchMock();
    http.route(
      { match: REFERENCE_URL, respond: () => Response.json(DSD_RESPONSE) },
      { match: `${FAKE_BASE}/codelist/OECD/CL_FREQ/1.0`, respond: () => throttleResponse() },
    );
    http.install();

    try {
      const input = oecdGetDimensionValues.input.parse({
        flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
        dimension_id: 'FREQ',
      });

      await expect(toolWireError(oecdGetDimensionValues, input)).resolves.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: {
          reason: 'rate_limited',
          recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'rate_limited') },
        },
      });
    } finally {
      http.restore();
    }
  });

  it('names a status it does not model upstream_error rather than passing the code bare', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => Promise.resolve(new Response('Forbidden', { status: 403 }))),
    );
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
    });

    await expect(toolWireError(oecdGetDimensionValues, input)).resolves.toMatchObject({
      data: {
        reason: 'upstream_error',
        recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'upstream_error') },
      },
    });
  });

  it('formats output with code table', () => {
    const output = {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      codes: [
        { id: 'A', name: 'Annual' },
        { id: 'Q', name: 'Quarterly' },
      ],
      code_count: 2,
      available_only: false,
      source: 'OECD' as const,
    };
    const blocks = oecdGetDimensionValues.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('FREQ');
    expect(text).toContain('Annual');
    expect(text).toContain('Quarterly');
    expect(text).toContain('Source: OECD');
  });

  it('carries the notice on both client surfaces when the dimension has no codelist', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(DSD_RESPONSE)));

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'MEASURE',
    });

    // structuredContent clients (Claude Code) read the merged output object.
    expect(result.structuredContent).toMatchObject({
      dimension_id: 'MEASURE',
      code_count: 0,
      notice: expect.stringContaining('no fixed codelist'),
    });
    // content[] clients (Claude Desktop) read the enrichment trailer.
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('MEASURE');
    expect(text).toContain('no fixed codelist');
    expect(text).toContain('Source: OECD');
  });
});

// ── Filtering and pagination over a large codelist ────────────────────────────

/** Stands in for UNIT_MEASURE — a codelist far past any sane page. */
const LARGE_CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          ...Array.from({ length: 1163 }, (_, i) => ({
            id: `C${i}`,
            name: `Filler measure ${i}`,
          })),
          { id: 'PA', name: 'Percent per annum' },
        ],
      },
    ],
  },
};

function stubLargeCodelist() {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json(DSD_RESPONSE))
      .mockImplementation(() => Promise.resolve(Response.json(LARGE_CODELIST_RESPONSE))),
  );
}

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

/** Everything `content[]` carries, as one string. */
function textOf(result: ToolResult): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

/** What a CommonMark reader reads `content[]` as — the text with every Markdown escape resolved. */
function renderedOf(result: ToolResult): string {
  return new MarkdownIt()
    .parse(textOf(result), {})
    .flatMap((token) => token.children ?? [token])
    .map((token) => (token.type === 'text' || token.type === 'code_inline' ? token.content : ''))
    .join('');
}

/** The clamp sentence a `limit` of 20,000 adds to the page's one notice. */
const CLAMP_20000 = '`limit` 20000 is above the per-call maximum of 10000; served 10000.';

describe('oecdGetDimensionValues filtering', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  it('narrows both client surfaces to the matching code and discloses the total', async () => {
    stubLargeCodelist();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      query: 'percent per annum',
    });

    // structuredContent no longer carries the whole 1,164-code list.
    expect(result.structuredContent).toMatchObject({
      code_count: 1,
      codes: [{ id: 'PA', name: 'Percent per annum' }],
      effectiveQuery: 'percent per annum',
    });
    // content[] reaches the same code, which used to sit past the 50-row cap.
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Percent per annum');
    expect(text).not.toContain('Filler measure');
  });

  it('matches the code id as well as the label', async () => {
    stubLargeCodelist();

    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      query: 'pa',
    });
    const result = await oecdGetDimensionValues.handler(input, ctx);

    expect(result.codes.map((c) => c.id)).toContain('PA');
  });

  it('pages the codelist by default rather than returning all 1,164 codes', async () => {
    stubLargeCodelist();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
    });

    expect(result.structuredContent).toMatchObject({ code_count: 50, totalCount: 1164 });
    expect((result.structuredContent as { codes: unknown[] }).codes).toHaveLength(50);
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('1164');
    expect(text).toMatch(/Showing codes 1–50 of 1164/);
  });

  it('returns an empty page for an offset past the end rather than an error', async () => {
    stubLargeCodelist();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      offset: 5000,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      codes: [],
      totalCount: 1164,
      notice: expect.stringContaining('past the 1164 matching codes'),
    });
  });

  it('explains an empty filtered result instead of reporting no codelist', async () => {
    stubLargeCodelist();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      query: 'zzz-nothing-matches',
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      effectiveQuery: 'zzz-nothing-matches',
      notice: expect.stringContaining('No code in FREQ matches'),
    });
    // Distinct from the dimension-has-no-codelist notice.
    expect((result.structuredContent as { notice: string }).notice).not.toContain(
      'no fixed codelist',
    );
  });

  it('keeps the caller query raw in the notice and escapes it only where content[] renders it', async () => {
    stubLargeCodelist();

    const query = '*rate* [x](y) #';
    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      query,
    });

    // structuredContent carries the notice as written, with no Markdown escapes in it.
    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      effectiveQuery: query,
      notice:
        'No code in FREQ matches "*rate* [x](y) #". Try a shorter term, or omit query to page the full 1164-code list.',
    });
    // content[] escapes it, and a CommonMark parse reads the query back verbatim.
    const raw = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(raw).toContain(
      '> No code in FREQ matches "\\*rate\\* \\[x\\](y) #". Try a shorter term, or omit query to page the full 1164-code list.',
    );
    const rendered = new MarkdownIt()
      .parse(raw, {})
      .flatMap((token) => token.children ?? [token])
      .map((token) => (token.type === 'text' || token.type === 'code_inline' ? token.content : ''))
      .join('');
    expect(rendered).toContain(
      'No code in FREQ matches "*rate* [x](y) #". Try a shorter term, or omit query to page the full 1164-code list.',
    );
  });

  it('honors an explicit limit and offset', async () => {
    stubLargeCodelist();

    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      limit: 3,
      offset: 2,
    });
    const result = await oecdGetDimensionValues.handler(input, ctx);

    expect(result.codes.map((c) => c.id)).toEqual(['C2', 'C3', 'C4']);
    expect(getEnrichment(ctx).totalCount).toBe(1164);
  });

  it('names the last page as the last rather than pointing at an empty one', async () => {
    stubLargeCodelist();

    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      limit: 500,
      offset: 1000,
    });
    const result = await oecdGetDimensionValues.handler(input, ctx);

    expect(result.code_count).toBe(164);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('Showing codes 1001–1164 of 1164');
    expect(notice).toContain('This is the last page.');
    expect(notice).not.toContain('next page');
  });

  it('points at the next page by absolute offset rather than by an increment', async () => {
    stubLargeCodelist();

    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      limit: 20,
      offset: 30,
    });
    await oecdGetDimensionValues.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toContain('Advance offset to 50 for the next page');
  });

  it('serves a limit of 501 as asked, with no clamp sentence', async () => {
    stubLargeCodelist();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      limit: 501,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      code_count: 501,
      totalCount: 1164,
      notice:
        'Showing codes 1–501 of 1164. Advance offset to 501 for the next page, or pass query to narrow by code or label.',
    });
  });

  it('serves a limit at the cap with neither a clamp nor a paging sentence', async () => {
    stubLargeCodelist();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      limit: 10_000,
    });

    expect(result.structuredContent).toMatchObject({ code_count: 1164 });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('serves a limit above the cap at the cap, in one notice with the paging sentence, on both surfaces', async () => {
    stubLargeCodelist();
    const notice = `${CLAMP_20000} Showing codes 1001–1164 of 1164. This is the last page.`;

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      limit: 20_000,
      offset: 1000,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ code_count: 164, totalCount: 1164, notice });
    expect(textOf(result)).toContain(notice);
    expect(textOf(result)).not.toContain('\\`limit\\`');
    expect(renderedOf(result)).toContain(notice.replace('`limit`', 'limit'));
  });

  it('leaves totalCount unset when the page covers every match', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(DSD_RESPONSE))
        .mockResolvedValueOnce(Response.json(CODELIST_RESPONSE)),
    );

    const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
    const input = oecdGetDimensionValues.input.parse({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
    });
    const result = await oecdGetDimensionValues.handler(input, ctx);

    expect(result.code_count).toBe(3);
    expect(getEnrichment(ctx).totalCount).toBeUndefined();
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('renders every code on the page, with no formatter-side cap', async () => {
    const output = {
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      dimension_id: 'FREQ',
      codes: Array.from({ length: 120 }, (_, i) => ({ id: `C${i}`, name: `Measure ${i}` })),
      code_count: 120,
      available_only: false,
      source: 'OECD' as const,
    };
    const text = (oecdGetDimensionValues.format!(output)[0] as { text: string }).text;

    expect(text).toContain('| C0 | Measure 0 |');
    expect(text).toContain('| C119 | Measure 119 |');
    expect(text).not.toContain('Showing first 50');
  });
});

// ── Upstream failure wiring ───────────────────────────────────────────────────

/**
 * How each upstream failure reaches this tool's caller, from either of its two
 * reads — the datastructure, and the codelist that sits outside the
 * datastructure's catch. The mechanisms — the reason mapping and the call's
 * budget — are tabled at the HTTP boundary; these prove the tool is wired to
 * them, one case per side of each branch.
 */
describe('oecdGetDimensionValues upstream failure wiring', () => {
  const input = { flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I', dimension_id: 'FREQ' };
  let configured: { baseUrl: string; timeoutMs: number };
  let fake: ScriptedFetch | undefined;

  /** Answer the datastructure and the codelist each from its own script. */
  function serve(datastructure: ScriptedAnswer, codelist = json(CODELIST_RESPONSE)): ScriptedFetch {
    fake = installScriptedFetch((url) => (url.includes('/codelist/') ? codelist : datastructure));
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
    const hint = declaredRecovery(oecdGetDimensionValues, 'upstream_unreadable');

    const { error, text } = await toolWireFailure(oecdGetDimensionValues, input);

    expect(http.requests.map((r) => r.url)).toEqual([REFERENCE_URL]);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unreadable', recovery: { hint }, retryable: false },
    });
    expect(error.message).toContain('not JSON (declared content type: text/html)');
    expect(text).toContain(hint);
  });

  it('names a codelist body that is not JSON upstream_unreadable, after one codelist request', async () => {
    const http = serve(json(DSD_RESPONSE), PROXY_PAGE);

    const error = await toolWireError(oecdGetDimensionValues, input);

    expect(http.requestsTo('/codelist/')).toHaveLength(1);
    expect(error.data).toMatchObject({
      reason: 'upstream_unreadable',
      recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'upstream_unreadable') },
    });
    expect(error.message).toContain('not JSON (declared content type: text/html)');
  });

  it('names a datastructure that points at a codelist outside the SDMX character set upstream_unreadable, without requesting it', async () => {
    const outsideCharset = JSON.parse(
      JSON.stringify(DSD_RESPONSE).replace('OECD:CL_FREQ(1.0)', 'OECD:CL/FREQ(1.0)'),
    ) as unknown;
    const http = serve(json(outsideCharset));

    const error = await toolWireError(oecdGetDimensionValues, input);

    expect(http.requestsTo('/codelist/')).toHaveLength(0);
    expect(error.data).toMatchObject({ reason: 'upstream_unreadable' });
    expect(error.message).toContain('OECD/CL/FREQ');
  });

  it('names a datastructure 422 upstream_error, carrying the status and OECD’s text', async () => {
    serve({ body: 'Semantic error in the structure query', kind: 'answer', status: 422 });

    const error = await toolWireError(oecdGetDimensionValues, input);

    expect(error.data).toMatchObject({
      reason: 'upstream_error',
      recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'upstream_error') },
    });
    expect(error.message).toContain(
      'OECD answered HTTP 422: Semantic error in the structure query',
    );
  });

  it('gives a stalled codelist only what a slow datastructure left of the one budget', async () => {
    vi.useFakeTimers({ now: 0 });
    const http = serve(json(DSD_RESPONSE, 20_000), STALL);

    const call = observe(toolWireError(oecdGetDimensionValues, input));
    const { outcome, pendingBefore } = await runUntil(call, 50_000);

    expect(pendingBefore).toBe(true);
    expect(call.settledAtMs).toBe(50_000);
    expect(http.requestsTo('/codelist/')).toEqual([
      { atMs: 20_000, url: `${FAKE_BASE}/codelist/OECD/CL_FREQ/1.0` },
    ]);
    expect(outcome).toMatchObject({
      status: 'fulfilled',
      value: {
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'upstream_timeout',
          recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'upstream_timeout') },
        },
      },
    });
  });

  it('lets a failure with no OECD answer behind it through as itself', async () => {
    getServerConfig().baseUrl = 'ftp://fake.oecd.test';
    initStructureService();
    const http = serve(json(DSD_RESPONSE));

    const error = await toolWireError(oecdGetDimensionValues, input);

    expect(http.requests).toHaveLength(0);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_url' },
    });
  });
});

// ── The codes with data: available_only and key ───────────────────────────────

const FLOW_REF = 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I';
const CODELIST_URL = `${FAKE_BASE}/codelist/OECD/CL_FREQ/1.0`;

/** The availability URL for {@link FLOW_REF} under `key`. */
function availabilityUrl(key = 'all', root = FAKE_BASE): string {
  return `${root}/availableconstraint/OECD.SDD.NAD,DSD_NAAG%40DF_NAAG_I/${key}/all/all?mode=available`;
}

/**
 * An `availableconstraint` message in the shape OECD sends: each dimension's
 * codes, the `TIME_PERIOD` range — OECD's inverted no-data sentinel when no
 * range is given — and the `obs_count` annotation.
 */
function availabilityOf(
  codes: Record<string, string[]>,
  obsCount: number,
  range?: { end: string; start: string },
): unknown {
  return {
    data: {
      contentConstraints: [
        {
          id: 'CC',
          annotations: [{ id: 'obs_count', title: String(obsCount), type: 'sdmx_metrics' }],
          type: 'Actual',
          cubeRegions: [
            {
              isIncluded: true,
              keyValues: [
                ...Object.entries(codes).map(([id, values]) => ({ id, values })),
                {
                  id: 'TIME_PERIOD',
                  timeRange: {
                    startPeriod: {
                      period: `${range?.start ?? '9999-01-01'}T00:00:00`,
                      isInclusive: true,
                    },
                    endPeriod: {
                      period: `${range?.end ?? '0001-12-31'}T23:59:59`,
                      isInclusive: true,
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

/** What OECD answers for {@link FLOW_REF} with key `all`: FREQ carries a code CL_FREQ 1.0 does not list. */
const ALL_SERIES = availabilityOf({ FREQ: ['Q', 'W', 'A'], MEASURE: ['B1GQ', 'P3'] }, 1234, {
  start: '1990-01-01',
  end: '2024-12-31',
});

describe('oecdGetDimensionValues available_only and key', () => {
  let configured: { baseUrl: string; clampLimits: boolean; timeoutMs: number };
  let fake: ScriptedFetch | undefined;

  /** Answer each of the three reads from its own script. */
  function serve(answers: {
    availability?: ScriptedAnswer;
    codelist?: ScriptedAnswer;
    datastructure?: ScriptedAnswer;
  }): ScriptedFetch {
    fake = installScriptedFetch((url) => {
      if (url.includes('/availableconstraint/')) {
        if (!answers.availability) throw new Error(`Unexpected availability request: ${url}`);
        return answers.availability;
      }
      if (url.includes('/codelist/')) return answers.codelist ?? json(CODELIST_RESPONSE);
      return answers.datastructure ?? json(DSD_RESPONSE);
    });
    return fake;
  }

  beforeEach(() => {
    const config = getServerConfig();
    configured = {
      baseUrl: config.baseUrl,
      clampLimits: config.clampLimits,
      timeoutMs: config.timeoutMs,
    };
    initStructureService();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Object.assign(getServerConfig(), configured);
    initStructureService();
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it('lists only the codes with data, in codelist order, then those the codelist lacks under their id', async () => {
    serve({ availability: json(ALL_SERIES) });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      available_only: true,
    });

    expect(result.structuredContent).toEqual({
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      codes: [
        { id: 'A', name: 'Annual' },
        { id: 'Q', name: 'Quarterly' },
        { id: 'W', name: 'W' },
      ],
      code_count: 3,
      available_only: true,
      time_range: { start: '1990-01-01', end: '2024-12-31' },
      observation_count: 1234,
      source: 'OECD',
    });
    const text = textOf(result);
    expect(text).toContain('only codes with data in this dataflow (available_only: true)');
    expect(text).toContain('Time range: 1990-01-01 to 2024-12-31');
    expect(text).toContain('Observations: 1234');
    expect(text).toContain('| W | W |');
    expect(text).not.toContain('Monthly');
  });

  it('reads availability at the key-less URL beside the datastructure and the codelist', async () => {
    const http = serve({ availability: json(ALL_SERIES) });

    await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      available_only: true,
    });

    const urls = http.requests.map((r) => r.url);
    expect(urls).toHaveLength(3);
    expect(urls).toEqual(expect.arrayContaining([REFERENCE_URL, CODELIST_URL, availabilityUrl()]));
  });

  it('uses the same unbounded availability URL for an omitted key and explicit all', async () => {
    const http = serve({ availability: json(ALL_SERIES) });
    const base = { flow_ref: FLOW_REF, dimension_id: 'FREQ' };
    const withoutKey = await runToolContract(oecdGetDimensionValues, {
      ...base,
      available_only: true,
    });
    const withAll = await runToolContract(oecdGetDimensionValues, { ...base, key: 'all' });

    expect(withAll.structuredContent).toEqual(withoutKey.structuredContent);
    expect(textOf(withAll)).toEqual(textOf(withoutKey));
    expect(http.requestsTo('/availableconstraint/').map(({ url }) => url)).toEqual([
      availabilityUrl(),
      availabilityUrl(),
    ]);
  });

  it('keeps a dot alias exact on a two-dimension flow', async () => {
    const http = serve({ availability: json(ALL_SERIES) });
    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: '.',
    });
    expect(result.structuredContent).toMatchObject({ code_count: 3, available_only: true });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(http.requestsTo('/availableconstraint/').map(({ url }) => url)).toEqual([
      availabilityUrl(),
    ]);
  });

  it('combines dot-only key arity and paging notices', async () => {
    const structure = structuredClone(DSD_RESPONSE);
    const dimensions =
      structure.data.dataStructures[0]!.dataStructureComponents.dimensionList.dimensions;
    dimensions.push({
      id: 'REF_AREA',
      position: 2,
      name: 'Reference area',
      localRepresentation: {},
    });
    const http = serve({ availability: json(ALL_SERIES), datastructure: json(structure) });
    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: '%2E',
      limit: 1,
    });
    const note =
      'The dot-only key has 2 segments; this dataflow has 3 dimensions. Selected all series.';
    expect(result.structuredContent).toMatchObject({
      code_count: 1,
      available_only: true,
      notice: expect.stringContaining(note),
    });
    expect(renderedOf(result)).toContain(note);
    expect(renderedOf(result)).toContain('Showing codes 1–1 of 3');
    expect(http.requestsTo('/availableconstraint/').map(({ url }) => url)).toEqual([
      availabilityUrl(),
    ]);
  });

  it('filters by each period bound and caches availability separately for each window', async () => {
    const http = createFetchMock();
    const coverage = { start: '1990-01-01', end: '2024-12-31' };
    const byStart = `${availabilityUrl()}&startPeriod=2024-02-29`;
    const byEnd = `${availabilityUrl()}&endPeriod=1990-Q1`;
    http.route(
      { match: REFERENCE_URL, respond: () => cacheableJson(DSD_RESPONSE) },
      { match: CODELIST_URL, respond: () => cacheableJson(CODELIST_RESPONSE) },
      {
        match: byStart,
        respond: () => cacheableJson(availabilityOf({ FREQ: ['Q', 'M'] }, 8, coverage)),
      },
      { match: byEnd, respond: () => cacheableJson(availabilityOf({ FREQ: ['A'] }, 1, coverage)) },
    );
    http.install();
    const base = { flow_ref: FLOW_REF, dimension_id: 'FREQ', limit: 1 };
    try {
      const start = { ...base, start_period: '2024-02-29' };
      const first = await runToolContract(oecdGetDimensionValues, start);
      const second = await runToolContract(oecdGetDimensionValues, {
        ...base,
        end_period: '1990-Q1',
      });
      const page = await runToolContract(oecdGetDimensionValues, { ...start, offset: 1 });
      const pastEnd = await runToolContract(oecdGetDimensionValues, { ...start, offset: 2 });

      expect(http.calls).toHaveLength(4);
      expect(first.structuredContent).toMatchObject({
        codes: [{ id: 'Q', name: 'Quarterly' }],
        available_only: true,
        query_start_period: '2024-02-29',
        time_range: coverage,
        observation_count: 8,
      });
      expect(first.structuredContent).not.toHaveProperty('query_end_period');
      expect(textOf(first)).toContain('Period: from 2024-02-29');
      expect(textOf(first)).toContain('OECD time range: 1990-01-01 to 2024-12-31');
      expect(second.structuredContent).toMatchObject({
        codes: [{ id: 'A', name: 'Annual' }],
        available_only: true,
        query_end_period: '1990-Q1',
        observation_count: 1,
      });
      expect(second.structuredContent).not.toHaveProperty('query_start_period');
      expect(textOf(second)).toContain('Period: through 1990-Q1');
      expect(page.structuredContent).toMatchObject({ codes: [{ id: 'M', name: 'Monthly' }] });
      expect(textOf(page)).toContain('| M | Monthly |');
      expect(pastEnd.structuredContent).toMatchObject({
        codes: [],
        code_count: 0,
        available_only: true,
      });
    } finally {
      http.restore();
    }
  });

  it('discloses an unpinned availability response for a different edition and keeps the codelist', async () => {
    const datastructure = structuredClone(DSD_RESPONSE);
    Object.assign(datastructure.data, { dataflows: [{ version: '1.0' }] });
    const availability = structuredClone(ALL_SERIES) as {
      data: { contentConstraints: Record<string, unknown>[] };
    };
    const [agency, id] = FLOW_REF.split(',');
    Object.assign(availability.data.contentConstraints[0]!, {
      constraintAttachment: {
        dataflows: [`urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=${agency}:${id}(1.1)`],
      },
    });
    const http = serve({ availability: json(availability), datastructure: json(datastructure) });
    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      start_period: '1950',
    });
    const clause = 'OECD returned availability for edition 1.1 instead of 1.0';
    expect(result.structuredContent).toMatchObject({
      version: '1.0',
      available_only: false,
      notice: expect.stringContaining(clause),
    });
    expect(result.structuredContent).not.toHaveProperty('observation_count');
    expect(result.structuredContent).not.toHaveProperty('query_start_period');
    expect(renderedOf(result)).toContain(clause);
    expect(http.requestsTo('/availableconstraint/')).toHaveLength(1);
  });

  it('distinguishes an empty period result with OECD coverage metadata from a failed read', async () => {
    const http = serve({
      availability: json(availabilityOf({}, 0, { start: '1990-01-01', end: '2024-12-31' })),
    });
    const input = {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: 'Q.',
      start_period: '1950',
      end_period: '1950',
    };
    const empty = await runToolContract(oecdGetDimensionValues, input);

    expect(http.requestsTo('/availableconstraint/').map(({ url }) => url)).toEqual([
      `${availabilityUrl('Q.')}&startPeriod=1950&endPeriod=1950`,
    ]);
    expect(empty.structuredContent).toMatchObject({
      available_only: true,
      codes: [],
      observation_count: 0,
      query_start_period: '1950',
      query_end_period: '1950',
      notice: 'OECD records no observations for the requested period under this key.',
    });
    expect(textOf(empty)).toContain('Period: 1950 to 1950');
    expect(renderedOf(empty)).toContain('OECD records no observations for the requested period');

    http.restore();
    initStructureService();
    serve({ availability: { body: 'Refused', kind: 'answer', status: 500 } });
    const failed = await runToolContract(oecdGetDimensionValues, input);
    expect(failed.structuredContent).toMatchObject({ available_only: false, code_count: 3 });
    expect(failed.structuredContent).not.toHaveProperty('query_start_period');
    expect(failed.structuredContent).not.toHaveProperty('query_end_period');
    expect(failed.structuredContent).not.toHaveProperty('observation_count');
    expect(renderedOf(failed)).toContain('Availability could not be read (OECD answered HTTP 500)');
    expect(renderedOf(failed)).toContain('The requested period was not applied.');
  });

  it('rejects an impossible day in a single bound before making an upstream request', async () => {
    const http = serve({});
    const { error, text } = await toolWireFailure(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      end_period: '1900-02-29',
    });
    expect(http.requests).toHaveLength(0);
    expect(error.data.reason).toBe('invalid_period');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: 'end_period "1900-02-29" is not a valid calendar date',
      data: {
        reason: 'invalid_period',
        recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'invalid_period') },
      },
    });
    expect(text).toContain('1900-02-29');
  });

  it('sends the codelist and availability reads together, so the call waits on the slower one', async () => {
    vi.useFakeTimers({ now: 0 });
    const http = serve({
      availability: json(ALL_SERIES, 1000),
      codelist: json(CODELIST_RESPONSE, 1000),
    });

    const call = observe(
      runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'FREQ',
        available_only: true,
      }),
    );
    const { pendingBefore } = await runUntil(call, 1000);

    expect(pendingBefore).toBe(true);
    expect(call.settledAtMs).toBe(1000);
    expect(http.requestsTo('/codelist/').map((r) => r.atMs)).toEqual([0]);
    expect(http.requestsTo('/availableconstraint/').map((r) => r.atMs)).toEqual([0]);
  });

  it.each([
    ['neither available_only nor key', {}],
    ['a blank key', { key: '' }],
    ['blank period bounds', { start_period: '', end_period: '  ' }],
  ])('sends no availability read for %s, only the usual two', async (_case, extra) => {
    const http = serve({});

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      ...extra,
    });

    expect(http.requests.map((r) => r.url)).toEqual([REFERENCE_URL, CODELIST_URL]);
    expect(result.structuredContent).toEqual({
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      codes: [
        { id: 'A', name: 'Annual' },
        { id: 'Q', name: 'Quarterly' },
        { id: 'M', name: 'Monthly' },
      ],
      code_count: 3,
      available_only: false,
      source: 'OECD',
    });
    expect(textOf(result)).toContain('from the whole codelist (available_only: false)');
  });

  it('reads availability under a key, which implies available_only', async () => {
    const http = serve({
      availability: json(
        availabilityOf({ FREQ: ['A', 'Q'], MEASURE: ['B1GQ'] }, 40, {
          start: '2000-01-01',
          end: '2009-12-31',
        }),
      ),
    });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: 'Q.B1GQ',
    });

    expect(http.requestsTo('/availableconstraint/').map((r) => r.url)).toEqual([
      availabilityUrl('Q.B1GQ'),
    ]);
    expect(result.structuredContent).toMatchObject({
      available_only: true,
      codes: [
        { id: 'A', name: 'Annual' },
        { id: 'Q', name: 'Quarterly' },
      ],
      observation_count: 40,
      time_range: { start: '2000-01-01', end: '2009-12-31' },
    });
  });

  it('sends the every-series key unsegmented, with no segment count to check', async () => {
    const http = serve({ availability: json(ALL_SERIES) });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: 'all',
    });

    expect(result.isError).toBeFalsy();
    expect(http.requestsTo('/availableconstraint/').map((r) => r.url)).toEqual([availabilityUrl()]);
  });

  it.each(['Q/A', 'Q A', 'Q.B1GQ?x=1', 'Q.B1GQ#'])(
    'rejects the key %j as invalid_key before any request',
    async (key) => {
      const http = serve({ availability: json(ALL_SERIES) });

      const error = await toolWireError(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'FREQ',
        key,
      });

      expect(http.requests).toHaveLength(0);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'invalid_key',
          recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'invalid_key') },
        },
      });
      expect(error.message).toContain(
        `Key "${key}" holds a character outside the SDMX key set — letters, digits, ".", "+", "_", "-", and "%"`,
      );
    },
  );

  it('rejects a key with fewer segments than dimensions as invalid_key after the datastructure alone', async () => {
    const http = serve({ availability: json(ALL_SERIES) });

    const error = await toolWireError(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: 'Q',
    });

    expect(http.requests.map((r) => r.url)).toEqual([REFERENCE_URL]);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_key',
        recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'invalid_key') },
      },
    });
    expect(error.message).toContain(
      `Key "Q" has 1 segment, but ${FLOW_REF} has 2 dimensions — one segment each, empty for a wildcard`,
    );
  });

  it('trims extra trailing empty segments before calling availability and diagnosing the key', async () => {
    const http = serve({
      availability: json(
        availabilityOf({ FREQ: ['A', 'Q'], MEASURE: ['B1GQ'] }, 40, {
          start: '2000-01-01',
          end: '2009-12-31',
        }),
      ),
    });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: 'Q.B1GQ..',
    });

    expect(result.isError).toBeFalsy();
    expect(http.requestsTo('/availableconstraint/').map((r) => r.url)).toEqual([
      availabilityUrl('Q.B1GQ'),
    ]);
    expect(result.structuredContent).toMatchObject({
      available_only: true,
      codes: [
        { id: 'A', name: 'Annual' },
        { id: 'Q', name: 'Quarterly' },
      ],
      observation_count: 40,
      time_range: { start: '2000-01-01', end: '2009-12-31' },
    });
  });

  it('rejects a key with an extra non-empty segment as invalid_key without calling codelist or availability', async () => {
    const http = serve({ availability: json(ALL_SERIES) });

    const error = await toolWireError(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: 'Q.B1GQ.2025-Q1',
    });

    expect(http.requests.map((r) => r.url)).toEqual([REFERENCE_URL]);
    expect(http.requestsTo('/codelist/')).toHaveLength(0);
    expect(http.requestsTo('/availableconstraint/')).toHaveLength(0);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_key',
        recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'invalid_key') },
      },
    });
    expect(error.message).toContain('3 segments');
    expect(error.message).toContain('2 dimensions');
    expect(error.message).toContain('time is not a key segment');
    expect(error.message).toContain('pass time filters via start_period / end_period');
  });

  it('lists a dimension with no codelist from availability, each code under its id', async () => {
    const http = serve({ availability: json(ALL_SERIES) });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'MEASURE',
      available_only: true,
    });

    expect(http.requests.map((r) => r.url)).toEqual([REFERENCE_URL, availabilityUrl()]);
    expect(result.structuredContent).toMatchObject({
      available_only: true,
      code_count: 2,
      codes: [
        { id: 'B1GQ', name: 'B1GQ' },
        { id: 'P3', name: 'P3' },
      ],
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('points a dimension with no codelist at available_only when it was not asked for', async () => {
    serve({});

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'MEASURE',
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      available_only: false,
      notice:
        'This dimension has no fixed codelist — it accepts dynamic or free-form values. Pass available_only: true to list the values that have data in this dataflow.',
    });
  });

  it('names the pinned segment with no data when the key matches no series', async () => {
    // FREQ's list is computed against MEASURE=B1GQ; MEASURE has nothing given FREQ=W.
    serve({ availability: json(availabilityOf({ FREQ: ['A', 'Q'] }, 0)) });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: 'W.B1GQ',
    });

    expect(result.structuredContent).toMatchObject({
      available_only: true,
      codes: [
        { id: 'A', name: 'Annual' },
        { id: 'Q', name: 'Quarterly' },
      ],
      observation_count: 0,
      notice: 'The key matches no series: FREQ "W" has no data given the other segments.',
    });
    expect(result.structuredContent).not.toHaveProperty('time_range');
    expect(textOf(result)).toContain(
      'The key matches no series: FREQ "W" has no data given the other segments.',
    );
  });

  it('says the pinned segments match nothing together when no single segment can be named', async () => {
    serve({ availability: json(availabilityOf({}, 0)) });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: 'A.P3',
    });

    expect(result.structuredContent).toMatchObject({
      available_only: true,
      code_count: 0,
      notice: 'The key matches no series: its pinned segments match no series together.',
    });
  });

  it('says a key-less read found no observations at all', async () => {
    serve({ availability: json(availabilityOf({}, 0)) });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      available_only: true,
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      notice: 'OECD records no observations for this dataflow.',
    });
  });

  it('names a pinned code that matches only by case, on both surfaces', async () => {
    // OECD reads `q` as `Q`, so the read finds series; the data endpoint would not.
    serve({
      availability: json(
        availabilityOf({ FREQ: ['A', 'Q'], MEASURE: ['B1GQ'] }, 40, {
          start: '2000-01-01',
          end: '2009-12-31',
        }),
      ),
    });
    const notice = 'In the key, FREQ "q" matches "Q" only by case, and codes are case-sensitive.';

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: 'q.B1GQ',
    });

    expect(result.structuredContent).toMatchObject({ available_only: true, notice });
    expect(renderedOf(result)).toContain(notice);
  });

  it.each([
    [500, 'OECD answered HTTP 500'],
    [429, 'OECD answered HTTP 429'],
  ])('lists the whole codelist on an availability %i, saying why', async (status, clause) => {
    const http = serve({ availability: { body: 'Refused', kind: 'answer', status } });
    const notice = `Availability could not be read (${clause}), so this lists the whole codelist, which can hold codes this dataflow has no data for.`;

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      available_only: true,
    });

    // The datastructure, the codelist, and the one availability read: nothing more.
    expect(http.requests.map((r) => r.url)).toEqual(
      expect.arrayContaining([REFERENCE_URL, CODELIST_URL, availabilityUrl()]),
    );
    expect(http.requests).toHaveLength(3);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      codes: [
        { id: 'A', name: 'Annual' },
        { id: 'Q', name: 'Quarterly' },
        { id: 'M', name: 'Monthly' },
      ],
      code_count: 3,
      available_only: false,
      notice,
      source: 'OECD',
    });
    expect(textOf(result)).toContain('from the whole codelist (available_only: false)');
    expect(renderedOf(result)).toContain(notice);
  });

  it('says there is nothing to list instead when availability fails for a dimension with no codelist', async () => {
    serve({ availability: PROXY_PAGE });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'MEASURE',
      available_only: true,
    });

    expect(result.structuredContent).toMatchObject({
      available_only: false,
      code_count: 0,
      notice:
        'Availability could not be read (OECD answered with a body this server could not read), and this dimension has no codelist to list instead.',
    });
  });

  it('carries a clamp, an availability failure, and a page into one notice', async () => {
    fake = installScriptedFetch((url) => {
      if (url.includes('/availableconstraint/')) {
        return { body: 'Internal server error', kind: 'answer', status: 500 };
      }
      return url.includes('/codelist/') ? json(LARGE_CODELIST_RESPONSE) : json(DSD_RESPONSE);
    });
    const notice = `${CLAMP_20000} Availability could not be read (OECD answered HTTP 500), so this lists the whole codelist, which can hold codes this dataflow has no data for. Showing codes 1001–1164 of 1164. This is the last page.`;

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      available_only: true,
      limit: 20_000,
      offset: 1000,
    });

    expect(result.structuredContent).toMatchObject({
      available_only: false,
      code_count: 164,
      totalCount: 1164,
      notice,
    });
    expect(textOf(result)).toContain(notice);
    expect(textOf(result)).not.toContain('\\`limit\\`');
    expect(renderedOf(result)).toContain(notice.replace('`limit`', 'limit'));
  });

  it('names the call’s budget running out during the availability read upstream_timeout, at 50 s', async () => {
    vi.useFakeTimers({ now: 0 });
    // The default OECD_TIMEOUT_MS, so the availability read is cut by the budget, not by its own timeout.
    getServerConfig().timeoutMs = 30_000;
    initStructureService();
    const http = serve({ availability: STALL, datastructure: json(DSD_RESPONSE, 25_000) });

    const call = observe(
      toolWireError(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'FREQ',
        available_only: true,
      }),
    );
    const { outcome, pendingBefore } = await runUntil(call, 50_000);

    expect(pendingBefore).toBe(true);
    expect(call.settledAtMs).toBe(50_000);
    expect(http.requestsTo('/availableconstraint/')).toEqual([
      { atMs: 25_000, url: availabilityUrl() },
    ]);
    expect(outcome).toMatchObject({
      status: 'fulfilled',
      value: {
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'upstream_timeout',
          recovery: { hint: declaredRecovery(oecdGetDimensionValues, 'upstream_timeout') },
        },
      },
    });
  });

  it('ends the call as RequestCancelled when the caller aborts a period availability read', async () => {
    vi.useFakeTimers({ now: 0 });
    const caller = new AbortController();
    // The datastructure and the codelist are cached, so the availability read is the only one in flight.
    const cacheable = { headers: { 'cache-control': 'public,max-age=86400' } };
    const warm = serve({
      codelist: { ...json(CODELIST_RESPONSE), ...cacheable },
      datastructure: { ...json(DSD_RESPONSE), ...cacheable },
    });
    await oecdGetDimensionValues.handler(
      oecdGetDimensionValues.input.parse({ flow_ref: FLOW_REF, dimension_id: 'FREQ' }),
      createMockContext({ errors: oecdGetDimensionValues.errors }),
    );
    const warmed = warm.requests.length;
    fake = undefined;
    warm.restore();
    fake = installScriptedFetch((url) => {
      if (!url.includes('/availableconstraint/')) throw new Error(`Unexpected request: ${url}`);
      queueMicrotask(() => caller.abort());
      return STALL;
    });

    const call = observe(
      Promise.resolve(
        oecdGetDimensionValues.handler(
          oecdGetDimensionValues.input.parse({
            flow_ref: FLOW_REF,
            dimension_id: 'FREQ',
            start_period: '2024-S1',
          }),
          createMockContext({ errors: oecdGetDimensionValues.errors, signal: caller.signal }),
        ),
      ),
    );
    // Far past OECD_TIMEOUT_MS: a read that absorbed the abort would settle with the codelist.
    await vi.advanceTimersByTimeAsync(60_000);

    expect(warmed).toBe(2);
    expect(fake.requests.map((r) => r.url)).toEqual([`${availabilityUrl()}&startPeriod=2024-S1`]);
    expect(call.settledAtMs).toBe(0);
    expect(await rejectionOf(call)).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('reports a dataflow OECD does not publish as dataflow_not_found, reading neither codelist nor availability', async () => {
    const reference = `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_MM?references=datastructure`;
    const http = createFetchMock();
    http.route({ match: reference, respond: () => noResultsFound() });
    http.install();

    try {
      const error = await toolWireError(oecdGetDimensionValues, {
        flow_ref: 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_MM',
        dimension_id: 'AGE',
        available_only: true,
      });

      expect(http.calls.map((c) => c.request.url)).toEqual([reference]);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'dataflow_not_found' },
      });
    } finally {
      http.restore();
    }
  });

  it('serves a repeat call from the structure cache, availability included, with no request', async () => {
    const http = createFetchMock();
    http.route(
      { match: REFERENCE_URL, respond: () => cacheableJson(DSD_RESPONSE) },
      { match: CODELIST_URL, respond: () => cacheableJson(CODELIST_RESPONSE) },
      { match: availabilityUrl(), respond: () => cacheableJson(ALL_SERIES) },
    );
    http.install();
    const input = { flow_ref: FLOW_REF, dimension_id: 'FREQ', available_only: true };

    try {
      const first = await runToolContract(oecdGetDimensionValues, input);
      const calls = http.calls.length;
      const second = await runToolContract(oecdGetDimensionValues, input);

      expect(calls).toBe(3);
      expect(http.calls).toHaveLength(3);
      expect(second.structuredContent).toEqual(first.structuredContent);
    } finally {
      http.restore();
    }
  });

  it.each([undefined, '1.1'])(
    'reads delegated availability for edition %s on its owning root',
    async (version) => {
      const delegatedRoot = `${FAKE_BASE}/sti-public/rest`;
      const tivaRef = 'OECD.STI.PIE,DSD_TIVA_MAINLV@DF_MAINLV';
      const suffix = version === undefined ? '' : `/${version}`;
      const dataflowPath = `/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV${suffix}?references=datastructure`;
      const tivaAvailability = `${delegatedRoot}/availableconstraint/OECD.STI.PIE,DSD_TIVA_MAINLV%40DF_MAINLV${version === undefined ? '' : `,${version}`}/all/all/all?mode=available`;
      const http = createFetchMock();
      http.route(
        {
          match: `${FAKE_BASE}${dataflowPath}`,
          respond: () =>
            Response.json({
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
        {
          match: `${delegatedRoot}${dataflowPath}`,
          respond: () => Response.json(DSD_RESPONSE),
        },
        {
          match: `${delegatedRoot}/codelist/OECD/CL_FREQ/1.0`,
          respond: () => Response.json(CODELIST_RESPONSE),
        },
        { match: tivaAvailability, respond: () => Response.json(ALL_SERIES) },
      );
      http.install();

      try {
        const result = await runToolContract(oecdGetDimensionValues, {
          flow_ref: tivaRef,
          dimension_id: 'FREQ',
          available_only: true,
          ...(version === undefined ? {} : { version }),
        });

        const urls = http.calls.map((c) => c.request.url);
        expect(urls.filter((url) => url.includes('/availableconstraint/'))).toEqual([
          tivaAvailability,
        ]);
        expect(result.structuredContent).toMatchObject({ available_only: true, code_count: 3 });
        if (version !== undefined) {
          expect(result.structuredContent).toMatchObject({ version });
          expect(result.content[0]).toMatchObject({
            text: expect.stringContaining('Edition: 1.1'),
          });
        }
      } finally {
        http.restore();
      }
    },
  );

  /**
   * The configured root's datastructure route 404s for a dataflow only its
   * delegated root defines, and a 404 is never stored; the repeat call still
   * sends nothing, availability included.
   */
  it('serves a repeat call for a dataflow its delegated root defines with no request', async () => {
    const delegatedRoot = `${FAKE_BASE}/sti-public/rest`;
    const flowPath = '/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV?references=datastructure';
    const http = createFetchMock();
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
      { match: `${delegatedRoot}${flowPath}`, respond: () => cacheableJson(DSD_RESPONSE) },
      {
        match: `${delegatedRoot}/codelist/OECD/CL_FREQ/1.0`,
        respond: () => cacheableJson(CODELIST_RESPONSE),
      },
      {
        match: `${delegatedRoot}/availableconstraint/OECD.STI.PIE,DSD_TIVA_MAINLV%40DF_MAINLV/all/all/all?mode=available`,
        respond: () => cacheableJson(ALL_SERIES),
      },
    );
    http.install();
    const input = {
      flow_ref: 'OECD.STI.PIE,DSD_TIVA_MAINLV@DF_MAINLV',
      dimension_id: 'FREQ',
      available_only: true,
    };

    try {
      const first = await runToolContract(oecdGetDimensionValues, input);
      const cold = http.calls.length;
      const second = await runToolContract(oecdGetDimensionValues, input);

      expect({ cold, warm: http.calls.length - cold }).toEqual({ cold: 5, warm: 0 });
      expect(second.structuredContent).toEqual(first.structuredContent);
      expect(first.structuredContent).toMatchObject({ available_only: true, code_count: 3 });
    } finally {
      http.restore();
    }
  });

  /**
   * A delegated dataflow whose datastructure the configured root holds as well,
   * as ten of them do: the datastructure resolves on the configured root, which
   * answers the availability read with a 500. The dataflow's reference already
   * names the root that serves its data, and the read goes there.
   */
  it('reads a delegated dataflow’s availability on its data root when the configured root holds its datastructure, and serves a repeat from the cache', async () => {
    const delegatedRoot = `${FAKE_BASE}/sti-public/rest`;
    const dataflow = `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_ITIC@DF_ITIC`;
    const reference = `${dataflow}?references=datastructure`;
    const datastructure = `${FAKE_BASE}/datastructure/OECD.SDD.TPS/DSD_ITIC`;
    const availabilityPath =
      '/availableconstraint/OECD.SDD.TPS,DSD_ITIC%40DF_ITIC/all/all/all?mode=available';
    const availability = `${delegatedRoot}${availabilityPath}`;
    /** The configured root's catalog entry for DF_ITIC: a pointer to the root that serves its data. */
    const pointer = () =>
      cacheableJson({
        data: {
          dataStructures: [],
          dataflows: [
            {
              agencyID: 'OECD.SDD.TPS',
              id: 'DSD_ITIC@DF_ITIC',
              isExternalReference: true,
              links: [
                {
                  rel: 'external',
                  href: `${delegatedRoot}/dataflow/OECD.SDD.TPS/DSD_ITIC@DF_ITIC/1.0`,
                },
              ],
            },
          ],
        },
      });
    const http = createFetchMock();
    http.route(
      { match: reference, respond: pointer },
      { match: datastructure, respond: () => cacheableJson(DSD_RESPONSE) },
      { match: CODELIST_URL, respond: () => cacheableJson(CODELIST_RESPONSE) },
      { match: availability, respond: () => cacheableJson(ALL_SERIES) },
      // What OECD answers on the configured root, which the read must not spend a request on.
      {
        match: `${FAKE_BASE}${availabilityPath}`,
        respond: () => new Response('Internal server error', { status: 500 }),
      },
      { match: dataflow, respond: pointer },
    );
    http.install();
    const input = {
      flow_ref: 'OECD.SDD.TPS,DSD_ITIC@DF_ITIC',
      dimension_id: 'FREQ',
      available_only: true,
    };

    try {
      const first = await runToolContract(oecdGetDimensionValues, input);
      const cold = http.calls.map((c) => c.request.url);
      const second = await runToolContract(oecdGetDimensionValues, input);
      const warm = http.calls.slice(cold.length);

      expect({ cold: cold.length, warm: warm.length }).toEqual({ cold: 4, warm: 0 });
      expect(cold).toEqual(
        expect.arrayContaining([reference, datastructure, CODELIST_URL, availability]),
      );
      expect(first.structuredContent).toMatchObject({
        available_only: true,
        codes: [
          { id: 'A', name: 'Annual' },
          { id: 'Q', name: 'Quarterly' },
          { id: 'W', name: 'W' },
        ],
        observation_count: 1234,
      });
      expect(first.structuredContent).not.toHaveProperty('notice');
      expect(second.structuredContent).toEqual(first.structuredContent);
    } finally {
      http.restore();
    }
  });

  it('points the time dimension at available_only rather than calling it missing', async () => {
    serve({});

    const error = await toolWireError(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'TIME_PERIOD',
    });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dimension_not_found' },
    });
    expect(error.message).toContain(
      `TIME_PERIOD is the time dimension of ${FLOW_REF} and has no codelist; pass available_only: true with any other dimension for its time_range`,
    );
  });

  describe('limit', () => {
    /** The `limit` property as `tools/list` advertises it. */
    const advertisedLimit = (): Record<string, unknown> =>
      z.toJSONSchema(oecdGetDimensionValues.input, { io: 'input' }).properties?.limit as Record<
        string,
        unknown
      >;

    it('advertises the default and the cap once, and no maximum', () => {
      const limit = advertisedLimit();

      expect(limit).toMatchObject({ type: 'integer', minimum: 1, default: 50 });
      expect(limit).not.toHaveProperty('maximum');
      expect(limit.description).toBe(
        'Maximum codes to return. Default 50; a larger value returns at most 10,000 and says so.',
      );
    });

    it('under OECD_CLAMP_LIMITS=false, advertises 10,000 as the maximum and rejects 10,001 before any request', async () => {
      getServerConfig().clampLimits = false;
      const http = serve({});

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'FREQ',
        limit: 10_001,
      });
      const accepted = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'FREQ',
        limit: 10_000,
      });

      const error = (result.structuredContent as { error: { code: number; message: string } })
        .error;
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.message).toMatch(/too big/i);
      expect(accepted.isError).toBeFalsy();
      expect(http.requests).toHaveLength(2);
      expect(advertisedLimit()).toMatchObject({
        maximum: 10_000,
        description: 'Maximum codes to return. Default 50, at most 10,000.',
      });
    });
  });
});

// ── Hierarchical codelists: codes[].parent and parent filter ──────────────────

/** Regional codelist spanning country → TL2 → TL3, plus non-French regions whose names contain "Fr". */
const REGIONAL_CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          { id: 'FRA', name: 'France' },
          { id: 'FR1', name: 'Île-de-France', parent: 'FRA' },
          { id: 'FRB', name: 'Centre — Val de Loire', parent: 'FRA' },
          { id: 'FRC', name: 'Bourgogne-Franche-Comté', parent: 'FRA' },
          { id: 'FR101', name: 'Paris', parent: 'FR1' },
          { id: 'FR102', name: 'Seine-et-Marne', parent: 'FR1' },
          { id: 'ITA', name: 'Italy' },
          { id: 'ITH', name: 'Friuli-Venezia Giulia', parent: 'ITA' },
          { id: 'NLD', name: 'Netherlands' },
          { id: 'NL1', name: 'Friesland', parent: 'NLD' },
        ],
      },
    ],
  },
};

/** Four-level tax-revenue hierarchy: _T → T_1000 → T_1100 → T_1110. */
const REVENUE_CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          { id: '_T', name: 'Total tax revenue' },
          { id: 'T_1000', name: 'Taxes on income, profits and capital gains', parent: '_T' },
          {
            id: 'T_1100',
            name: 'Taxes on income, profits and capital gains of individuals',
            parent: 'T_1000',
          },
          { id: 'T_1110', name: 'On income and profits of individuals', parent: 'T_1100' },
          { id: 'T_2000', name: 'Social security contributions', parent: '_T' },
        ],
      },
    ],
  },
};

describe('oecdGetDimensionValues hierarchy (parent)', () => {
  let fake: ScriptedFetch | undefined;

  function serveHierarchy(
    codelist: unknown = REGIONAL_CODELIST_RESPONSE,
    availability?: ScriptedAnswer,
  ): ScriptedFetch {
    fake = installScriptedFetch((url) => {
      if (url.includes('/availableconstraint/')) {
        if (!availability) throw new Error(`Unexpected availability request: ${url}`);
        return availability;
      }
      if (url.includes('/codelist/')) return json(codelist);
      return json(DSD_RESPONSE);
    });
    return fake;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it('preserves codes[].parent for child codes, omits it for top-level codes, and renders a Parent column on mixed pages', async () => {
    serveHierarchy();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      limit: 3,
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 3,
      codes: [
        { id: 'FRA', name: 'France' },
        { id: 'FR1', name: 'Île-de-France', parent: 'FRA' },
        { id: 'FRB', name: 'Centre — Val de Loire', parent: 'FRA' },
      ],
    });
    const codes = (result.structuredContent as { codes: Array<Record<string, unknown>> }).codes;
    expect(codes[0]).not.toHaveProperty('parent');

    const text = textOf(result);
    expect(text).toContain('| Code | Name | Parent |');
    expect(text).toContain('| FRA | France | — |');
    expect(text).toContain('| FR1 | Île-de-France | FRA |');
    expect(text).toContain('| FRB | Centre — Val de Loire | FRA |');
  });

  it('keeps the two-column table on flat pages where no returned code has a parent', async () => {
    serveHierarchy(CODELIST_RESPONSE);

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
    });

    const text = textOf(result);
    expect(text).toContain('| Code | Name |');
    expect(text).not.toContain('| Parent |');
  });

  it('filters by exact parent across TL2 and TL3 levels and excludes non-French regions containing FR', async () => {
    serveHierarchy();

    const tl2 = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      parent: 'FRA',
    });

    expect(tl2.structuredContent).toMatchObject({
      code_count: 3,
      codes: [
        { id: 'FR1', name: 'Île-de-France', parent: 'FRA' },
        { id: 'FRB', name: 'Centre — Val de Loire', parent: 'FRA' },
        { id: 'FRC', name: 'Bourgogne-Franche-Comté', parent: 'FRA' },
      ],
    });
    expect(tl2.structuredContent).not.toHaveProperty('notice');
    const tl2Text = textOf(tl2);
    expect(tl2Text).toContain('| Code | Name | Parent |');
    expect(tl2Text).toContain('| FR1 | Île-de-France | FRA |');
    expect(tl2Text).not.toContain('Friuli-Venezia Giulia');
    expect(tl2Text).not.toContain('Friesland');
    expect(tl2Text).not.toContain('Paris');

    const tl3 = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      parent: 'FR1',
    });

    expect(tl3.structuredContent).toMatchObject({
      code_count: 2,
      codes: [
        { id: 'FR101', name: 'Paris', parent: 'FR1' },
        { id: 'FR102', name: 'Seine-et-Marne', parent: 'FR1' },
      ],
    });
  });

  it('walks a four-level hierarchy (_T → T_1000 → T_1100 → T_1110) via parent', async () => {
    serveHierarchy(REVENUE_CODELIST_RESPONSE);

    const level1 = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      parent: '_T',
    });
    const level2 = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      parent: 'T_1000',
    });
    const level3 = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      parent: 'T_1100',
    });

    expect(level1.structuredContent).toMatchObject({
      code_count: 2,
      codes: [
        { id: 'T_1000', name: 'Taxes on income, profits and capital gains', parent: '_T' },
        { id: 'T_2000', name: 'Social security contributions', parent: '_T' },
      ],
    });
    expect(level2.structuredContent).toMatchObject({
      code_count: 1,
      codes: [
        {
          id: 'T_1100',
          name: 'Taxes on income, profits and capital gains of individuals',
          parent: 'T_1000',
        },
      ],
    });
    expect(level3.structuredContent).toMatchObject({
      code_count: 1,
      codes: [{ id: 'T_1110', name: 'On income and profits of individuals', parent: 'T_1100' }],
    });
  });

  it('applies available_only, then parent, then query, then offset and limit', async () => {
    serveHierarchy(
      REGIONAL_CODELIST_RESPONSE,
      json(
        availabilityOf({ FREQ: ['FRA', 'FR1', 'FRB', 'ITH'], MEASURE: ['B1GQ'] }, 99, {
          start: '2010-01-01',
          end: '2023-12-31',
        }),
      ),
    );

    // FRC is omitted by availability; ITH is omitted by parent; FRB is omitted by query.
    const narrowed = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      available_only: true,
      parent: 'FRA',
      query: 'île',
    });

    expect(narrowed.structuredContent).toMatchObject({
      available_only: true,
      code_count: 1,
      codes: [{ id: 'FR1', name: 'Île-de-France', parent: 'FRA' }],
      effectiveQuery: 'île',
    });

    // Pagination reflects the 2 available children under FRA, not all 3 in the codelist.
    const page1 = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      available_only: true,
      parent: 'FRA',
      limit: 1,
      offset: 0,
    });
    expect(page1.structuredContent).toMatchObject({
      code_count: 1,
      codes: [{ id: 'FR1', name: 'Île-de-France', parent: 'FRA' }],
      totalCount: 2,
      notice:
        'Showing codes 1–1 of 2. Advance offset to 1 for the next page, or pass query to narrow by code or label.',
    });

    const pastEnd = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      available_only: true,
      parent: 'FRA',
      offset: 5,
    });
    expect(pastEnd.structuredContent).toMatchObject({
      code_count: 0,
      codes: [],
      totalCount: 2,
      notice: 'Offset 5 is past the 2 matching codes — lower offset to page back into the list.',
    });
  });

  it.each(['', '   '])('treats blank or whitespace parent %j as unset', async (blankParent) => {
    serveHierarchy();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      parent: blankParent,
    });

    expect(result.structuredContent).toMatchObject({ code_count: 10 });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('names the exact-case parent code in notice when parent differs only by letter case', async () => {
    serveHierarchy();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      parent: 'fra',
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      codes: [],
      notice: expect.stringContaining('FRA'),
    });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain('"fra"');
    expect(notice).toContain('"FRA"');
    expect(renderedOf(result)).toContain(notice);
  });

  it('emits an actionable miss notice when parent matches no codes and escapes Markdown in content[]', async () => {
    serveHierarchy();
    const rawParent = '*NOPE* [x](y)';

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      parent: rawParent,
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      codes: [],
      notice: expect.stringContaining(`"${rawParent}"`),
    });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain('Omit parent');
    expect(notice).not.toContain('no fixed codelist');
    expect(renderedOf(result)).toContain(notice);
  });

  it('reports the post-parent count when parent matches codes but query matches none', async () => {
    serveHierarchy();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      parent: 'FRA',
      query: 'zzz-nothing',
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      codes: [],
      effectiveQuery: 'zzz-nothing',
      notice: expect.stringContaining('3'),
    });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain('FRA');
    expect(notice).toContain('zzz-nothing');
    expect(notice).not.toContain('10');
  });

  it('does not add a parent miss notice when available_only already returned zero codes', async () => {
    serveHierarchy(REGIONAL_CODELIST_RESPONSE, json(availabilityOf({}, 0)));

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      available_only: true,
      parent: 'FRA',
    });

    expect(result.structuredContent).toMatchObject({
      available_only: true,
      code_count: 0,
      codes: [],
      notice: 'OECD records no observations for this dataflow.',
    });
  });
});

// ── Upstream invalid_period (#79), folded matching (#80), country aliases (#76),
//    trimming & case-insensitive dimension_id (#83), and invalid_flow_ref (#87) ──

/** DSD with REF_AREA pointing at CL_AREA (matching live DF_IALFS_UNE_M structure). */
const AREA_DSD_RESPONSE = {
  data: {
    dataStructures: [
      {
        annotations: [],
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'REF_AREA',
                position: 0,
                name: 'Reference area',
                localRepresentation: {
                  enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_AREA(1.1)',
                },
              },
              {
                id: 'FREQ',
                position: 1,
                name: 'Frequency',
                localRepresentation: {
                  enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_FREQ(1.0)',
                },
              },
            ],
            timeDimensions: [
              {
                id: 'TIME_PERIOD',
                name: 'Time Period',
              },
            ],
          },
        },
      },
    ],
  },
};

/** Real OECD CL_AREA/1.1 entries (plus 2 FRA children) from live validation captures. */
const AREA_CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          { id: 'AUS', name: 'Australia' },
          { id: 'AUT', name: 'Austria' },
          { id: 'CZE', name: 'Czechia' },
          { id: 'FRA', name: 'France' },
          { id: 'FR1', name: 'Île-de-France', parent: 'FRA' },
          { id: 'FRB', name: 'Centre — Val de Loire', parent: 'FRA' },
          { id: 'KOR', name: 'Korea' },
          { id: 'NLD', name: 'Netherlands' },
          { id: 'TUR', name: 'Türkiye' },
          { id: 'GBR', name: 'United Kingdom' },
          { id: 'USA', name: 'United States' },
          { id: 'OECDXUSAJPNEA17', name: 'OECD countries except USA, JPN and euro area' },
          { id: 'OECDA', name: 'OECD America' },
          { id: 'AXOECD', name: 'Non-OECD America' },
          { id: 'ASM', name: 'American Samoa' },
          { id: 'CHN', name: 'China (People’s Republic of)' },
          { id: 'CIV', name: 'Côte d’Ivoire' },
          { id: 'PRK', name: 'Democratic People’s Republic of Korea' },
          { id: 'RUS', name: 'Russia' },
          { id: 'UKR', name: 'Ukraine' },
        ],
      },
    ],
  },
};

/** Combined CL_AREA/1.1 + CL_REGIONAL/2.9 entries for Unicode folding tests (#80). */
const FOLD_CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          ...AREA_CODELIST_RESPONSE.data.codelists[0]!.codes,
          { id: 'PL71', name: 'Łódź', parent: 'POL' },
          { id: 'PL711', name: 'Miasto Łódź', parent: 'PL71' },
          { id: 'PL712', name: 'Łódzki', parent: 'PL71' },
          { id: 'TR213', name: 'Kırklareli', parent: 'TR21' },
          { id: 'AT331', name: 'Außerfern', parent: 'AT33' },
          { id: 'NO06', name: 'Trøndelag', parent: 'NOR' },
          { id: 'TR310', name: 'İzmir', parent: 'TR31' },
          { id: 'RS_D', name: 'Đakovo' },
          { id: 'S8_X', name: 'Southeastern Asia\u00A0unspecified' },
          { id: 'NON_HYPH', name: 'Non\u2011OECD 2030\u20132060' },
        ],
      },
    ],
  },
};

describe('oecdGetDimensionValues upstream invalid_period (#79)', () => {
  let fake: ScriptedFetch | undefined;

  function serveSimple(): ScriptedFetch {
    fake = installScriptedFetch((url) =>
      url.includes('/codelist/') ? json(CODELIST_RESPONSE) : json(DSD_RESPONSE),
    );
    return fake;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it('fails with invalid_period carrying OECD text when readAvailability returns invalid_period', async () => {
    serveSimple();
    const detail = 'Semantic Error - Invalid Date Format `2024Q1`';
    vi.spyOn(availabilityModule, 'readAvailability').mockResolvedValueOnce({
      kind: 'invalid_period',
      detail,
    });

    const { error, text } = await toolWireFailure(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      start_period: '2024Q1',
    });

    const hint = declaredRecovery(oecdGetDimensionValues, 'invalid_period');
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `OECD rejected the time range for ${FLOW_REF}: ${detail}`,
      data: {
        reason: 'invalid_period',
        recovery: { hint },
      },
    });
    expect(text).toContain('Semantic Error - Invalid Date Format');
    expect(text).toContain('2024Q1');
    expect(text).toContain(hint);
  });

  it('still degrades to the codelist on a non-date availability failure (403)', async () => {
    serveSimple();
    vi.spyOn(availabilityModule, 'readAvailability').mockResolvedValueOnce({
      kind: 'failed',
      failure: 'OECD answered HTTP 403',
    });

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      start_period: '2024',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      available_only: false,
      code_count: 3,
      notice: expect.stringContaining('Availability could not be read (OECD answered HTTP 403)'),
    });
  });

  it('documents unparseable upstream periods in the invalid_period error contract', () => {
    const entry = oecdGetDimensionValues.errors?.find((e) => e.reason === 'invalid_period');
    expect(entry?.when).toContain('OECD could not parse');
    expect(entry?.recovery).toMatch(/2024-Q1/);
    expect(entry?.recovery).toMatch(/OECD/i);
  });
});

describe('oecdGetDimensionValues folded query matching (#80)', () => {
  let fake: ScriptedFetch | undefined;

  function serveArea(): ScriptedFetch {
    fake = installScriptedFetch((url) => {
      if (url.includes('/codelist/OECD/CL_AREA/')) return json(FOLD_CODELIST_RESPONSE);
      if (url.includes('/codelist/')) return json(CODELIST_RESPONSE);
      return json(AREA_DSD_RESPONSE);
    });
    return fake;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it.each([
    ['turkiye', ['TUR'], ['Türkiye']],
    ["Cote d'Ivoire", ['CIV'], ['Côte d’Ivoire']],
    [
      "people's republic",
      ['CHN', 'PRK'],
      ['China (People’s Republic of)', 'Democratic People’s Republic of Korea'],
    ],
    ['lodz', ['PL71', 'PL711', 'PL712'], ['Łódź', 'Miasto Łódź', 'Łódzki']],
    ['kirklareli', ['TR213'], ['Kırklareli']],
    ['ausserfern', ['AT331'], ['Außerfern']],
    ['trondelag', ['NO06'], ['Trøndelag']],
    ['izmir', ['TR310'], ['İzmir']],
    ['dakovo', ['RS_D'], ['Đakovo']],
    ['centre - val', ['FRB'], ['Centre — Val de Loire']],
    ['non-oecd 2030−2060', ['NON_HYPH'], ['Non\u2011OECD 2030\u20132060']],
    ['asia unspecified', ['S8_X'], ['Southeastern Asia\u00A0unspecified']],
  ])(
    'matches %j across accents, apostrophes, dashes, and NBSP while preserving OECD spelling',
    async (query, expectedIds, expectedNames) => {
      serveArea();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const sc = result.structuredContent as {
        codes: Array<{ id: string; name: string }>;
        notice?: string;
      };
      expect(sc.codes.map((c) => c.id)).toEqual(expectedIds);
      expect(sc.codes.map((c) => c.name)).toEqual(expectedNames);
      expect(sc.notice).toBeUndefined();
      for (const name of expectedNames) {
        expect(textOf(result)).toContain(name);
      }
    },
  );

  it.each(['\u0301', ' \u0301\u0308 '])(
    'returns 0 codes with a miss notice when non-blank query %j folds to empty',
    async (query) => {
      serveArea();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const trimmed = query.trim();
      expect(result.structuredContent).toMatchObject({
        code_count: 0,
        codes: [],
        effectiveQuery: trimmed,
        notice: `No code in REF_AREA matches "${trimmed}". Try a shorter term, or omit query to page the full 30-code list.`,
      });
      expect(renderedOf(result)).toContain(`No code in REF_AREA matches "${trimmed}".`);
    },
  );

  it.each([undefined, '', '   '])(
    'lists all codes when query is omitted or whitespace-only (%j)',
    async (query) => {
      serveArea();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        ...(query === undefined ? {} : { query }),
      });

      expect(result.structuredContent).toMatchObject({ code_count: 30 });
      expect(result.structuredContent).not.toHaveProperty('effectiveQuery');
      expect(result.structuredContent).not.toHaveProperty('notice');
    },
  );
});

describe('oecdGetDimensionValues country-name aliases (#76)', () => {
  let fake: ScriptedFetch | undefined;

  function serveArea(availability?: ScriptedAnswer): ScriptedFetch {
    fake = installScriptedFetch((url) => {
      if (url.includes('/availableconstraint/')) {
        if (!availability) throw new Error(`Unexpected availability request: ${url}`);
        return availability;
      }
      if (url.includes('/codelist/OECD/CL_AREA/')) return json(AREA_CODELIST_RESPONSE);
      if (url.includes('/codelist/')) return json(CODELIST_RESPONSE);
      return json(AREA_DSD_RESPONSE);
    });
    return fake;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it.each([
    ['South Korea', 'KOR', 'Korea', ['KOR']],
    ['North Korea', 'PRK', 'Democratic People’s Republic of Korea', ['PRK']],
    ['Turkey', 'TUR', 'Türkiye', ['TUR']],
    ['Czech Republic', 'CZE', 'Czechia', ['CZE']],
    ['UK', 'GBR', 'United Kingdom', ['GBR', 'UKR']],
    ['Great Britain', 'GBR', 'United Kingdom', ['GBR']],
    ['us', 'USA', 'United States', ['USA', 'AUS', 'AUT', 'OECDXUSAJPNEA17', 'RUS']],
    ['America', 'USA', 'United States', ['USA', 'OECDA', 'AXOECD', 'ASM']],
    ['Holland', 'NLD', 'Netherlands', ['NLD']],
  ])(
    'resolves alias %j to %s (%s) prepended without duplicates and emits the alias notice on both surfaces',
    async (query, expectedId, expectedName, expectedIds) => {
      serveArea();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const expectedNotice = `"${query}" matched as ${expectedId} (${expectedName}).`;
      const sc = result.structuredContent as {
        codes: Array<{ id: string; name: string }>;
        code_count: number;
        effectiveQuery: string;
        notice: string;
      };
      expect(sc.codes.map((c) => c.id)).toEqual(expectedIds);
      expect(sc.code_count).toBe(expectedIds.length);
      expect(sc.effectiveQuery).toBe(query);
      expect(sc.notice).toBe(expectedNotice);
      expect(textOf(result)).toContain(`| ${expectedId} | ${expectedName} |`);
      expect(renderedOf(result)).toContain(expectedNotice);
    },
  );

  it('matches aliases after trimming and folding (e.g. "  south\\u00A0korea  ")', async () => {
    serveArea();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: '  south\u00A0korea  ',
    });

    expect(result.structuredContent).toMatchObject({
      codes: [{ id: 'KOR', name: 'Korea' }],
      effectiveQuery: 'south\u00A0korea',
      notice: '"south\u00A0korea" matched as KOR (Korea).',
    });
  });

  it('does not emit an alias notice for USA (direct code match) or Turkiye (#80 folding)', async () => {
    serveArea();

    const usa = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'USA',
    });
    expect(
      (usa.structuredContent as { codes: Array<{ id: string }> }).codes.map((c) => c.id),
    ).toEqual(['USA', 'OECDXUSAJPNEA17']);
    expect(usa.structuredContent).not.toHaveProperty('notice');

    const turkiye = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'Turkiye',
    });
    expect(turkiye.structuredContent).toMatchObject({
      codes: [{ id: 'TUR', name: 'Türkiye' }],
    });
    expect(turkiye.structuredContent).not.toHaveProperty('notice');
  });

  it('combines the alias notice with pagination when America is paged with a small limit', async () => {
    serveArea();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'America',
      limit: 2,
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 2,
      totalCount: 4,
      codes: [
        { id: 'USA', name: 'United States' },
        { id: 'OECDA', name: 'OECD America' },
      ],
      notice:
        '"America" matched as USA (United States). Showing codes 1–2 of 4. Advance offset to 2 for the next page.',
    });
    expect(renderedOf(result)).toContain('"America" matched as USA (United States).');
    expect(renderedOf(result)).toContain('Showing codes 1–2 of 4.');
  });

  it('skips the alias with no alias notice when available_only excludes the target code', async () => {
    serveArea(json(availabilityOf({ REF_AREA: ['KOR', 'USA', 'FRA'], FREQ: ['M'] }, 10)));

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      available_only: true,
      query: 'North Korea',
    });

    expect(result.structuredContent).toMatchObject({
      available_only: true,
      code_count: 0,
      codes: [],
      notice:
        'No code in REF_AREA matches "North Korea". Try a shorter term, or omit query to page the full 3-code list.',
    });
    expect((result.structuredContent as { notice: string }).notice).not.toContain('matched as');
  });

  it('skips the alias with no alias notice when parent excludes the target code', async () => {
    serveArea();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      parent: 'FRA',
      query: 'South Korea',
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      codes: [],
      notice:
        'No code in REF_AREA with parent "FRA" matches "South Korea". Try a shorter term, or omit query to page all 2 codes under "FRA".',
    });
    expect((result.structuredContent as { notice: string }).notice).not.toContain('matched as');
  });

  it('skips the alias on a non-area dimension whose codelist lacks the target code', async () => {
    serveArea();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      query: 'UK',
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      codes: [],
      notice:
        'No code in FREQ matches "UK". Try a shorter term, or omit query to page the full 3-code list.',
    });
    expect((result.structuredContent as { notice: string }).notice).not.toContain('matched as');
  });

  it.each(['South Korean', 'Korea South', 'North America'])(
    'does not trigger an alias for partial or embedded query %j',
    async (query) => {
      serveArea();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice ?? '').not.toContain('matched as');
      expect(
        (result.structuredContent as { codes: Array<{ id: string }> }).codes.map((c) => c.id),
      ).not.toContain('KOR');
      expect(
        (result.structuredContent as { codes: Array<{ id: string }> }).codes.map((c) => c.id),
      ).not.toContain('USA');
    },
  );
});

describe('oecdGetDimensionValues trimming, case-insensitive dimension_id (#83), and invalid_flow_ref (#87)', () => {
  let fake: ScriptedFetch | undefined;

  function serveArea(availability?: ScriptedAnswer): ScriptedFetch {
    fake = installScriptedFetch((url) => {
      if (url.includes('/availableconstraint/')) {
        if (!availability) throw new Error(`Unexpected availability request: ${url}`);
        return availability;
      }
      if (url.includes('/codelist/OECD/CL_AREA/')) return json(AREA_CODELIST_RESPONSE);
      if (url.includes('/codelist/')) return json(CODELIST_RESPONSE);
      return json(AREA_DSD_RESPONSE);
    });
    return fake;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it('trims flow_ref ends and around comma, trims and case-folds dimension_id, and trims key and periods', async () => {
    const http = serveArea(
      json(
        availabilityOf({ REF_AREA: ['TUR', 'FRA'], FREQ: ['M'] }, 42, {
          start: '2024-01-01',
          end: '2024-12-31',
        }),
      ),
    );

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: '  OECD.SDD.NAD , DSD_NAAG@DF_NAAG_I  ',
      dimension_id: ' ref_area ',
      key: ' .M ',
      start_period: ' 2024-06 ',
      end_period: ' 2024-12 ',
      query: 'turkiye',
    });

    expect(http.requests.map((r) => r.url)).toEqual(
      expect.arrayContaining([
        REFERENCE_URL,
        `${FAKE_BASE}/codelist/OECD/CL_AREA/1.1`,
        `${availabilityUrl('.M')}&startPeriod=2024-06&endPeriod=2024-12`,
      ]),
    );
    expect(result.structuredContent).toEqual({
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      codes: [{ id: 'TUR', name: 'Türkiye' }],
      code_count: 1,
      available_only: true,
      query_start_period: '2024-06',
      query_end_period: '2024-12',
      time_range: { start: '2024-01-01', end: '2024-12-31' },
      observation_count: 42,
      effectiveQuery: 'turkiye',
      source: 'OECD',
    });
    const text = textOf(result);
    expect(text).toContain(`**Dimension: REF_AREA** (flow: ${FLOW_REF})`);
    expect(text).toContain('Period: 2024-06 to 2024-12');
  });

  it('uses OECD canonical dimension_id spelling in parent-miss and query-miss notices', async () => {
    serveArea();

    const queryMiss = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: ' ref_area ',
      query: 'zzz-nothing',
    });
    expect(queryMiss.structuredContent).toMatchObject({
      dimension_id: 'REF_AREA',
      notice: expect.stringContaining('No code in REF_AREA matches "zzz-nothing".'),
    });

    const parentMiss = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'ref_area',
      parent: 'fra',
    });
    expect(parentMiss.structuredContent).toMatchObject({
      dimension_id: 'REF_AREA',
      notice: expect.stringContaining('No code in REF_AREA has parent "fra" — found parent "FRA"'),
    });
  });

  it('matches the time dimension case-insensitively with trimming and reports OECD canonical spelling', async () => {
    serveArea();

    const error = await toolWireError(oecdGetDimensionValues, {
      flow_ref: ` ${FLOW_REF} `,
      dimension_id: ' time_period ',
    });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dimension_not_found' },
    });
    expect(error.message).toContain(
      `TIME_PERIOD is the time dimension of ${FLOW_REF} and has no codelist; pass available_only: true with any other dimension for its time_range`,
    );
  });

  it('treats whitespace-only key and period bounds as blank (no availability read)', async () => {
    const http = serveArea();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'freq',
      key: '   ',
      start_period: '   ',
      end_period: '  ',
    });

    expect(http.requestsTo('/availableconstraint/')).toHaveLength(0);
    expect(result.structuredContent).toMatchObject({
      dimension_id: 'FREQ',
      available_only: false,
      code_count: 3,
    });
  });

  it.each(['   ', 'OECD.SDD.NAD, DSD_NAAG @ DF_NAAG_I', 'OECD.SDD.NAD, DSD NAAG@DF_NAAG_I'])(
    'still rejects whitespace-only or internally spaced flow_ref %j before any request',
    async (badRef) => {
      const http = serveArea();

      const error = await toolWireError(oecdGetDimensionValues, {
        flow_ref: badRef,
        dimension_id: 'FREQ',
      });

      expect(http.requests).toHaveLength(0);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_flow_ref' },
      });
    },
  );

  it('still rejects whitespace-only dimension_id as dimension_not_found', async () => {
    serveArea();

    const error = await toolWireError(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: '   ',
    });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dimension_not_found' },
    });
  });

  it('still rejects an internally spaced key after trimming as invalid_key', async () => {
    const http = serveArea();

    const error = await toolWireError(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FREQ',
      key: ' Q A ',
    });

    expect(http.requests).toHaveLength(0);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_key' },
    });
  });

  it('carries the pinned invalid_flow_ref recovery hint mentioning ID search (#87)', () => {
    expect(declaredRecovery(oecdGetDimensionValues, 'invalid_flow_ref')).toBe(
      'Obtain valid flow_ref values from oecd_search_datasets — search by the dataflow ID if you only lack the agency — and pass one unchanged, e.g. "OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I".',
    );
  });

  it('#91: renders quoted edge-underscore codes as code spans in key/parent notices, preserves count-limit backticks, and escapes untrusted query text', async () => {
    const dsdUnderscore = {
      data: {
        dataStructures: [
          {
            id: 'DSD_UNDERSCORE',
            dataStructureComponents: {
              dimensionList: {
                dimensions: [
                  {
                    id: 'SEX',
                    position: 0,
                    localRepresentation: {
                      enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_SEX(1.0)',
                    },
                  },
                ],
                timeDimensions: [{ id: 'TIME_PERIOD', position: 1 }],
              },
            },
          },
        ],
      },
    };
    const codelistUnderscore = {
      data: {
        codelists: [
          {
            id: 'CL_SEX',
            agencyID: 'OECD',
            codes: [
              { id: '_T', name: 'Total' },
              { id: '_Z', name: 'Not applicable', parent: '_T' },
            ],
          },
        ],
      },
    };
    const availUnderscore = {
      data: {
        contentConstraints: [
          {
            annotations: [{ id: 'obs_count', title: '10', type: 'sdmx_metrics' }],
            cubeRegions: [{ isIncluded: true, keyValues: [{ id: 'SEX', values: ['_T'] }] }],
          },
        ],
      },
    };
    fake = installScriptedFetch((url) => {
      if (url.includes('/availableconstraint/')) return json(availUnderscore);
      if (url.includes('/codelist/')) return json(codelistUnderscore);
      return json(dsdUnderscore);
    });

    const keyRes = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'SEX',
      key: '_t',
      limit: 20_000,
    });
    expect(keyRes.isError).toBeFalsy();
    const keyNotice = (keyRes.structuredContent as { notice: string }).notice;
    expect(keyNotice).toContain(
      '`limit` 20000 is above the per-call maximum of 10000; served 10000.',
    );
    expect(keyNotice).toContain('SEX "_t" matches "_T" only by case');
    const keyText = textOf(keyRes);
    expect(keyText).toContain(
      '`limit` 20000 is above the per-call maximum of 10000; served 10000.',
    );
    expect(keyText).not.toContain('\\`limit\\`');
    expect(keyText).toContain('"`_t`" matches "`_T`"');
    expect(keyText).not.toContain('\\_t');
    expect(keyText).not.toContain('\\_T');
    expect(keyText).toContain('| `_T` | Total |');

    // Parent notice with "_t"/"_T" and untrusted query with markdown + literal backticks.
    const parentCaseRes = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'SEX',
      parent: '_t',
    });
    expect(parentCaseRes.isError).toBeFalsy();
    const parentNotice = (parentCaseRes.structuredContent as { notice: string }).notice;
    expect(parentNotice).toContain('has parent "_t" — found parent "_T"');
    expect(textOf(parentCaseRes)).toContain('has parent "`_t`" — found parent "`_T`"');
    expect(textOf(parentCaseRes)).not.toContain('\\_t');

    const untrustedRes = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'SEX',
      parent: '_T',
      query: '*rate* [x](y) # `limit`',
    });
    expect(untrustedRes.isError).toBeFalsy();
    const untrustedText = textOf(untrustedRes);
    expect(untrustedText).toContain('with parent "`_T`"');
    expect(untrustedText).toContain('\\*rate\\* \\[x\\](y) # \\`limit\\`');
    expect(renderedOf(untrustedRes)).toContain('matches "*rate* [x](y) # `limit`"');

    // Error literals: edge-underscore identifiers render as code spans without backticking prose.
    const badKey = await toolWireFailure(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'SEX',
      key: '_t.EXTRA',
    });
    expect(badKey.error.data).toMatchObject({ reason: 'invalid_key' });
    expect(badKey.text).toContain('"`_t.EXTRA`"');
    expect(badKey.text).not.toContain('\\_t');

    const plainBadKey = await toolWireFailure(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'SEX',
      key: 'in.no',
    });
    expect(plainBadKey.error.data).toMatchObject({ reason: 'invalid_key' });
    expect(plainBadKey.text).not.toContain('`in`');
    expect(plainBadKey.text).not.toContain('`no`');

    const badDim = await toolWireFailure(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: '_DIM',
    });
    expect(badDim.error.data).toMatchObject({ reason: 'dimension_not_found' });
    expect(badDim.text).toContain('"`_DIM`"');
    expect(badDim.text).not.toContain('\\_DIM');

    const plainBadDim = await toolWireFailure(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'in',
    });
    expect(plainBadDim.error.data).toMatchObject({ reason: 'dimension_not_found' });
    expect(plainBadDim.text).toContain('not found in dataflow');
    expect(plainBadDim.text).not.toContain('`in`');
  });
});

// ── Hyphen/whitespace label folding (#92) and expanded country aliases + Eurozone rewrite (#93) ──

/** Complete real OECD.ELS.HD:CL_FINANCING_SCHEME@1.0 codelist (17 codes). */
const FINANCING_SCHEME_CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          { id: '_T', name: 'Total' },
          { id: 'HF1', name: 'Government/compulsory schemes' },
          { id: 'HF11', name: 'Government schemes' },
          { id: 'HF12HF13', name: 'Compulsory contributory health insurance schemes' },
          { id: 'HF121', name: 'Social health insurance schemes' },
          { id: 'HF122', name: 'Compulsory private insurance schemes' },
          { id: 'HF2HF3', name: 'Voluntary schemes/household out-of-pocket payments' },
          { id: 'HF2', name: 'Voluntary healthcare payment schemes' },
          { id: 'HF21', name: 'Voluntary health insurance schemes' },
          { id: 'HF22', name: 'NPISH financing schemes' },
          { id: 'HF23', name: 'Enterprise financing schemes' },
          { id: 'HF3', name: 'Household out-of-pocket payments' },
          { id: 'HF31', name: 'Out-of-pocket excluding cost-sharing' },
          { id: 'HF32', name: 'Cost-sharing with third-party payers' },
          { id: 'HF4', name: 'Rest of the world financing schemes (non-resident)' },
          { id: '_U', name: 'Unknown' },
          { id: '_Z', name: 'Not applicable' },
        ],
      },
    ],
  },
};

/** Real OECD.ELS.HD:CL_HEALTH_FUNCTION@1.1 subset covering hyphenated care labels. */
const HEALTH_FUNCTION_CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          { id: 'HC1', name: 'Curative care' },
          { id: 'HC2', name: 'Rehabilitative care' },
          { id: 'HC3', name: 'Long-term care (health)' },
          { id: 'HC6', name: 'Preventive care' },
          { id: 'HCR1', name: 'Long-term care (social)' },
          { id: 'LTC_TOT', name: 'Total long-term care expenditure' },
        ],
      },
    ],
  },
};

/** Real OECD:CL_AREA@1.13 subset covering all 21 #93 targets, siblings, euro area, and #92 edge cases. */
const EXPANDED_AREA_CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          { id: 'ARE', name: 'United Arab Emirates' },
          { id: 'AUS', name: 'Australia' },
          { id: 'AUT', name: 'Austria' },
          { id: 'CIV', name: 'Côte d’Ivoire' },
          { id: 'COD', name: 'Democratic Republic of the Congo' },
          { id: 'COG', name: 'Congo' },
          { id: 'CPV', name: 'Cabo Verde' },
          { id: 'CSK_F', name: 'Former Czechoslovakia' },
          { id: 'CZE', name: 'Czechia' },
          { id: 'E4M', name: 'Major four euro area countries' },
          { id: 'EA', name: 'Euro area' },
          { id: 'EA00', name: 'Euro area (evolving composition)' },
          { id: 'EA19', name: 'Euro area (19 countries)' },
          { id: 'EA20', name: 'Euro area (20 countries)' },
          { id: 'EA21', name: 'Euro area (21 countries)' },
          { id: 'FRA', name: 'France' },
          { id: 'FR1', name: 'Île-de-France', parent: 'FRA' },
          { id: 'FRB', name: 'Centre — Val de Loire', parent: 'FRA' },
          { id: 'GBR', name: 'United Kingdom' },
          { id: 'GBRXUKN', name: 'Great Britain' },
          { id: 'GMB', name: 'Gambia' },
          { id: 'HKG', name: 'Hong Kong (China)' },
          { id: 'KNA', name: 'Saint Kitts and Nevis' },
          { id: 'KOR', name: 'Korea' },
          { id: 'LAO', name: 'Lao People’s Democratic Republic' },
          { id: 'LBN', name: 'Lebanon' },
          { id: 'LCA', name: 'Saint Lucia' },
          { id: 'MMR', name: 'Myanmar' },
          { id: 'NLD', name: 'Netherlands' },
          { id: 'OECD', name: 'OECD' },
          { id: 'OECDA', name: 'OECD America' },
          { id: 'AXOECD', name: 'Non-OECD America' },
          { id: 'OECDXEA', name: 'OECD excluding the euro area' },
          { id: 'OECDXUSAJPNEA17', name: 'OECD countries except USA, JPN and euro area' },
          { id: 'PRK', name: 'Democratic People’s Republic of Korea' },
          { id: 'PSE', name: 'Palestinian Authority or West Bank and Gaza Strip' },
          { id: 'RUS', name: 'Russia' },
          { id: 'SVK', name: 'Slovak Republic' },
          { id: 'SWZ', name: 'Eswatini' },
          { id: 'TLS', name: 'Timor-Leste' },
          { id: 'TUR', name: 'Türkiye' },
          { id: 'TWN', name: 'Chinese Taipei' },
          { id: 'UKR', name: 'Ukraine' },
          { id: 'UMI', name: 'United States Minor Outlying Islands' },
          { id: 'USA', name: 'United States' },
          { id: 'VCT', name: 'Saint Vincent and the Grenadines' },
          { id: 'VIR', name: 'United States Virgin Islands' },
          { id: 'VNM', name: 'Viet Nam' },
          {
            id: 'WXANNEX1',
            name: 'Non-Annex I of the United Nations Framework Convention on Climate \nChange Parties',
          },
          { id: 'PA', name: 'Percent per annum' },
          { id: 'A-B', name: 'Synthetic hyphenated code ID' },
        ],
      },
    ],
  },
};

/** DSD exposing REF_AREA, FINANCING_SCHEME, FUNCTION, and FREQ for #92 and #93 tests. */
const LABEL_FOLD_DSD_RESPONSE = {
  data: {
    dataStructures: [
      {
        annotations: [],
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'REF_AREA',
                position: 0,
                name: 'Reference area',
                localRepresentation: {
                  enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_AREA(1.13)',
                },
              },
              {
                id: 'FINANCING_SCHEME',
                position: 1,
                name: 'Financing scheme',
                localRepresentation: {
                  enumeration:
                    'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD.ELS.HD:CL_FINANCING_SCHEME(1.0)',
                },
              },
              {
                id: 'FUNCTION',
                position: 2,
                name: 'Function',
                localRepresentation: {
                  enumeration:
                    'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD.ELS.HD:CL_HEALTH_FUNCTION(1.1)',
                },
              },
              {
                id: 'FREQ',
                position: 3,
                name: 'Frequency',
                localRepresentation: {
                  enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_FREQ(1.0)',
                },
              },
            ],
            timeDimensions: [{ id: 'TIME_PERIOD', name: 'Time Period' }],
          },
        },
      },
    ],
  },
};

describe('oecdGetDimensionValues hyphen/whitespace label folding (#92) characterization', () => {
  let fake: ScriptedFetch | undefined;

  function serveExpanded(): ScriptedFetch {
    fake = installScriptedFetch((url) => {
      if (url.includes('/codelist/OECD/CL_AREA/')) return json(EXPANDED_AREA_CODELIST_RESPONSE);
      if (url.includes('/codelist/OECD.ELS.HD/CL_FINANCING_SCHEME/')) {
        return json(FINANCING_SCHEME_CODELIST_RESPONSE);
      }
      if (url.includes('/codelist/OECD.ELS.HD/CL_HEALTH_FUNCTION/')) {
        return json(HEALTH_FUNCTION_CODELIST_RESPONSE);
      }
      if (url.includes('/codelist/')) return json(CODELIST_RESPONSE);
      return json(LABEL_FOLD_DSD_RESPONSE);
    });
    return fake;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it.each(['-', ' - ', '–', '\u0301-\u0301'])(
    'hyphen-only query %j matches only hyphenated labels and hyphenated code IDs (never spaced-only labels)',
    async (query) => {
      serveExpanded();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const ids = (result.structuredContent as { codes: Array<{ id: string }> }).codes.map(
        (c) => c.id,
      );
      expect(ids).toEqual(['FR1', 'FRB', 'AXOECD', 'TLS', 'WXANNEX1', 'A-B']);
      expect(ids).not.toContain('USA');
      expect(result.structuredContent).not.toHaveProperty('notice');
    },
  );

  it('triple-hyphen query "---" returns 0 codes with a miss notice', async () => {
    serveExpanded();

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: '---',
    });

    expect(result.structuredContent).toMatchObject({
      code_count: 0,
      codes: [],
      effectiveQuery: '---',
      notice: expect.stringContaining('No code in REF_AREA matches "---".'),
    });
  });

  it('keeps code ID matching exact on hyphens (PA matches PA, A-B matches A-B, A B omits A-B)', async () => {
    serveExpanded();

    const pa = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'PA',
    });
    expect(
      (pa.structuredContent as { codes: Array<{ id: string }> }).codes.map((c) => c.id),
    ).toContain('PA');

    const abHyphen = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'A-B',
    });
    expect(
      (abHyphen.structuredContent as { codes: Array<{ id: string }> }).codes.map((c) => c.id),
    ).toEqual(['A-B']);

    const abSpace = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'A B',
    });
    expect(
      (abSpace.structuredContent as { codes: Array<{ id: string }> }).codes.map((c) => c.id),
    ).not.toContain('A-B');
  });

  it('keeps non-alias queries and direct Euro area free of alias or rewrite notices', async () => {
    serveExpanded();

    for (const [query, expectedIds] of [
      ['Slovak', ['CSK_F', 'SVK']],
      ['Viet Nam', ['VNM']],
      ['Hong Kong', ['HKG']],
      ['Korea', ['KOR', 'PRK']],
      ['Congo', ['COD', 'COG']],
      ['Euro area', ['E4M', 'EA', 'EA00', 'EA19', 'EA20', 'EA21', 'OECDXEA', 'OECDXUSAJPNEA17']],
    ] as const) {
      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const sc = result.structuredContent as {
        codes: Array<{ id: string }>;
        notice?: string;
      };
      expect(sc.codes.map((c) => c.id)).toEqual([...expectedIds]);
      expect(sc.notice).toBeUndefined();
    }

    for (const query of ['non-eurozone', 'eurozone countries', 'care long-term']) {
      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const sc = result.structuredContent as { codes: Array<{ id: string }>; notice: string };
      expect(sc.codes).toEqual([]);
      expect(sc.notice).toContain(`No code in REF_AREA matches "${query}".`);
      expect(sc.notice).not.toContain('matched as');
      expect(sc.notice).not.toContain('searched as');
    }
  });

  it('omits LBN for "non-", omits index-0 OECD for "-oecd", and skips aliases for "-uk" and "us-"', async () => {
    serveExpanded();

    const nonDash = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'non-',
    });
    const nonIds = (nonDash.structuredContent as { codes: Array<{ id: string }> }).codes.map(
      (c) => c.id,
    );
    expect(nonIds).toContain('AXOECD');
    expect(nonIds).toContain('WXANNEX1');
    expect(nonIds).not.toContain('LBN');

    const dashOecd = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: '-oecd',
    });
    const dashOecdIds = (dashOecd.structuredContent as { codes: Array<{ id: string }> }).codes.map(
      (c) => c.id,
    );
    expect(dashOecdIds).toContain('AXOECD');
    expect(dashOecdIds).not.toContain('OECD');

    for (const q of ['-uk', 'us-']) {
      const res = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query: q,
      });
      const sc = res.structuredContent as { codes: Array<{ id: string }>; notice: string };
      expect(sc.codes).toEqual([]);
      expect(sc.notice).not.toContain('matched as');
    }
  });
});

describe('oecdGetDimensionValues hyphen/whitespace label folding (#92)', () => {
  let fake: ScriptedFetch | undefined;

  function serveExpanded(): ScriptedFetch {
    fake = installScriptedFetch((url) => {
      if (url.includes('/codelist/OECD/CL_AREA/')) return json(EXPANDED_AREA_CODELIST_RESPONSE);
      if (url.includes('/codelist/OECD.ELS.HD/CL_FINANCING_SCHEME/')) {
        return json(FINANCING_SCHEME_CODELIST_RESPONSE);
      }
      if (url.includes('/codelist/OECD.ELS.HD/CL_HEALTH_FUNCTION/')) {
        return json(HEALTH_FUNCTION_CODELIST_RESPONSE);
      }
      if (url.includes('/codelist/')) return json(CODELIST_RESPONSE);
      return json(LABEL_FOLD_DSD_RESPONSE);
    });
    return fake;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it.each([
    'out of pocket',
    'out-of-pocket',
    'out\u2013of\u2013pocket',
    'out  of   pocket',
    'out---of---pocket',
  ])(
    'matches hyphenated FINANCING_SCHEME labels for %j while preserving OECD spelling on both surfaces',
    async (query) => {
      serveExpanded();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'FINANCING_SCHEME',
        query,
      });

      const sc = result.structuredContent as {
        codes: Array<{ id: string; name: string }>;
        effectiveQuery: string;
        notice?: string;
      };
      expect(sc.codes).toEqual([
        { id: 'HF2HF3', name: 'Voluntary schemes/household out-of-pocket payments' },
        { id: 'HF3', name: 'Household out-of-pocket payments' },
        { id: 'HF31', name: 'Out-of-pocket excluding cost-sharing' },
      ]);
      expect(sc.effectiveQuery).toBe(query);
      expect(sc.notice).toBeUndefined();
      const text = textOf(result);
      expect(text).toContain('Voluntary schemes/household out-of-pocket payments');
      expect(text).toContain('Household out-of-pocket payments');
      expect(text).toContain('Out-of-pocket excluding cost-sharing');
    },
  );

  it.each(['long term care', 'long-term care'])(
    'matches hyphenated FUNCTION labels for %j while preserving OECD spelling',
    async (query) => {
      serveExpanded();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'FUNCTION',
        query,
      });

      const sc = result.structuredContent as {
        codes: Array<{ id: string; name: string }>;
        notice?: string;
      };
      expect(sc.codes).toEqual([
        { id: 'HC3', name: 'Long-term care (health)' },
        { id: 'HCR1', name: 'Long-term care (social)' },
        { id: 'LTC_TOT', name: 'Total long-term care expenditure' },
      ]);
      expect(sc.notice).toBeUndefined();
      expect(textOf(result)).toContain('Long-term care (health)');
    },
  );

  it('supports reverse direction (hyphenated query -> spaced label), Timor Leste without alias notice, and embedded newlines', async () => {
    serveExpanded();

    const usHyphen = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'united-states',
    });
    expect(
      (usHyphen.structuredContent as { codes: Array<{ id: string; name: string }> }).codes,
    ).toEqual([
      { id: 'UMI', name: 'United States Minor Outlying Islands' },
      { id: 'USA', name: 'United States' },
      { id: 'VIR', name: 'United States Virgin Islands' },
    ]);
    expect(usHyphen.structuredContent).not.toHaveProperty('notice');

    const household = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'FINANCING_SCHEME',
      query: 'household-out-of-pocket',
    });
    expect(
      (household.structuredContent as { codes: Array<{ id: string }> }).codes.map((c) => c.id),
    ).toEqual(['HF2HF3', 'HF3']);

    const timor = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'Timor Leste',
    });
    expect(timor.structuredContent).toMatchObject({
      codes: [{ id: 'TLS', name: 'Timor-Leste' }],
    });
    expect(timor.structuredContent).not.toHaveProperty('notice');
    expect(textOf(timor)).toContain('Timor-Leste');

    const climate = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'Climate Change Parties',
    });
    expect(climate.structuredContent).toMatchObject({
      codes: [
        {
          id: 'WXANNEX1',
          name: 'Non-Annex I of the United Nations Framework Convention on Climate \nChange Parties',
        },
      ],
    });
    expect(climate.structuredContent).not.toHaveProperty('notice');
  });

  it.each([
    ['South  Korea', 'KOR', 'Korea'],
    ['South-Korea', 'KOR', 'Korea'],
    ['South\u2013Korea', 'KOR', 'Korea'],
    ['Congo-Brazzaville', 'COG', 'Congo'],
    ['Congo\u2013Brazzaville', 'COG', 'Congo'],
    ['Congo Brazzaville', 'COG', 'Congo'],
    ['Congo  Brazzaville', 'COG', 'Congo'],
  ])(
    'resolves multi-space and hyphenated alias query %j to %s (%s)',
    async (query, expectedId, expectedName) => {
      serveExpanded();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const expectedNotice = `"${query}" matched as ${expectedId} (${expectedName}).`;
      expect(result.structuredContent).toMatchObject({
        codes: [{ id: expectedId, name: expectedName }],
        effectiveQuery: query,
        notice: expectedNotice,
      });
      expect(renderedOf(result)).toContain(expectedNotice);
    },
  );

  describe('label separator folding timing', () => {
    const BASE_CHARS = 5_000;
    const SIZES = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
    const TRIALS = 5;
    const CHARS_PER_MEASUREMENT = 640_000;
    const CPU_CEILING_US = 100_000;

    async function cpuPerCallUs(
      text: string,
      run: (input: string) => Promise<void>,
    ): Promise<number> {
      const calls = Math.max(1, Math.round(CHARS_PER_MEASUREMENT / text.length));
      const start = process.threadCpuUsage();
      for (let i = 0; i < calls; i++) await run(text);
      const { user, system } = process.threadCpuUsage(start);
      return (user + system) / calls;
    }

    it.each([
      ['long hyphen runs', (n: number) => `a${'-'.repeat(n - 2)}b`],
      ['alternating hyphens and spaces', (n: number) => `a${'- '.repeat(n / 2)}b`],
      [
        'unclosed opener plus long separator run',
        (n: number) => `${'('.repeat(n / 4)}${'- '.repeat((3 * n) / 8)}z`,
      ],
      ['one long line ending in a newline', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
      ['breaks throughout', (n: number) => `a${'  \r\n'.repeat(n / 4)}b`],
    ])(
      'query folding stays linear on %s',
      async (_shape, build) => {
        serveExpanded();
        // Warm structure + codelist cache once before measuring query folding CPU.
        const ctx = createMockContext({ errors: oecdGetDimensionValues.errors });
        await oecdGetDimensionValues.handler(
          oecdGetDimensionValues.input.parse({
            flow_ref: FLOW_REF,
            dimension_id: 'FREQ',
            query: 'warm',
          }),
          ctx,
        );

        const run = async (query: string): Promise<void> => {
          const callCtx = createMockContext({ errors: oecdGetDimensionValues.errors });
          const res = await oecdGetDimensionValues.handler(
            oecdGetDimensionValues.input.parse({
              flow_ref: FLOW_REF,
              dimension_id: 'FREQ',
              query,
            }),
            callCtx,
          );
          expect(res.code_count).toBe(0);
        };

        const base = build(BASE_CHARS);
        for (const size of SIZES) {
          const sample = build(size);
          let leastGrowth = Number.POSITIVE_INFINITY;
          let leastCpu = Number.POSITIVE_INFINITY;
          for (let trial = 0; trial < TRIALS; trial++) {
            const baseline = await cpuPerCallUs(base, run);
            const cpu = await cpuPerCallUs(sample, run);
            leastGrowth = Math.min(leastGrowth, cpu / baseline);
            leastCpu = Math.min(leastCpu, cpu);
          }
          expect(leastGrowth, `growth at ${size} characters`).toBeLessThan(4 * (size / BASE_CHARS));
          expect(leastCpu, `CPU per call at ${size} characters`).toBeLessThan(CPU_CEILING_US);
        }
      },
      0,
    );
  });
});

describe('oecdGetDimensionValues expanded country aliases & Eurozone rewrite (#93)', () => {
  let fake: ScriptedFetch | undefined;

  function serveExpanded(
    availability?: ScriptedAnswer,
    areaOverride?: typeof EXPANDED_AREA_CODELIST_RESPONSE,
  ): ScriptedFetch {
    fake = installScriptedFetch((url) => {
      if (url.includes('/availableconstraint/')) {
        if (!availability) throw new Error(`Unexpected availability request: ${url}`);
        return availability;
      }
      if (url.includes('/codelist/OECD/CL_AREA/')) {
        return json(areaOverride ?? EXPANDED_AREA_CODELIST_RESPONSE);
      }
      if (url.includes('/codelist/')) return json(CODELIST_RESPONSE);
      return json(LABEL_FOLD_DSD_RESPONSE);
    });
    return fake;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  afterEach(() => {
    const installed = fake;
    fake = undefined;
    installed?.restore();
  });

  it.each([
    ['Slovakia', 'SVK', 'Slovak Republic', ['SVK', 'CSK_F']],
    ['Taiwan', 'TWN', 'Chinese Taipei', ['TWN']],
    ['Vietnam', 'VNM', 'Viet Nam', ['VNM']],
    ['Britain', 'GBR', 'United Kingdom', ['GBR', 'GBRXUKN']],
    ['U.K.', 'GBR', 'United Kingdom', ['GBR']],
    ['U.S.', 'USA', 'United States', ['USA']],
    ['U.S.A.', 'USA', 'United States', ['USA']],
    ['United States of America', 'USA', 'United States', ['USA']],
    ['UAE', 'ARE', 'United Arab Emirates', ['ARE']],
    ['Ivory Coast', 'CIV', 'Côte d’Ivoire', ['CIV']],
    ['Laos', 'LAO', 'Lao People’s Democratic Republic', ['LAO']],
    ['Cape Verde', 'CPV', 'Cabo Verde', ['CPV']],
    ['Swaziland', 'SWZ', 'Eswatini', ['SWZ']],
    ['Burma', 'MMR', 'Myanmar', ['MMR']],
    ['East Timor', 'TLS', 'Timor-Leste', ['TLS']],
    ['Palestine', 'PSE', 'Palestinian Authority or West Bank and Gaza Strip', ['PSE']],
    ['DR Congo', 'COD', 'Democratic Republic of the Congo', ['COD']],
    ['Democratic Republic of Congo', 'COD', 'Democratic Republic of the Congo', ['COD']],
    ['The Gambia', 'GMB', 'Gambia', ['GMB']],
    ['St Lucia', 'LCA', 'Saint Lucia', ['LCA']],
    ['St. Lucia', 'LCA', 'Saint Lucia', ['LCA']],
    ['St Kitts', 'KNA', 'Saint Kitts and Nevis', ['KNA']],
    ['St. Kitts', 'KNA', 'Saint Kitts and Nevis', ['KNA']],
    ['St Vincent', 'VCT', 'Saint Vincent and the Grenadines', ['VCT']],
    ['St. Vincent', 'VCT', 'Saint Vincent and the Grenadines', ['VCT']],
    ['The Netherlands', 'NLD', 'Netherlands', ['NLD']],
    ['Republic of Korea', 'KOR', 'Korea', ['KOR', 'PRK']],
    ['Republic of the Congo', 'COG', 'Congo', ['COG', 'COD']],
    ['Congo-Brazzaville', 'COG', 'Congo', ['COG']],
  ])(
    'resolves new alias %j to %s (%s) first without duplicates on both surfaces',
    async (query, expectedId, expectedName, expectedIds) => {
      serveExpanded();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const expectedNotice = `"${query}" matched as ${expectedId} (${expectedName}).`;
      const sc = result.structuredContent as {
        codes: Array<{ id: string; name: string }>;
        code_count: number;
        effectiveQuery: string;
        notice: string;
      };
      expect(sc.codes.map((c) => c.id)).toEqual(expectedIds);
      expect(sc.codes[0]).toEqual({ id: expectedId, name: expectedName });
      expect(sc.code_count).toBe(expectedIds.length);
      expect(sc.effectiveQuery).toBe(query);
      expect(sc.notice).toBe(expectedNotice);
      expect(textOf(result)).toContain(`| ${expectedId} | ${expectedName} |`);
      expect(renderedOf(result)).toContain(expectedNotice);
    },
  );

  it('resolves trimmed, case-folded, and hyphen/multi-space variants of new aliases', async () => {
    serveExpanded();

    const uk = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: '  u.k.  ',
    });
    expect(uk.structuredContent).toMatchObject({
      codes: [{ id: 'GBR', name: 'United Kingdom' }],
      effectiveQuery: 'u.k.',
      notice: '"u.k." matched as GBR (United Kingdom).',
    });

    const stLucia = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: '  st.  lucia  ',
    });
    expect(stLucia.structuredContent).toMatchObject({
      codes: [{ id: 'LCA', name: 'Saint Lucia' }],
      effectiveQuery: 'st.  lucia',
      notice: '"st.  lucia" matched as LCA (Saint Lucia).',
    });

    const drCongo = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'dr-congo',
    });
    expect(drCongo.structuredContent).toMatchObject({
      codes: [{ id: 'COD', name: 'Democratic Republic of the Congo' }],
      effectiveQuery: 'dr-congo',
      notice: '"dr-congo" matched as COD (Democratic Republic of the Congo).',
    });
  });

  it('falls back to substring matches without an alias notice when available_only excludes the alias target', async () => {
    serveExpanded(json(availabilityOf({ REF_AREA: ['CSK_F', 'USA'], FREQ: ['A'] }, 10)));

    const result = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      available_only: true,
      query: 'Slovakia',
    });

    expect(result.structuredContent).toMatchObject({
      available_only: true,
      codes: [{ id: 'CSK_F', name: 'Former Czechoslovakia' }],
      code_count: 1,
      effectiveQuery: 'Slovakia',
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it.each(['Eurozone', 'Euro-zone', 'Euro zone', '  Euro\u2013zone  ', 'Euro  zone'])(
    'rewrites %j to "euro area" with matching codes in codelist order and rewrite notice on both surfaces',
    async (query) => {
      serveExpanded();

      const expectedEuroIds = [
        'E4M',
        'EA',
        'EA00',
        'EA19',
        'EA20',
        'EA21',
        'OECDXEA',
        'OECDXUSAJPNEA17',
      ];
      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });

      const trimmed = query.trim();
      const expectedNotice = `"${trimmed}" searched as "euro area".`;
      const sc = result.structuredContent as {
        codes: Array<{ id: string; name: string }>;
        code_count: number;
        effectiveQuery: string;
        notice: string;
      };
      expect(sc.codes.map((c) => c.id)).toEqual(expectedEuroIds);
      expect(sc.code_count).toBe(expectedEuroIds.length);
      expect(sc.effectiveQuery).toBe(trimmed);
      expect(sc.notice).toBe(expectedNotice);
      expect(textOf(result)).toContain('| EA | Euro area |');
      expect(renderedOf(result)).toContain(expectedNotice);
    },
  );

  it('combines Eurozone rewrite notice with pagination, offset past end, and limit clamp on both surfaces', async () => {
    serveExpanded();

    const paged = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'Eurozone',
      limit: 2,
      offset: 1,
    });
    const pagedNotice =
      '"Eurozone" searched as "euro area". Showing codes 2–3 of 8. Advance offset to 3 for the next page.';
    expect(paged.structuredContent).toMatchObject({
      codes: [
        { id: 'EA', name: 'Euro area' },
        { id: 'EA00', name: 'Euro area (evolving composition)' },
      ],
      code_count: 2,
      totalCount: 8,
      effectiveQuery: 'Eurozone',
      notice: pagedNotice,
    });
    expect(renderedOf(paged)).toContain(pagedNotice);

    const pastEnd = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'Eurozone',
      offset: 20,
    });
    expect(pastEnd.structuredContent).toMatchObject({
      codes: [],
      code_count: 0,
      totalCount: 8,
      effectiveQuery: 'Eurozone',
      notice:
        '"Eurozone" searched as "euro area". Offset 20 is past the 8 matching codes — lower offset to page back into the list.',
    });

    const clamped = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'Eurozone',
      limit: 20_000,
    });
    const clampedNotice = `${CLAMP_20000} "Eurozone" searched as "euro area".`;
    expect(clamped.structuredContent).toMatchObject({
      code_count: 8,
      notice: clampedNotice,
    });
    expect(textOf(clamped)).toContain(CLAMP_20000);
    expect(textOf(clamped)).not.toContain('\\`limit\\`');
    expect(renderedOf(clamped)).toContain(clampedNotice.replace('`limit`', 'limit'));
  });

  it('keeps Eurozone rewrite loosening-only when a codelist also or exclusively carries a direct Eurozone entry', async () => {
    const bothCodelist = {
      data: {
        codelists: [
          {
            codes: [
              { id: 'EA', name: 'Euro area' },
              { id: 'EZ', name: 'Eurozone' },
              { id: 'EA20', name: 'Euro area (20 countries)' },
            ],
          },
        ],
      },
    };
    serveExpanded(undefined, bothCodelist);

    const both = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'Eurozone',
    });
    expect(both.structuredContent).toMatchObject({
      codes: [
        { id: 'EA', name: 'Euro area' },
        { id: 'EZ', name: 'Eurozone' },
        { id: 'EA20', name: 'Euro area (20 countries)' },
      ],
      effectiveQuery: 'Eurozone',
      notice: '"Eurozone" searched as "euro area".',
    });

    fake?.restore();
    initStructureService();
    const directOnlyCodelist = {
      data: {
        codelists: [
          {
            codes: [
              { id: 'EZ', name: 'Eurozone' },
              { id: 'USA', name: 'United States' },
            ],
          },
        ],
      },
    };
    serveExpanded(undefined, directOnlyCodelist);

    const directOnly = await runToolContract(oecdGetDimensionValues, {
      flow_ref: FLOW_REF,
      dimension_id: 'REF_AREA',
      query: 'Eurozone',
    });
    expect(directOnly.structuredContent).toMatchObject({
      codes: [{ id: 'EZ', name: 'Eurozone' }],
      effectiveQuery: 'Eurozone',
    });
    expect(directOnly.structuredContent).not.toHaveProperty('notice');
  });

  it.each(['Ivory Coast', 'Eurozone', 'Euro-zone', 'Euro zone'])(
    'suppresses alias and rewrite notices on 0-match non-area dimension, parent miss, and available_only miss for %j',
    async (query) => {
      serveExpanded(json(availabilityOf({ REF_AREA: ['USA', 'FRA', 'KOR'], FREQ: ['A'] }, 10)));

      const nonArea = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'FREQ',
        query,
      });
      const nonAreaNotice = (nonArea.structuredContent as { notice: string }).notice;
      expect(nonArea.structuredContent).toMatchObject({ code_count: 0, codes: [] });
      expect(nonAreaNotice).toContain(`No code in FREQ matches "${query}".`);
      expect(nonAreaNotice).not.toContain('matched as');
      expect(nonAreaNotice).not.toContain('searched as');

      const parentMiss = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        parent: 'FRA',
        query,
      });
      const parentNotice = (parentMiss.structuredContent as { notice: string }).notice;
      expect(parentMiss.structuredContent).toMatchObject({ code_count: 0, codes: [] });
      expect(parentNotice).toContain(`No code in REF_AREA with parent "FRA" matches "${query}".`);
      expect(parentNotice).not.toContain('matched as');
      expect(parentNotice).not.toContain('searched as');

      const availMiss = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        available_only: true,
        query,
      });
      const availNotice = (availMiss.structuredContent as { notice: string }).notice;
      expect(availMiss.structuredContent).toMatchObject({
        available_only: true,
        code_count: 0,
        codes: [],
      });
      expect(availNotice).toContain(`No code in REF_AREA matches "${query}".`);
      expect(availNotice).not.toContain('matched as');
      expect(availNotice).not.toContain('searched as');
    },
  );

  it.each(['-eurozone', 'eurozone-'])(
    'does not trigger the Eurozone rewrite for un-trimmed boundary query %j',
    async (query) => {
      serveExpanded();

      const result = await runToolContract(oecdGetDimensionValues, {
        flow_ref: FLOW_REF,
        dimension_id: 'REF_AREA',
        query,
      });
      const sc = result.structuredContent as { codes: Array<{ id: string }>; notice: string };
      expect(sc.codes).toEqual([]);
      expect(sc.notice).not.toContain('searched as');
    },
  );

  it('documents hyphen/whitespace label folding, expanded aliases, and Eurozone rewrite in tool schemas', () => {
    const queryDesc = oecdGetDimensionValues.input.shape.query.description ?? '';
    expect(queryDesc).toMatch(/hyphen/i);
    expect(queryDesc).toMatch(/Eurozone/);
    expect(queryDesc).toMatch(/euro area/);

    const noticeDesc = oecdGetDimensionValues.enrichment?.notice?.description ?? '';
    expect(noticeDesc).toMatch(/rewrite|Eurozone/i);
  });

  it('#95: resolves archived OECD dataflow via /archive/rest, emits archived: true and joins non-updated notice after limit clamp notice', async () => {
    const http = createFetchMock();
    http.install();
    try {
      const archiveRoot = `${FAKE_BASE}/archive/rest`;
      http.route(
        {
          match: `${archiveRoot}/dataflow/OECD/DF_EO83_OUTLOOK83?references=datastructure`,
          respond: () =>
            cacheableJson({
              data: {
                dataflows: [{ agencyID: 'OECD', id: 'DF_EO83_OUTLOOK83', version: '1.0' }],
                dataStructures: [
                  {
                    id: 'DSD_EO83_OUTLOOK83',
                    dataStructureComponents: {
                      dimensionList: {
                        dimensions: [
                          {
                            id: 'LOCATION',
                            position: 0,
                            localRepresentation: {
                              enumeration:
                                'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_EO83_OUTLOOK83__LOCATION(1.0)',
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
          match: `${archiveRoot}/codelist/OECD/CL_EO83_OUTLOOK83__LOCATION/1.0`,
          respond: () =>
            cacheableJson({
              data: {
                codelists: [
                  {
                    id: 'CL_EO83_OUTLOOK83__LOCATION',
                    codes: [
                      { id: 'USA', name: 'United States' },
                      { id: 'FRA', name: 'France', parent: 'EUR' },
                    ],
                  },
                ],
              },
            }),
        },
      );

      initStructureService();
      const res = await runToolContract(oecdGetDimensionValues, {
        flow_ref: 'oecd,DF_EO83_OUTLOOK83',
        dimension_id: 'LOCATION',
        limit: 99_999,
      });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({
        flow_ref: 'oecd,DF_EO83_OUTLOOK83',
        archived: true,
        version: '1.0',
        codes: [
          { id: 'USA', name: 'United States' },
          { id: 'FRA', name: 'France', parent: 'EUR' },
        ],
      });
      const notice = (res.structuredContent as { notice: string }).notice;
      // Limit clamp notice stays first so renderNoticeMarkdown preserves `limit` code span
      expect(notice).toMatch(
        /^`limit` 99999 is above the per-call maximum of 10000; served 10000\. This is an archived OECD dataflow that OECD no longer updates\.$/,
      );
      const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('Status: archived (no longer updated by OECD)');
      expect(text).toContain('`limit` 99999');
      expect(text).not.toContain('\\`limit\\`');
      expect(text).toContain('This is an archived OECD dataflow that OECD no longer updates.');
    } finally {
      http.restore();
    }
  });
});
