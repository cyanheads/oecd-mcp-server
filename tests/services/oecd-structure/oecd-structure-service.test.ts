/**
 * @fileoverview Tests for OecdStructureService — parseFlowRef, initStructureService, fetchDataflows/DataStructure/Codelist, and the response cache in front of every structure read.
 * @module tests/services/oecd-structure/oecd-structure-service.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, type FetchMockRoute } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { OecdDataService } from '@/services/oecd-data/oecd-data-service.js';
import { upstreamRefusal } from '@/services/oecd-http/oecd-http.js';
import { isBudgetExpiry, UpstreamBudget } from '@/services/oecd-http/upstream-budget.js';
import { htmlToMarkdown } from '@/services/oecd-structure/dataflow-description.js';
import {
  dataflowVersionInput,
  versionFromDataflowUrn,
} from '@/services/oecd-structure/dataflow-version.js';
import {
  buildTopicsIndex,
  compareSdmxVersion,
  directorateCode,
  fetchExternalServiceRoot,
  getStructureService,
  initStructureService,
  isDataflowNotFound,
  OecdStructureService,
  parseFlowRef,
  type StructureRead,
} from '@/services/oecd-structure/oecd-structure-service.js';
import type { OecdDataflow } from '@/services/oecd-structure/types.js';
import { type BodyStub, onResponseHeaders, startBodyStub } from '../../helpers/body-stub.js';
import { cacheableJson, noResultsFound } from '../../helpers/oecd-response.js';
import {
  answerAfter,
  type Observed,
  observe,
  onFakeTime,
  onPinnedClock,
  rejectionOf,
  runUntil,
  stall,
} from '../../helpers/scripted-fetch.js';

/** The runtime's own `fetch`, held before any suite replaces it. */
const realFetch = globalThis.fetch;

/** The upstream budget a handler opens for one call, carrying the caller's signal. */
function budget(signal?: AbortSignal): UpstreamBudget {
  return new UpstreamBudget(signal);
}

// ── parseFlowRef ──────────────────────────────────────────────────────────────

describe('parseFlowRef', () => {
  it('parses a well-formed flow ref', () => {
    const result = parseFlowRef('OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I');
    expect(result).toEqual({ agencyId: 'OECD.SDD.NAD', dsdId: 'DSD_NAAG', dfId: 'DF_NAAG_I' });
  });

  it('parses the bare form OECD publishes for datastructure-less dataflows', () => {
    // The data endpoint answers this reference and rejects DSD_…@DF_… for these
    // flows, so it has to survive input validation.
    expect(parseFlowRef('OECD.TAD.ARP,DF_AEI2024_DASHBOARD')).toEqual({
      agencyId: 'OECD.TAD.ARP',
      dfId: 'DF_AEI2024_DASHBOARD',
    });
  });

  it('returns null when comma is missing', () => {
    expect(parseFlowRef('OECD.SDD.NAD')).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(parseFlowRef('')).toBeNull();
  });

  it('returns null when any part is empty after splitting', () => {
    expect(parseFlowRef(',@DF_NAAG_I')).toBeNull(); // empty agencyId
    expect(parseFlowRef('OECD,@DF')).toBeNull(); // empty dsdId beside a present '@'
    expect(parseFlowRef('OECD,DSD@')).toBeNull(); // empty dfId
    expect(parseFlowRef('OECD,')).toBeNull(); // empty bare dfId
  });

  it('rejects characters that could alter the URL path', () => {
    expect(parseFlowRef('OECD.SDD.NAD,DSD_NAAG@../../etc/passwd')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,../../secret')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,DSD@DF?x=1')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,DSD@DF#frag')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,DSD/EVIL@DF')).toBeNull();
    expect(parseFlowRef('OECD/EVIL,DSD@DF')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,DF_A%2fB')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,DF_A B')).toBeNull();
  });

  it('rejects an identifier that is nothing but dots, in every position', () => {
    // A whole-segment `.` or `..` is a relative path reference: URL resolution
    // removes it and walks the request out of the endpoint it was addressed to.
    // The bare form makes the dfId position reachable with no '@' to stop it.
    expect(parseFlowRef('OECD.TAD.ARP,..')).toBeNull();
    expect(parseFlowRef('OECD.TAD.ARP,.')).toBeNull();
    expect(parseFlowRef('..,DSD_NAAG@DF_NAAG_I')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,..@DF_NAAG_I')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,DSD_NAAG@..')).toBeNull();
    expect(parseFlowRef('..,..')).toBeNull();
  });

  it('rejects the percent-encoded spelling of a dot reference too', () => {
    // URL parsing reads `%2e%2e` as a dot segment and resolves it away exactly
    // as `..`, so the character class has to refuse the encoded form as well.
    expect(parseFlowRef('OECD.TAD.ARP,%2e%2e')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,DSD_NAAG@%2e%2e')).toBeNull();
    expect(parseFlowRef('OECD.SDD.NAD,%2e%2e@DF_NAAG_I')).toBeNull();
    expect(parseFlowRef('%2e%2e,DSD_NAAG@DF_NAAG_I')).toBeNull();
  });

  it('keeps dots inside an identifier, which every agency id carries', () => {
    expect(parseFlowRef('OECD.SDD.NAD.SEEA,DSD_A@DF_B')).toMatchObject({
      agencyId: 'OECD.SDD.NAD.SEEA',
    });
    expect(parseFlowRef('IAEG-SDGs,DF_SDG_GLH')).toMatchObject({ agencyId: 'IAEG-SDGs' });
  });

  it('trims surrounding spaces and spaces around the comma while preserving mixed case and rejecting internal spaces', () => {
    expect(parseFlowRef(' OECD.SDD.TPS , DSD_LFS@DF_IALFS_UNE_M ')).toEqual({
      agencyId: 'OECD.SDD.TPS',
      dsdId: 'DSD_LFS',
      dfId: 'DF_IALFS_UNE_M',
    });
    expect(parseFlowRef('OECD.SDD.TPS, DSD_LFS@DF_IALFS_UNE_M')).toEqual({
      agencyId: 'OECD.SDD.TPS',
      dsdId: 'DSD_LFS',
      dfId: 'DF_IALFS_UNE_M',
    });
    expect(parseFlowRef(' IAEG-SDGs , DF_SDG_GLH ')).toEqual({
      agencyId: 'IAEG-SDGs',
      dfId: 'DF_SDG_GLH',
    });
    expect(parseFlowRef('OECD.SDD.NAD,DSD_NAAG @ DF_NAAG_I')).toBeNull();
    expect(parseFlowRef('OECD .SDD.NAD,DSD_NAAG@DF_NAAG_I')).toBeNull();
    expect(parseFlowRef(' , ')).toBeNull();
    expect(parseFlowRef('   ')).toBeNull();
  });
});

// ── dataflowVersionInput & versionFromDataflowUrn ─────────────────────────────

describe('dataflowVersionInput and versionFromDataflowUrn', () => {
  it('trims surrounding spaces on version while rejecting blank or internal-space strings and keeping JSON Schema pattern', () => {
    expect(dataflowVersionInput.safeParse(' 1.1 ')).toEqual({ success: true, data: '1.1' });
    expect(dataflowVersionInput.safeParse('   ').success).toBe(false);
    expect(dataflowVersionInput.safeParse('1. 1').success).toBe(false);

    const schema = z.toJSONSchema(z.object({ version: dataflowVersionInput })) as {
      properties?: Record<string, unknown>;
    };
    expect(schema.properties?.version).toMatchObject({
      type: 'string',
      pattern: '^\\d+(?:\\.\\d+)*$',
    });
  });

  it('matches Dataflow URNs case-insensitively against flowRef', () => {
    const urn =
      'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.SDD.TPS:DSD_LFS@DF_IALFS_UNE_M(1.0)';
    expect(versionFromDataflowUrn(urn, 'oecd.sdd.tps,dsd_lfs@df_ialfs_une_m')).toBe('1.0');
    expect(versionFromDataflowUrn(urn, 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M')).toBe('1.0');
    expect(versionFromDataflowUrn(urn, 'OECD.SDD.TPS,DSD_OTHER@DF_OTHER')).toBeUndefined();
  });
});

// ── directorateCode ───────────────────────────────────────────────────────────

describe('directorateCode', () => {
  it('reads the directorate segment regardless of how many segments follow', () => {
    expect(directorateCode('OECD.SDD.NAD')).toBe('SDD');
    expect(directorateCode('OECD.SDD.NAD.SEEA')).toBe('SDD');
    expect(directorateCode('OECD.ITF')).toBe('ITF');
  });

  it('resolves nothing for a publisher with no directorate segment', () => {
    expect(directorateCode('ESTAT')).toBeUndefined();
    expect(directorateCode('IAEG-SDGs')).toBeUndefined();
  });
});

// ── Service initialization guard ──────────────────────────────────────────────
// Tested inline in the singleton accessor describe block below via a
// fresh-module reset. Isolated in its own module-scoped test to avoid
// contaminating suites that call initStructureService() in beforeEach.

// ── fetchDataflows ─────────────────────────────────────────────────────────────

// Real API format: f.id is "DSD_XXX@DF_YYY" (combined), structure is a string URN.
// Also cover the DF-only case (no '@' in id) for the 8 non-OECD flows.
const MOCK_DATAFLOWS_RESPONSE = {
  data: {
    dataflows: [
      {
        agencyID: 'OECD.SDD.NAD',
        id: 'DSD_NAAG@DF_NAAG_I',
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.SDD.NAD:DSD_NAAG(1.0)',
        name: { en: 'National Accounts at a Glance' },
        annotations: [],
      },
      {
        agencyID: 'OECD.SDD.NAD',
        id: 'DSD_NAAG@DF_NAAG_II',
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.SDD.NAD:DSD_NAAG(1.0)',
        name: 'National Accounts II',
        // How OECD annotates every dataflow it publishes, production or not.
        annotations: [{ type: 'NonProductionDataflow', text: 'true' }],
      },
      {
        agencyID: 'ESTAT',
        id: 'DF_SDG_GLC',
        structure: 'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=ESTAT:SDG_DSD(1.0)',
        name: 'SDG Global',
        annotations: [],
      },
    ],
  },
};

// OECD ships `description` as authored HTML, either as a plain string or a
// `{lang: text}` map, and omits it entirely for part of the catalog.
const MOCK_DESCRIBED_DATAFLOWS_RESPONSE = {
  data: {
    dataflows: [
      {
        agencyID: 'OECD.SDD.NAD',
        id: 'DSD_QNA@DF_QNA',
        name: 'Quarterly National Accounts',
        description:
          '<p>Quarterly national accounts.</p><br><p>See the <a href="https://oecd.org">OECD methodology</a>&nbsp;&amp; notes&nbsp;&ndash; updated 2026.</p>',
        annotations: [],
      },
      {
        agencyID: 'OECD.ELS.SPD',
        id: 'DSD_EMP@DF_EMP',
        name: { en: 'Employment' },
        description: { en: '<strong>Employment</strong> indicators by region.' },
        annotations: [],
      },
      {
        agencyID: 'OECD.SDD',
        id: 'DSD_BARE@DF_BARE',
        name: 'Undocumented flow',
        annotations: [],
      },
    ],
  },
};

describe('OecdStructureService.fetchDataflows', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  onPinnedClock();

  it('returns parsed dataflows on success', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json(MOCK_DATAFLOWS_RESPONSE))),
    );

    // Re-init with a fake base URL so config isn't needed
    const svc = new OecdStructureService('https://fake.oecd.test');
    const flows = await svc.fetchDataflows(budget());

    expect(flows).toHaveLength(3);
    expect(flows[0]).toMatchObject({
      agencyId: 'OECD.SDD.NAD',
      dsdId: 'DSD_NAAG',
      flowId: 'DF_NAAG_I',
      flowRef: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      name: 'National Accounts at a Glance',
    });
    expect(flows[1]).toMatchObject({
      dsdId: 'DSD_NAAG',
      flowId: 'DF_NAAG_II',
      flowRef: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_II',
    });
    // DF-only id case: the reference stays as OECD publishes it, since pairing
    // it with the URN's datastructure produces a ref the data endpoint rejects.
    expect(flows[2]).toMatchObject({
      agencyId: 'ESTAT',
      dsdId: 'SDG_DSD',
      flowId: 'DF_SDG_GLC',
      flowRef: 'ESTAT,DF_SDG_GLC',
    });
    // The annotation sits on every catalogued flow, so it separates nothing.
    for (const flow of flows) expect(flow).not.toHaveProperty('nonProduction');
  });

  it('throws ServiceUnavailable when fetch fails', async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(new Response('Service Unavailable', { status: 503 })),
    );
    vi.stubGlobal('fetch', fetch);

    const svc = new OecdStructureService('https://fake.oecd.test');
    const { elapsedMs, error } = await onFakeTime(() => svc.fetchDataflows(budget()));

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    // Three attempts, the 1 s and 2 s backoffs between them.
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(elapsedMs).toBe(3_000);
  });

  it('carries the dataflow description through as plain text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json(MOCK_DESCRIBED_DATAFLOWS_RESPONSE)),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const flows = await svc.fetchDataflows(budget());

    // HTML tags become whitespace and named entities are decoded.
    expect(flows[0]?.description).toBe(
      'Quarterly national accounts.\n\nSee the OECD methodology & notes – updated 2026.',
    );
    // Localized-map form is read the same way as the plain-string form.
    expect(flows[1]?.description).toBe('Employment indicators by region.');
    // A dataflow OECD publishes without a description carries none.
    expect(flows[2]).not.toHaveProperty('description');
  });

  it('strips <head>, <style>, and <script> blocks including their contents from catalog descriptions', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          data: {
            dataflows: [
              {
                agencyID: 'OECD.DCD.FSD',
                id: 'DSD_PARIS@DF_PARIS',
                name: 'PARIS21 Indicators',
                description:
                  '<!DOCTYPE html><html><head><title>PARIS</title><style>body { color: #333; font-family: Arial; }</style></head><body><script>window.x = 1;</script><p>Real abstract with >1 month and < 3 months, <6 months.</p></body></html>',
              },
            ],
          },
        }),
      ),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const flows = await svc.fetchDataflows(budget());

    expect(flows[0]?.description).toBe('Real abstract with >1 month and < 3 months, <6 months.');
  });
});

// ── Retry classification ──────────────────────────────────────────────────────

describe('OecdStructureService retry classification', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  onPinnedClock();

  it('does not retry a 404 and surfaces it as a not-found error', async () => {
    http.route({
      match: 'https://fake.oecd.test/dataflow/OECD.ELS',
      respond: () => new Response('Could not find requested structures', { status: 404 }),
    });

    const svc = new OecdStructureService('https://fake.oecd.test');
    const error = await svc.fetchDataflows(budget(), 'OECD.ELS').catch((e: Error) => e);

    expect(http.calls).toHaveLength(1);
    expect(error).toMatchObject({ code: JsonRpcErrorCode.NotFound });
    expect(isDataflowNotFound(error as Error)).toBe(true);
  });

  it('retries a 5xx and succeeds when the upstream recovers', async () => {
    http.route(
      {
        match: 'https://fake.oecd.test/dataflow',
        once: true,
        respond: () => new Response('upstream boom', { status: 503 }),
      },
      {
        match: 'https://fake.oecd.test/dataflow',
        respond: () => Response.json(MOCK_DATAFLOWS_RESPONSE),
      },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const { elapsedMs, value } = await onFakeTime(() => svc.fetchDataflows(budget()));

    expect(http.calls).toHaveLength(2);
    expect(value).toHaveLength(3);
    // The second attempt after the first backoff step.
    expect(elapsedMs).toBe(1_000);
  });

  it('does not retry a 404 on the codelist endpoint either', async () => {
    http.route({
      match: 'https://fake.oecd.test/codelist/OECD/CL_MISSING',
      respond: () => new Response('Could not find requested structures', { status: 404 }),
    });

    const svc = new OecdStructureService('https://fake.oecd.test');
    await expect(svc.fetchCodelist(budget(), 'OECD', 'CL_MISSING')).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
    expect(http.calls).toHaveLength(1);
  });

  it('retries a 500 instead of reporting it as an internal fault', async () => {
    http.route(
      {
        match: 'https://fake.oecd.test/dataflow',
        once: true,
        respond: () => new Response('upstream boom', { status: 500 }),
      },
      {
        match: 'https://fake.oecd.test/dataflow',
        respond: () => Response.json(MOCK_DATAFLOWS_RESPONSE),
      },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const { elapsedMs, value } = await onFakeTime(() => svc.fetchDataflows(budget()));

    expect(http.calls).toHaveLength(2);
    expect(value).toHaveLength(3);
    expect(elapsedMs).toBe(1_000);
  });

  it('surfaces a persistent 500 as an upstream outage', async () => {
    http.route({
      match: 'https://fake.oecd.test/dataflow',
      respond: () => new Response('upstream boom', { status: 500 }),
    });

    const svc = new OecdStructureService('https://fake.oecd.test');
    const { elapsedMs, error } = await onFakeTime(() => svc.fetchDataflows(budget()));

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect(http.calls).toHaveLength(3);
    expect(elapsedMs).toBe(3_000);
  });

  it('still honors a Retry-After that names a real wait', async () => {
    http.route({
      match: 'https://fake.oecd.test/dataflow',
      respond: () =>
        new Response('slow down', { status: 429, headers: { 'retry-after': '99999' } }),
    });

    const svc = new OecdStructureService('https://fake.oecd.test');
    // A wait past the retry budget is surfaced at once rather than burning attempts.
    await expect(svc.fetchDataflows(budget())).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
    });
    expect(http.calls).toHaveLength(1);
  });
});

// ── isDataflowNotFound ────────────────────────────────────────────────────────

describe('isDataflowNotFound', () => {
  it('finds a not-found buried under a wrapper that carries a different code', () => {
    const wrapped = new McpError(
      JsonRpcErrorCode.ServiceUnavailable,
      'Failed to fetch OECD datastructure for OECD.SDD.NAD,DSD_GONE@DF_GONE',
      {},
      { cause: notFound('DataStructure not found') },
    );

    expect(isDataflowNotFound(wrapped)).toBe(true);
  });

  it('does not claim a not-found for an unrelated failure', () => {
    expect(
      isDataflowNotFound(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'upstream boom',
          {},
          {
            cause: new Error('socket hang up'),
          },
        ),
      ),
    ).toBe(false);
  });
});

// ── fetchDataStructure ─────────────────────────────────────────────────────────

// Real API format: positions are 0-based, enumeration is a string URN, timeDimensions is an array.
const MOCK_DATASTRUCTURE_RESPONSE = {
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
                name: { en: 'Frequency' },
                localRepresentation: {
                  enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_FREQ(1.0)',
                },
              },
              {
                id: 'REF_AREA',
                position: 1,
                name: 'Reference Area',
                localRepresentation: {
                  enumeration:
                    'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD.SDD.NAD:CL_AREA(1.0)',
                },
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

describe('OecdStructureService.fetchDataStructure', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('returns parsed dimensions and time dimension', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json(MOCK_DATASTRUCTURE_RESPONSE))),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I');

    expect(dsd.dimensions).toHaveLength(2);
    expect(dsd.dimensions[0]).toMatchObject({ id: 'FREQ', position: 1, name: 'Frequency' });
    expect(dsd.dimensions[1]).toMatchObject({
      id: 'REF_AREA',
      position: 2,
      codelistRef: 'OECD.SDD.NAD,CL_AREA',
      // The enumeration URN names a revision, and it is the one the dimension accepts.
      codelistVersion: '1.0',
    });
    expect(dsd.timeDimension).toMatchObject({ id: 'TIME_PERIOD' });
    expect(dsd).not.toHaveProperty('nonProduction');
  });

  it('carries no version for an enumeration URN that names none', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            data: {
              dataStructures: [
                {
                  id: 'DSD_NAAG',
                  dataStructureComponents: {
                    dimensionList: {
                      dimensions: [
                        {
                          id: 'REF_AREA',
                          position: 0,
                          localRepresentation: {
                            enumeration:
                              'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD.SDD.NAD:CL_AREA',
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          }),
        ),
      ),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I');

    expect(dsd.dimensions[0]).toMatchObject({
      codelistRef: 'OECD.SDD.NAD,CL_AREA',
      codelistVersion: undefined,
    });
  });

  it('drops a version that would not survive as a URL path segment', async () => {
    // The version arrives inside an upstream URN and lands in a request path.
    // Anything outside the SDMX shape is left unpinned rather than addressed.
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            data: {
              dataStructures: [
                {
                  id: 'DSD_NAAG',
                  dataStructureComponents: {
                    dimensionList: {
                      dimensions: [
                        {
                          id: 'REF_AREA',
                          position: 0,
                          localRepresentation: {
                            enumeration:
                              'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD.SDD.NAD:CL_AREA(../../agencyscheme)',
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          }),
        ),
      ),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I');

    expect(dsd.dimensions[0]?.codelistVersion).toBeUndefined();
  });

  it('throws when dataStructures array is empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ data: { dataStructures: [] } }))),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    await expect(
      svc.fetchDataStructure(budget(), 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I'),
    ).rejects.toThrow('DataStructure not found');
  });

  it('throws on invalid flow_ref format', async () => {
    const svc = new OecdStructureService('https://fake.oecd.test');
    await expect(svc.fetchDataStructure(budget(), 'bad-format')).rejects.toThrow(
      'Invalid flow_ref',
    );
  });
});

// ── Dimension names from the concept scheme ───────────────────────────────────

/**
 * OECD's datastructure response carries no `name` on a dimension — only `id`,
 * `position`, `conceptIdentity` and `localRepresentation`. The names live in
 * the concept scheme the `conceptIdentity` URN points at.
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
                id: 'FREQ',
                position: 0,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_NA(1.0).FREQ',
                localRepresentation: {
                  enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=SDMX:CL_FREQ(2.1)',
                },
              },
              {
                id: 'INSTR_ASSET',
                position: 1,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_NA(1.0).INSTR_ASSET',
              },
              {
                // A dimension the scheme does not cover.
                id: 'TABLE_IDENTIFIER',
                position: 2,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_NA(1.0).TABLE_IDENTIFIER',
              },
            ],
            timeDimensions: [
              {
                id: 'TIME_PERIOD',
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_NA(1.0).TIME_PERIOD',
              },
            ],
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
        id: 'CS_NA',
        concepts: [
          { id: 'FREQ', name: { en: 'Frequency of observation' } },
          { id: 'INSTR_ASSET', name: 'Financial instruments and non-financial assets' },
          { id: 'TIME_PERIOD', name: 'Time period' },
        ],
      },
    ],
  },
};

/** The datastructure route, which a ref reaches only when its dataflow's reference carries no datastructure. */
const DSD_URL = 'https://fake.oecd.test/datastructure/OECD.SDD.NAD/DSD_NAMAIN1';
/** The dataflow reference route, where every ref starts. */
const NAMAIN_REFERENCE_URL =
  'https://fake.oecd.test/dataflow/OECD.SDD.NAD/DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD?references=datastructure';
/** Every fixture URN above references `CS_NA(1.0)`, and that version is what gets addressed. */
const SCHEME_URL = 'https://fake.oecd.test/conceptscheme/OECD.SDD.NAD/CS_NA/1.0';
const NAMAIN_FLOW_REF = 'OECD.SDD.NAD,DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD';

describe('OecdStructureService.fetchDataStructure — dimension names', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  onPinnedClock();

  it('names each dimension from the concept scheme instead of echoing the id', async () => {
    http.route(
      { match: NAMAIN_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(dsd.dimensions[0]).toMatchObject({ id: 'FREQ', name: 'Frequency of observation' });
    expect(dsd.dimensions[1]).toMatchObject({
      id: 'INSTR_ASSET',
      name: 'Financial instruments and non-financial assets',
    });
    expect(dsd.timeDimension).toMatchObject({ id: 'TIME_PERIOD', name: 'Time period' });
  });

  it('leaves a dimension the scheme omits on its id', async () => {
    http.route(
      { match: NAMAIN_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(dsd.dimensions[2]).toMatchObject({
      id: 'TABLE_IDENTIFIER',
      name: 'TABLE_IDENTIFIER',
    });
  });

  it('fetches one scheme for the whole datastructure', async () => {
    http.route(
      { match: NAMAIN_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    await svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(http.calls.filter((c) => c.request.url === SCHEME_URL)).toHaveLength(1);
  });

  it('addresses the scheme version the conceptIdentity URN names', async () => {
    const unversioned = 'https://fake.oecd.test/conceptscheme/OECD.SDD.NAD/CS_NA';
    http.route(
      { match: NAMAIN_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
      // The root's latest, which the URN did not ask for.
      { match: unversioned, respond: () => Response.json({ data: { conceptSchemes: [] } }) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(dsd.dimensions[0]).toMatchObject({ id: 'FREQ', name: 'Frequency of observation' });
    expect(http.calls.map((c) => c.request.url)).not.toContain(unversioned);
  });

  it('falls back to the latest scheme when the pinned version is gone', async () => {
    const unversioned = 'https://fake.oecd.test/conceptscheme/OECD.SDD.NAD/CS_NA';
    http.route(
      { match: NAMAIN_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      {
        match: SCHEME_URL,
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
      { match: unversioned, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(dsd.dimensions[0]).toMatchObject({ id: 'FREQ', name: 'Frequency of observation' });
  });

  it('still returns the datastructure when the concept scheme is unreachable', async () => {
    http.route(
      { match: NAMAIN_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => new Response('upstream boom', { status: 503 }) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const { elapsedMs, value: dsd } = await onFakeTime(() =>
      svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF),
    );

    expect(dsd?.dimensions.map((d) => d.name)).toEqual(['FREQ', 'INSTR_ASSET', 'TABLE_IDENTIFIER']);
    expect(dsd?.timeDimension).toMatchObject({ name: 'TIME_PERIOD' });
    // The scheme gets its full ladder, and an outage earns no unversioned read.
    expect(http.calls.map((c) => c.request.url)).toEqual([
      NAMAIN_REFERENCE_URL,
      SCHEME_URL,
      SCHEME_URL,
      SCHEME_URL,
    ]);
    expect(elapsedMs).toBe(3_000);
  });

  it('degrades without a request when conceptIdentity is absent or unparseable', async () => {
    const noConcepts = {
      data: {
        dataStructures: [
          {
            id: 'DSD_NAMAIN1',
            annotations: [],
            dataStructureComponents: {
              dimensionList: {
                dimensions: [
                  { id: 'FREQ', position: 0 },
                  { id: 'REF_AREA', position: 1, conceptIdentity: 'not-a-urn' },
                  { id: 'MEASURE', position: 2, conceptIdentity: 42 },
                  {
                    // Versionless URN: nothing separates the scheme id from the concept id.
                    id: 'SECTOR',
                    position: 3,
                    conceptIdentity:
                      'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_NA.SECTOR',
                  },
                ],
                timeDimensions: [{ id: 'TIME_PERIOD' }],
              },
            },
          },
        ],
      },
    };
    http.route({ match: NAMAIN_REFERENCE_URL, respond: () => Response.json(noConcepts) });

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(dsd.dimensions.map((d) => d.name)).toEqual(['FREQ', 'REF_AREA', 'MEASURE', 'SECTOR']);
    // No conceptIdentity to follow means no second request is issued at all.
    expect(http.calls).toHaveLength(1);
  });
});

// ── The dataflow decides ──────────────────────────────────────────────────────

/** A datastructure response carrying one revision of a datastructure, dimensions in the order given. */
function datastructureResponse(id: string, version: string, dimensionIds: string[]): unknown {
  return {
    data: {
      dataStructures: [
        {
          id,
          version,
          dataStructureComponents: {
            dimensionList: {
              dimensions: dimensionIds.map((dimId, position) => ({ id: dimId, position })),
              timeDimensions: [{ id: 'TIME_PERIOD' }],
            },
          },
        },
      ],
    },
  };
}

describe('OecdStructureService.fetchDataStructure — the dataflow decides', () => {
  const http = createFetchMock();
  const svc = (): OecdStructureService => new OecdStructureService('https://fake.oecd.test');

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  onPinnedClock();

  it('reports a dataflow OECD does not publish as not found after one request, though its datastructure exists', async () => {
    // `DF_IALFS_UNE_M` is real; the doubled `M` is not. The datastructure route
    // answers for any id behind `DSD_LFS@`, so it must never be asked.
    http.route(
      {
        match:
          'https://fake.oecd.test/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_MM?references=datastructure',
        respond: noResultsFound,
      },
      {
        match: 'https://fake.oecd.test/datastructure/OECD.SDD.TPS/DSD_LFS',
        respond: () => Response.json(datastructureResponse('DSD_LFS', '1.0', ['REF_AREA', 'AGE'])),
      },
    );

    const error = await svc()
      .fetchDataStructure(budget(), 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_MM')
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.NotFound });
    expect(isDataflowNotFound(error as Error)).toBe(true);
    expect(http.calls.map((c) => c.request.url)).toEqual([
      'https://fake.oecd.test/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_MM?references=datastructure',
    ]);
  });

  it('describes the datastructure revision the dataflow references, not the latest one', async () => {
    // `DF_UOE_FIN_NATURE` references `DSD_EAG_UOE_FIN` 1.0; the datastructure's
    // own route answers with 3.2, which reorders the key and adds `Q_SHEET`.
    http.route(
      {
        match:
          'https://fake.oecd.test/dataflow/OECD.EDU.IMEP/DSD_EAG_UOE_FIN@DF_UOE_FIN_NATURE?references=datastructure',
        respond: () =>
          Response.json(
            datastructureResponse('DSD_EAG_UOE_FIN', '1.0', [
              'MEASURE',
              'REF_AREA',
              'EDUCATION_LEV',
              'EXP_SOURCE',
              'EXP_DESTINATION',
              'EXPENDITURE_TYPE',
              'PRICE_BASE',
              'UNIT_MEASURE',
            ]),
          ),
      },
      {
        match: 'https://fake.oecd.test/datastructure/OECD.EDU.IMEP/DSD_EAG_UOE_FIN',
        respond: () =>
          Response.json(
            datastructureResponse('DSD_EAG_UOE_FIN', '3.2', [
              'REF_AREA',
              'MEASURE',
              'EDUCATION_LEV',
              'EXP_SOURCE',
              'EXP_DESTINATION',
              'EXPENDITURE_TYPE',
              'PRICE_BASE',
              'UNIT_MEASURE',
              'Q_SHEET',
            ]),
          ),
      },
    );

    const dsd = await svc().fetchDataStructure(
      budget(),
      'OECD.EDU.IMEP,DSD_EAG_UOE_FIN@DF_UOE_FIN_NATURE',
    );

    expect(dsd.dimensions).toHaveLength(8);
    expect(dsd.dimensions[0]).toMatchObject({ id: 'MEASURE', position: 1 });
    expect(dsd.dimensions.map((d) => d.id)).not.toContain('Q_SHEET');
    expect(dsd.timeDimension).toMatchObject({ position: 9 });
    expect(http.calls).toHaveLength(1);
  });

  it('spends one structure request on a ref that resolves — the dataflow reference, no datastructure route', async () => {
    http.route(
      { match: NAMAIN_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const dsd = await svc().fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(http.calls.map((c) => c.request.url)).toEqual([NAMAIN_REFERENCE_URL, SCHEME_URL]);
    expect(dsd).toMatchObject({
      dataRoot: 'https://fake.oecd.test',
      serviceRoot: 'https://fake.oecd.test',
    });
  });

  it('resolves a ref whose prefix names no datastructure with that same one request', async () => {
    // OECD publishes combined ids whose `@`-prefix is not the datastructure;
    // the dataflow's reference names the real one.
    const reference =
      'https://fake.oecd.test/dataflow/OECD.CFE.EDS/DSD_REG_LAB@DF_RATES?references=datastructure';
    http.route(
      { match: reference, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const dsd = await svc().fetchDataStructure(budget(), 'OECD.CFE.EDS,DSD_REG_LAB@DF_RATES');

    // The response names the datastructure the ref prefix got wrong.
    expect(dsd.dsdId).toBe('DSD_NAMAIN1');
    expect(dsd.dimensions).toHaveLength(3);
    expect(http.calls.map((c) => c.request.url)).toEqual([reference, SCHEME_URL]);
  });

  it.each<{
    answer: () => Response;
    code: JsonRpcErrorCode;
    elapsedMs: number;
    requests: number;
    upstream: string;
  }>([
    {
      upstream: 'an outage',
      answer: () => new Response('boom', { status: 503 }),
      code: JsonRpcErrorCode.ServiceUnavailable,
      // Three attempts, the 1 s and 2 s backoffs between them.
      elapsedMs: 3_000,
      requests: 3,
    },
    {
      upstream: 'a throttle',
      answer: () => new Response('slow down', { status: 429, headers: { 'retry-after': '99999' } }),
      code: JsonRpcErrorCode.RateLimited,
      elapsedMs: 0,
      requests: 1,
    },
  ])(
    'reports $upstream on the dataflow reference as itself, without trying the datastructure route',
    async ({ answer, code, elapsedMs, requests }) => {
      http.route(
        { match: NAMAIN_REFERENCE_URL, respond: answer },
        // A route that would answer, so falling through to it would succeed.
        { match: DSD_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      );

      const settled = await onFakeTime(() => svc().fetchDataStructure(budget(), NAMAIN_FLOW_REF));

      expect(settled.error).toMatchObject({ code });
      expect(isDataflowNotFound(settled.error as Error)).toBe(false);
      expect(http.calls).toHaveLength(requests);
      expect(http.calls.every((c) => c.request.url === NAMAIN_REFERENCE_URL)).toBe(true);
      expect(settled.elapsedMs).toBe(elapsedMs);
    },
  );

  it('tries the datastructure route when the dataflow’s reference carries no datastructure', async () => {
    http.route(
      {
        match: NAMAIN_REFERENCE_URL,
        respond: () => Response.json({ data: { dataStructures: [] } }),
      },
      { match: DSD_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const dsd = await svc().fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(dsd.dimensions).toHaveLength(3);
    expect(dsd.serviceRoot).toBe('https://fake.oecd.test');
    expect(dsd.dataRoot).toBe('https://fake.oecd.test');
    expect(http.calls.map((c) => c.request.url)).toEqual([
      NAMAIN_REFERENCE_URL,
      DSD_URL,
      SCHEME_URL,
    ]);
  });

  it('reports not-found when neither route carries a datastructure and nothing is delegated', async () => {
    http.route(
      {
        match: NAMAIN_REFERENCE_URL,
        respond: () => Response.json({ data: { dataStructures: [] } }),
      },
      {
        match: DSD_URL,
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
    );

    const error = await svc()
      .fetchDataStructure(budget(), NAMAIN_FLOW_REF)
      .catch((e: Error) => e);

    expect(isDataflowNotFound(error as Error)).toBe(true);
    expect(http.calls).toHaveLength(2);
  });

  it('resolves a bare flow ref through the dataflow entry that carries its datastructure', async () => {
    http.route(
      {
        match:
          'https://fake.oecd.test/dataflow/OECD.TAD.ARP/DF_AEI2024_DASHBOARD?references=datastructure',
        respond: () => Response.json(NAMELESS_DSD_RESPONSE),
      },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), 'OECD.TAD.ARP,DF_AEI2024_DASHBOARD');

    expect(dsd.dimensions).toHaveLength(3);
    expect(dsd.dimensions[0]).toMatchObject({ id: 'FREQ', name: 'Frequency of observation' });
    // The response names the datastructure the bare reference could not.
    expect(dsd.dsdId).toBe('DSD_NAMAIN1');
  });
});

// ── Externally referenced dataflows ───────────────────────────────────────────

/**
 * Part of the catalog is published as a pointer: `isExternalReference: true`,
 * no `structure` URN, an empty `dataStructures`, and a `links[]` entry naming
 * the OECD service root that owns the definition.
 */
function delegatingDataflow(href: string): unknown {
  return {
    data: {
      dataStructures: [],
      dataflows: [
        {
          agencyID: 'OECD.STI.PIE',
          id: 'DSD_TIVA_MAINLV@DF_MAINLV',
          isExternalReference: true,
          links: [{ rel: 'external', href }],
        },
      ],
    },
  };
}

const EXT_FLOW_REF = 'OECD.STI.PIE,DSD_TIVA_MAINLV@DF_MAINLV';
const EXT_DIRECT_URL = 'https://fake.oecd.test/datastructure/OECD.STI.PIE/DSD_TIVA_MAINLV';
const EXT_DATAFLOW_URL =
  'https://fake.oecd.test/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV?references=datastructure';
const DELEGATED_HREF =
  'https://fake.oecd.test/sti-public/rest/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV/1.1';
const DELEGATED_DIRECT_URL =
  'https://fake.oecd.test/sti-public/rest/datastructure/OECD.STI.PIE/DSD_TIVA_MAINLV';
const DELEGATED_REFERENCE_URL =
  'https://fake.oecd.test/sti-public/rest/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV?references=datastructure';
const DELEGATED_SCHEME_URL =
  'https://fake.oecd.test/sti-public/rest/conceptscheme/OECD.SDD.NAD/CS_NA/1.0';

describe('OecdStructureService.fetchDataStructure — delegated service roots', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  /**
   * Routes for the two configured-root requests a delegating entry always
   * makes: the dataflow answers with the pointer, and the direct datastructure
   * 404s.
   */
  function routeDelegation(href: string): void {
    http.route(
      {
        match: EXT_DIRECT_URL,
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
      { match: EXT_DATAFLOW_URL, respond: () => Response.json(delegatingDataflow(href)) },
    );
  }

  /**
   * A permissive last route that answers anything the service still decides to
   * fetch with a usable datastructure. Following a rejected href would
   * therefore *succeed*, so a test that ends in not-found proves the request
   * was never issued rather than merely that it failed.
   */
  function routeAnythingElse(): void {
    http.route({ match: () => true, respond: () => Response.json(NAMELESS_DSD_RESPONSE) });
  }

  it('resolves the datastructure on the root the entry delegates to', async () => {
    routeDelegation(DELEGATED_HREF);
    http.route(
      { match: DELEGATED_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: DELEGATED_SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), EXT_FLOW_REF);

    expect(dsd.dimensions).toHaveLength(3);
    expect(dsd.dsdId).toBe('DSD_NAMAIN1');
    expect(dsd.serviceRoot).toBe('https://fake.oecd.test/sti-public/rest');
    expect(dsd.dataRoot).toBe('https://fake.oecd.test/sti-public/rest');
  });

  it('resolves an older edition on the owning root when the public root does not list it', async () => {
    const exactPublic = EXT_DATAFLOW_URL.replace('?', '/1.0?');
    const exactDelegated = DELEGATED_REFERENCE_URL.replace('?', '/1.0?');
    http.route(
      { match: exactPublic, respond: noResultsFound },
      { match: EXT_DATAFLOW_URL, respond: () => Response.json(delegatingDataflow(DELEGATED_HREF)) },
      {
        match: exactDelegated,
        respond: () =>
          Response.json({
            data: {
              ...NAMELESS_DSD_RESPONSE.data,
              dataflows: [
                { agencyID: 'OECD.STI.PIE', id: 'DSD_TIVA_MAINLV@DF_MAINLV', version: '1.0' },
              ],
            },
          }),
      },
      { match: DELEGATED_SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), EXT_FLOW_REF, '1.0');
    expect(dsd).toMatchObject({
      version: '1.0',
      dataRoot: 'https://fake.oecd.test/sti-public/rest',
    });
    expect(http.calls.map((c) => c.request.url)).toEqual([
      exactPublic,
      EXT_DATAFLOW_URL,
      exactDelegated,
      DELEGATED_SCHEME_URL,
    ]);
  });

  it('rejects a DSD revision that contradicts the exact edition’s structure reference', async () => {
    const dsd = NAMELESS_DSD_RESPONSE.data.dataStructures[0]!;
    const flow = {
      agencyID: 'OECD.STI.PIE',
      id: 'DSD_TIVA_MAINLV@DF_MAINLV',
      version: '1.1',
      structure:
        'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.SDD.NAD:DSD_NAMAIN1(2.9)',
    };
    http.route(
      {
        match: EXT_DATAFLOW_URL.replace('?', '/1.1?'),
        respond: () =>
          Response.json({
            data: {
              dataflows: [flow],
              dataStructures: [{ ...dsd, agencyID: 'OECD.SDD.NAD', version: '1.0' }],
            },
          }),
      },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );
    const error = await new OecdStructureService('https://fake.oecd.test')
      .fetchDataStructure(budget(), EXT_FLOW_REF, '1.1')
      .catch((err: unknown) => err);
    expect(upstreamRefusal(error)).toMatchObject({ reason: 'upstream_unreadable' });
    expect(http.calls).toHaveLength(1);
  });

  it('selects the referenced DSD away from the first entry, independently of the flow edition', async () => {
    const dsd = NAMELESS_DSD_RESPONSE.data.dataStructures[0]!;
    const flow = {
      version: '1.1',
      structure:
        'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.SDD.NAD:DSD_NAMAIN1(2.9)',
    };
    http.route(
      {
        match: EXT_DATAFLOW_URL.replace('?', '/1.1?'),
        respond: () =>
          Response.json({
            data: {
              dataflows: [flow],
              dataStructures: [
                { ...dsd, id: 'DSD_WRONG', agencyID: 'OECD.SDD.NAD', version: '2.9' },
                { ...dsd, agencyID: 'OTHER.AGENCY', version: '2.9' },
                { ...dsd, agencyID: 'OECD.SDD.NAD', version: '2.9' },
              ],
            },
          }),
      },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );
    const structure = await new OecdStructureService('https://fake.oecd.test').fetchDataStructure(
      budget(),
      EXT_FLOW_REF,
      '1.1',
    );
    expect(structure).toMatchObject({ version: '1.1', dsdId: 'DSD_NAMAIN1' });
  });

  it('reads dimension names from the delegating root, not the configured one', async () => {
    routeDelegation(DELEGATED_HREF);
    http.route(
      { match: DELEGATED_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: DELEGATED_SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
      // The configured root mirrors an older revision under the same id.
      { match: SCHEME_URL, respond: () => Response.json({ data: { conceptSchemes: [] } }) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), EXT_FLOW_REF);

    expect(dsd.dimensions[0]).toMatchObject({ id: 'FREQ', name: 'Frequency of observation' });
    expect(http.calls.map((c) => c.request.url)).not.toContain(SCHEME_URL);
  });

  it('reads the delegating root the way it reads the configured one — the dataflow’s reference first', async () => {
    routeDelegation(DELEGATED_HREF);
    http.route(
      { match: DELEGATED_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: DELEGATED_SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    await svc.fetchDataStructure(budget(), EXT_FLOW_REF);

    expect(http.calls.map((c) => c.request.url)).toEqual([
      EXT_DATAFLOW_URL,
      EXT_DIRECT_URL,
      DELEGATED_REFERENCE_URL,
      DELEGATED_SCHEME_URL,
    ]);
  });

  it('never issues a request to a host the delegation names but the base URL does not', async () => {
    routeDelegation(
      'https://attacker.example/sti-public/rest/dataflow/OECD.STI.PIE/DSD_A@DF_B/1.0',
    );
    routeAnythingElse();

    const svc = new OecdStructureService('https://fake.oecd.test');
    const error = await svc.fetchDataStructure(budget(), EXT_FLOW_REF).catch((e: Error) => e);

    // Nothing reached the named host, and nothing reached anything else either.
    expect(http.calls.map((c) => new URL(c.request.url).host)).toEqual([
      'fake.oecd.test',
      'fake.oecd.test',
    ]);
    expect(isDataflowNotFound(error as Error)).toBe(true);
  });

  it('never issues a request for a delegation over plaintext', async () => {
    routeDelegation('http://fake.oecd.test/sti-public/rest/dataflow/OECD.STI.PIE/DSD_A@DF_B/1.0');
    routeAnythingElse();

    const svc = new OecdStructureService('https://fake.oecd.test');
    const error = await svc.fetchDataStructure(budget(), EXT_FLOW_REF).catch((e: Error) => e);

    expect(http.calls.map((c) => c.request.url)).toEqual([EXT_DATAFLOW_URL, EXT_DIRECT_URL]);
    expect(isDataflowNotFound(error as Error)).toBe(true);
  });

  it('reports not-found for a delegating entry that names no usable root', async () => {
    http.route(
      {
        match: EXT_DIRECT_URL,
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
      {
        match: EXT_DATAFLOW_URL,
        respond: () =>
          Response.json({
            data: {
              dataStructures: [],
              dataflows: [{ agencyID: 'OECD.STI.PIE', isExternalReference: true, links: [] }],
            },
          }),
      },
    );
    routeAnythingElse();

    const svc = new OecdStructureService('https://fake.oecd.test');
    const error = await svc.fetchDataStructure(budget(), EXT_FLOW_REF).catch((e: Error) => e);

    expect(isDataflowNotFound(error as Error)).toBe(true);
    expect(http.calls).toHaveLength(2);
  });

  it('leaves an entry the direct route resolves on the configured root, its data on the root it delegates to', async () => {
    // The delegated refs whose datastructure the public catalog does hold must
    // not start taking the longer path just because they carry an external link.
    http.route(
      { match: EXT_DATAFLOW_URL, respond: () => Response.json(delegatingDataflow(DELEGATED_HREF)) },
      { match: EXT_DIRECT_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
    );
    routeAnythingElse();

    const svc = new OecdStructureService('https://fake.oecd.test');
    const dsd = await svc.fetchDataStructure(budget(), EXT_FLOW_REF);

    expect(dsd.serviceRoot).toBe('https://fake.oecd.test');
    expect(dsd.dataRoot).toBe('https://fake.oecd.test/sti-public/rest');
    expect(http.calls.map((c) => c.request.url)).toEqual([
      EXT_DATAFLOW_URL,
      EXT_DIRECT_URL,
      SCHEME_URL,
    ]);
  });

  it.each<{ reference: () => Response; root: string }>([
    {
      root: 'answers 404 there',
      reference: () => new Response('Could not find requested structures', { status: 404 }),
    },
    {
      root: 'carries no datastructure there',
      reference: () => Response.json({ data: { dataStructures: [] } }),
    },
  ])(
    'falls back to the datastructure route on the delegating root when the dataflow’s reference $root',
    async ({ reference }) => {
      routeDelegation(DELEGATED_HREF);
      http.route(
        { match: DELEGATED_REFERENCE_URL, respond: reference },
        { match: DELEGATED_DIRECT_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
        { match: DELEGATED_SCHEME_URL, respond: () => Response.json(CONCEPT_SCHEME_RESPONSE) },
      );

      const svc = new OecdStructureService('https://fake.oecd.test');
      const dsd = await svc.fetchDataStructure(budget(), EXT_FLOW_REF);

      expect(dsd.dimensions).toHaveLength(3);
      expect(dsd.serviceRoot).toBe('https://fake.oecd.test/sti-public/rest');
      expect(dsd.dataRoot).toBe('https://fake.oecd.test/sti-public/rest');
      expect(http.calls.map((c) => c.request.url)).toEqual([
        EXT_DATAFLOW_URL,
        EXT_DIRECT_URL,
        DELEGATED_REFERENCE_URL,
        DELEGATED_DIRECT_URL,
        DELEGATED_SCHEME_URL,
      ]);
    },
  );

  it('reports not-found when neither route on the delegating root carries the datastructure', async () => {
    routeDelegation(DELEGATED_HREF);
    http.route(
      {
        match: DELEGATED_REFERENCE_URL,
        respond: () => Response.json({ data: { dataStructures: [] } }),
      },
      {
        match: DELEGATED_DIRECT_URL,
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const error = await svc.fetchDataStructure(budget(), EXT_FLOW_REF).catch((e: Error) => e);

    expect(isDataflowNotFound(error as Error)).toBe(true);
    expect(http.calls).toHaveLength(4);
  });
});

// ── fetchExternalServiceRoot ──────────────────────────────────────────────────

describe('fetchExternalServiceRoot', () => {
  const http = createFetchMock();
  const CATALOG_URL = 'https://fake.oecd.test/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV';

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('reads the delegating root off the catalog entry', async () => {
    http.route({
      match: CATALOG_URL,
      respond: () => Response.json(delegatingDataflow(DELEGATED_HREF)),
    });

    await expect(
      fetchExternalServiceRoot(budget(), 'https://fake.oecd.test', EXT_FLOW_REF),
    ).resolves.toBe('https://fake.oecd.test/sti-public/rest');
  });

  it('resolves nothing rather than raising when the catalog lookup fails', async () => {
    // The caller is already holding a real failure to report; this one must not
    // replace it.
    http.route({ match: CATALOG_URL, respond: () => new Response('boom', { status: 503 }) });

    await expect(
      fetchExternalServiceRoot(budget(), 'https://fake.oecd.test', EXT_FLOW_REF),
    ).resolves.toBeUndefined();
  });

  it('resolves nothing for a catalog entry whose links field is mistyped', async () => {
    // An unreadable entry is one more failed lookup, and the caller's own
    // failure is still the one to report.
    http.route({
      match: CATALOG_URL,
      respond: () =>
        Response.json({ data: { dataflows: [{ agencyID: 'OECD.STI.PIE', links: {} }] } }),
    });

    await expect(
      fetchExternalServiceRoot(budget(), 'https://fake.oecd.test', EXT_FLOW_REF),
    ).resolves.toBeUndefined();
    expect(http.calls).toHaveLength(1);
  });

  it('resolves nothing for a flow ref that does not parse, without a request', async () => {
    await expect(
      fetchExternalServiceRoot(budget(), 'https://fake.oecd.test', 'OECD.STI.PIE,..'),
    ).resolves.toBeUndefined();
    expect(http.calls).toHaveLength(0);
  });
});

// ── Answers OECD sent that cannot be read ─────────────────────────────────────

/** Valid JSON with a field of the wrong type: `dimensions` is a map where SDMX puts a list. */
const MISTYPED_DIMENSIONS_RESPONSE = {
  data: {
    dataStructures: [
      { id: 'DSD_NAMAIN1', dataStructureComponents: { dimensionList: { dimensions: {} } } },
    ],
  },
};

describe('OecdStructureService — answers it cannot read', () => {
  const http = createFetchMock();
  const svc = new OecdStructureService('https://fake.oecd.test');

  /** A dataflow reference carrying no datastructure, which sends the read on to the datastructure route. */
  const referenceWithoutStructure: FetchMockRoute = {
    match: NAMAIN_REFERENCE_URL,
    respond: () => Response.json({ data: { dataStructures: [] } }),
  };

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  /** One place a structure read decodes OECD's JSON, and the requests that reach it. */
  interface DecodeSite {
    call: () => Promise<unknown>;
    requests: number;
    routes: FetchMockRoute[];
    site: string;
  }

  it.each<DecodeSite>([
    {
      site: 'the dataflow catalog',
      routes: [
        {
          match: 'https://fake.oecd.test/dataflow',
          respond: () => Response.json({ data: { dataflows: {} } }),
        },
      ],
      call: () => svc.fetchDataflows(budget()),
      requests: 1,
    },
    {
      site: 'the dataflow reference route',
      routes: [
        { match: NAMAIN_REFERENCE_URL, respond: () => Response.json(MISTYPED_DIMENSIONS_RESPONSE) },
      ],
      call: () => svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF),
      requests: 1,
    },
    {
      site: 'the direct datastructure route',
      routes: [
        referenceWithoutStructure,
        { match: DSD_URL, respond: () => Response.json(MISTYPED_DIMENSIONS_RESPONSE) },
      ],
      call: () => svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF),
      requests: 2,
    },
    {
      site: 'the delegation links of the dataflow reference route',
      routes: [
        {
          match: NAMAIN_REFERENCE_URL,
          respond: () =>
            Response.json({
              data: { dataStructures: [], dataflows: [{ agencyID: 'OECD.SDD.NAD', links: {} }] },
            }),
        },
      ],
      call: () => svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF),
      requests: 1,
    },
    {
      site: 'an unversioned codelist',
      routes: [
        {
          match: 'https://fake.oecd.test/codelist/OECD/CL_FREQ',
          respond: () => Response.json({ data: { codelists: [{ codes: {} }] } }),
        },
      ],
      call: () => svc.fetchCodelist(budget(), 'OECD', 'CL_FREQ'),
      requests: 1,
    },
    {
      site: 'a pinned codelist',
      routes: [
        {
          match: 'https://fake.oecd.test/codelist/OECD/CL_FREQ/1.0',
          respond: () => Response.json({ data: { codelists: [{ codes: {} }] } }),
        },
      ],
      call: () => svc.fetchCodelist(budget(), 'OECD', 'CL_FREQ', undefined, '1.0'),
      requests: 1,
    },
    {
      site: 'the agency scheme',
      routes: [
        {
          match: 'https://fake.oecd.test/agencyscheme/OECD',
          respond: () => Response.json({ data: { agencySchemes: [{ agencies: {} }] } }),
        },
      ],
      call: () => svc.fetchDirectorates(budget()),
      requests: 1,
    },
  ])(
    'reports JSON with a mistyped field from $site as unreadable',
    async ({ call, requests, routes }) => {
      http.route(...routes);

      const error = await call().catch((e: unknown) => e);

      // Not the outage a retry could clear: the same request returns the same bytes.
      expect(http.calls).toHaveLength(requests);
      expect(error).toMatchObject({ code: JsonRpcErrorCode.SerializationError });
      // The read that failed, then what was wrong with what it read.
      expect(upstreamRefusal(error)).toEqual({
        message: expect.stringMatching(
          /^Failed to fetch .+: OECD answered with JSON whose fields do not have the SDMX shape$/,
        ),
        reason: 'upstream_unreadable',
      });
    },
  );

  it('keeps the status and OECD’s text on a 422 a structure endpoint answers', async () => {
    http.route({
      match: 'https://fake.oecd.test/dataflow/OECD.ELS',
      respond: () => new Response('Semantic Error - unsupported parameter detail', { status: 422 }),
    });

    const error = await svc.fetchDataflows(budget(), 'OECD.ELS').catch((e: unknown) => e);

    expect(http.calls).toHaveLength(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { status: 422 },
      message: 'Failed to fetch OECD dataflows for agency OECD.ELS',
    });
    // OECD's refusal, which the tools report with its status and wording.
    expect(upstreamRefusal(error)).toEqual({
      message:
        'Failed to fetch OECD dataflows for agency OECD.ELS — OECD answered HTTP 422: Semantic Error - unsupported parameter detail',
      reason: 'upstream_error',
    });
  });

  it('refuses a codelist identifier outside the SDMX character set as unreadable, without a request', async () => {
    const error = await svc.fetchCodelist(budget(), 'OECD', 'CL/../X').catch((e: unknown) => e);

    expect(http.calls).toHaveLength(0);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      message: 'OECD named a codelist identifier outside the SDMX character set: OECD/CL/../X',
    });
  });

  it('leaves dimensions on their ids when a concept URN names a scheme outside the SDMX character set', async () => {
    const outOfCharset = JSON.parse(
      JSON.stringify(NAMELESS_DSD_RESPONSE).replaceAll(':CS_NA(', ':CS/NA('),
    ) as unknown;
    http.route({ match: NAMAIN_REFERENCE_URL, respond: () => Response.json(outOfCharset) });

    const dsd = await svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(dsd.dimensions.map((d) => d.name)).toEqual(['FREQ', 'INSTR_ASSET', 'TABLE_IDENTIFIER']);
    expect(http.calls.map((c) => c.request.url)).toEqual([NAMAIN_REFERENCE_URL]);
  });

  it('leaves dimensions on their ids when the concept scheme has a mistyped field', async () => {
    http.route(
      { match: NAMAIN_REFERENCE_URL, respond: () => Response.json(NAMELESS_DSD_RESPONSE) },
      {
        match: SCHEME_URL,
        respond: () => Response.json({ data: { conceptSchemes: [{ id: 'CS_NA', concepts: {} }] } }),
      },
    );

    const dsd = await svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF);

    expect(dsd.dimensions.map((d) => d.name)).toEqual(['FREQ', 'INSTR_ASSET', 'TABLE_IDENTIFIER']);
    // Unreadable is not missing: the unversioned scheme is not asked for.
    expect(http.calls.map((c) => c.request.url)).toEqual([NAMAIN_REFERENCE_URL, SCHEME_URL]);
  });
});

// ── One upstream budget per call ──────────────────────────────────────────────

/**
 * Every structure read of one call spends one budget, on fake time.
 * `OECD_TIMEOUT_MS` stays at its 30 s default, below the 50 s budget, so no
 * request timeout can end a case before the budget does, and the backoff jitter
 * is pinned so each ladder's timing is exact.
 */
describe('OecdStructureService — one upstream budget per call', () => {
  const http = createFetchMock();
  const config = getServerConfig();
  const configuredTimeoutMs = config.timeoutMs;
  const svc = new OecdStructureService('https://fake.oecd.test');
  const LOOKUP_URL = 'https://fake.oecd.test/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV';

  beforeEach(() => {
    http.reset();
    http.install();
    config.timeoutMs = 30_000;
  });

  afterEach(() => {
    config.timeoutMs = configuredTimeoutMs;
    http.restore();
  });

  onPinnedClock();

  it('waits before retrying a throttled request that asks to retry immediately', async () => {
    // OECD answers a throttled request with `Retry-After: 0`. Taken at face
    // value the retry lands within a millisecond and is refused again, so the
    // attempt is spent before the seconds-long throttle window can clear.
    http.route(
      {
        match: 'https://fake.oecd.test/dataflow',
        once: true,
        respond: () =>
          new Response('You have exceeded the number of requests currently permitted', {
            status: 429,
            headers: { 'retry-after': '0' },
          }),
      },
      {
        match: 'https://fake.oecd.test/dataflow',
        respond: () => Response.json(MOCK_DATAFLOWS_RESPONSE),
      },
    );

    const { elapsedMs, value } = await onFakeTime(() => svc.fetchDataflows(budget()));

    expect(http.calls).toHaveLength(2);
    expect(value).toHaveLength(3);
    // The first backoff step, 1 s at the pinned jitter — not the zero the header asked for.
    expect(elapsedMs).toBe(1000);
  });

  it('returns the datastructure on its ids when the budget runs out during the concept scheme', async () => {
    http.route(
      {
        match: NAMAIN_REFERENCE_URL,
        respond: (request) =>
          answerAfter(25_000, request, () => Response.json(NAMELESS_DSD_RESPONSE)),
      },
      { match: SCHEME_URL, respond: stall },
    );

    const { elapsedMs, value } = await onFakeTime(() =>
      svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF),
    );

    // One 25 s attempt at the scheme, not three of 30 s.
    expect(http.calls.map((c) => c.request.url)).toEqual([NAMAIN_REFERENCE_URL, SCHEME_URL]);
    expect(elapsedMs).toBe(50_000);
    expect(value?.dimensions.map((d) => d.name)).toEqual([
      'FREQ',
      'INSTR_ASSET',
      'TABLE_IDENTIFIER',
    ]);
  });

  it('gives the datastructure route only what the dataflow reference left of the budget', async () => {
    http.route(
      {
        match: NAMAIN_REFERENCE_URL,
        respond: (request) =>
          answerAfter(25_000, request, () => Response.json({ data: { dataStructures: [] } })),
      },
      { match: DSD_URL, respond: stall },
    );

    const { elapsedMs, error } = await onFakeTime(() =>
      svc.fetchDataStructure(budget(), NAMAIN_FLOW_REF),
    );

    expect(http.calls.map((c) => c.request.url)).toEqual([NAMAIN_REFERENCE_URL, DSD_URL]);
    expect(elapsedMs).toBe(50_000);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: `Failed to fetch OECD datastructure for ${NAMAIN_FLOW_REF}`,
    });
  });

  it('gives the delegated root only what the two configured-root routes left of the budget', async () => {
    http.route(
      {
        match: EXT_DATAFLOW_URL,
        respond: (request) =>
          answerAfter(25_000, request, () => Response.json(delegatingDataflow(DELEGATED_HREF))),
      },
      {
        match: EXT_DIRECT_URL,
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
      { match: DELEGATED_REFERENCE_URL, respond: stall },
    );

    const { elapsedMs, error } = await onFakeTime(() =>
      svc.fetchDataStructure(budget(), EXT_FLOW_REF),
    );

    expect(http.calls.map((c) => c.request.url)).toEqual([
      EXT_DATAFLOW_URL,
      EXT_DIRECT_URL,
      DELEGATED_REFERENCE_URL,
    ]);
    expect(elapsedMs).toBe(50_000);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: `Failed to fetch OECD datastructure for ${EXT_FLOW_REF}`,
    });
  });

  it('rejects a delegation lookup the budget cut short as the budget’s expiry', async () => {
    http.route({ match: LOOKUP_URL, respond: stall });
    const callBudget = budget();
    // The call has already spent 31 s on the request the lookup follows.
    await vi.advanceTimersByTimeAsync(31_000);

    const { elapsedMs, error } = await onFakeTime(() =>
      fetchExternalServiceRoot(callBudget, 'https://fake.oecd.test', EXT_FLOW_REF),
    );

    expect(http.calls).toHaveLength(1);
    expect(elapsedMs).toBe(19_000);
    expect(error).toMatchObject({ code: JsonRpcErrorCode.Timeout });
    expect(isBudgetExpiry(error)).toBe(true);
  });

  it('resolves nothing when the lookup’s own timeout fires with budget to spare', async () => {
    http.route({ match: LOOKUP_URL, respond: stall });

    const { elapsedMs, error, value } = await onFakeTime(() =>
      fetchExternalServiceRoot(budget(), 'https://fake.oecd.test', EXT_FLOW_REF),
    );

    expect(http.calls).toHaveLength(1);
    expect(elapsedMs).toBe(30_000);
    expect(error).toBeUndefined();
    expect(value).toBeUndefined();
  });
});

// ── The response body ─────────────────────────────────────────────────────────

/**
 * Failures before the body and while it arrives, over a real loopback socket,
 * so each one reaches the boundary in the shape the runtime's own network stack
 * gives it — a deadline cutting a stalled read, a caller abort mid-body, a
 * connection dropped partway through. That proves the classification against
 * what Bun's and Node's `fetch` actually throw, where a fake would prove only
 * what it was written to throw. Every row counts the requests its outcome cost.
 */
describe('OecdStructureService — the response body', () => {
  const config = getServerConfig();
  const configuredTimeoutMs = config.timeoutMs;
  const stubs: BodyStub[] = [];

  /** A fresh stub, stopped after the test. */
  async function stubbed(answer: Parameters<typeof startBodyStub>[0]): Promise<BodyStub> {
    const stub = await startBodyStub(answer);
    stubs.push(stub);
    return stub;
  }

  /** Paths the stub was asked for, without their query strings. */
  function pathsOf(stub: BodyStub): string[] {
    return stub.requests.map((request) => request.path.split('?')[0] ?? '');
  }

  beforeEach(() => {
    // Earlier suites stub `fetch` without putting it back; these need the real one.
    vi.stubGlobal('fetch', realFetch);
    config.timeoutMs = 300;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    config.timeoutMs = configuredTimeoutMs;
    await Promise.all(stubs.splice(0).map((stub) => stub.close()));
  });

  it('keeps the retries on a deadline that fires before the headers', async () => {
    const stub = await stubbed(() => ({ kind: 'no-headers' }));

    const error = await new OecdStructureService(stub.origin)
      .fetchDataflows(budget(), 'OECD.STI.PIE')
      .catch((e: Error) => e);

    expect(stub.requests).toHaveLength(3);
    expect(error).toMatchObject({ code: JsonRpcErrorCode.Timeout });
  }, 15_000);

  it('retries a deadline that fires while the body is arriving', async () => {
    const stub = await stubbed(() => ({ kind: 'stalled-body' }));

    const error = await new OecdStructureService(stub.origin)
      .fetchDataflows(budget(), 'OECD.STI.PIE')
      .catch((e: Error) => e);

    expect(stub.requests).toHaveLength(3);
    expect(stub.requests.every((request) => request.bodyStarted)).toBe(true);
    await Promise.all(stub.requests.map((request) => request.closed));
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: 'Failed to fetch OECD dataflows for agency OECD.STI.PIE',
    });
  }, 15_000);

  it('reports the caller’s abort mid-body as RequestCancelled, and the read it abandoned ends', async () => {
    const stub = await stubbed(() => ({ kind: 'stalled-body' }));
    const caller = new AbortController();
    const restoreFetch = onResponseHeaders(() => caller.abort());

    try {
      const error = await new OecdStructureService(stub.origin)
        .fetchDataflows(budget(caller.signal), 'OECD.STI.PIE')
        .catch((e: Error) => e);

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
        message: 'Failed to fetch OECD dataflows for agency OECD.STI.PIE',
      });
      // Nobody else waited on the read, so it was aborted rather than left
      // running: the socket closes and no further attempt follows.
      await Promise.all(stub.requests.map((request) => request.closed));
      expect(stub.requests).toHaveLength(1);
    } finally {
      restoreFetch();
    }
  });

  it('retries a connection dropped mid-body and reports it as an outage', async () => {
    const stub = await stubbed(() => ({ kind: 'dropped-body' }));

    const error = await new OecdStructureService(stub.origin)
      .fetchDataflows(budget(), 'OECD.STI.PIE')
      .catch((e: Error) => e);

    expect(stub.requests).toHaveLength(3);
    expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
  }, 15_000);

  it('reports a complete body that is not JSON as a SerializationError after one request', async () => {
    const stub = await stubbed(() => ({ body: '<html>Service notice</html>', kind: 'complete' }));

    const error = await new OecdStructureService(stub.origin)
      .fetchDataflows(budget(), 'OECD.STI.PIE')
      .catch((e: Error) => e);

    // Not an outage: the same request returns the same bytes.
    expect(stub.requests).toHaveLength(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      message: 'Failed to fetch OECD dataflows for agency OECD.STI.PIE',
    });
    // The wording the data service's reader gives the same body.
    expect(upstreamRefusal(error)).toEqual({
      message:
        'Failed to fetch OECD dataflows for agency OECD.STI.PIE: OECD answered with a body that is not JSON (declared content type: application/json)',
      reason: 'upstream_unreadable',
    });
  });

  it('rejects a delegation lookup the caller aborted rather than resolving nothing', async () => {
    const stub = await stubbed(() => ({ kind: 'stalled-body' }));
    const caller = new AbortController();
    const restoreFetch = onResponseHeaders(() => caller.abort());

    try {
      const outcome = await fetchExternalServiceRoot(
        budget(caller.signal),
        stub.origin,
        EXT_FLOW_REF,
      ).catch((e: Error) => e);

      expect(pathsOf(stub)).toEqual(['/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV']);
      expect(outcome).toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
        message: expect.stringMatching(/was aborted\.$/),
      });
    } finally {
      restoreFetch();
    }
  });

  it('ends a datastructure read the caller aborted during the dimension names', async () => {
    const stub = await stubbed((path) =>
      path.startsWith('/dataflow/')
        ? { body: JSON.stringify(NAMELESS_DSD_RESPONSE), kind: 'complete' }
        : { kind: 'stalled-body' },
    );
    const caller = new AbortController();
    const restoreFetch = onResponseHeaders((response) => {
      if (new URL(response.url).pathname.startsWith('/conceptscheme/')) caller.abort();
    });

    try {
      const outcome = await new OecdStructureService(stub.origin)
        .fetchDataStructure(budget(caller.signal), NAMAIN_FLOW_REF)
        .catch((e: Error) => e);

      // Not the structure with its dimensions left on their ids: the names
      // are best-effort, the caller's abort is not a name that failed to load.
      expect(pathsOf(stub)).toEqual([
        '/dataflow/OECD.SDD.NAD/DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD',
        '/conceptscheme/OECD.SDD.NAD/CS_NA/1.0',
      ]);
      expect(outcome).toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
        message: expect.stringMatching(/CS_NA version 1\.0$/),
      });
    } finally {
      restoreFetch();
    }
  });
});

// ── The response cache ────────────────────────────────────────────────────────

/** A `200` carrying `body` under the caching headers given, for the answers {@link cacheableJson} does not cover. */
function withCaching(body: unknown, cacheControl: string, age?: string): Response {
  return Response.json(body, {
    headers: { 'cache-control': cacheControl, ...(age === undefined ? {} : { age }) },
  });
}

const CATALOG_URL = 'https://fake.oecd.test/dataflow';
/** An availability read, which OECD marks `public,max-age=7200` rather than the definitions' 86400. */
const AVAILABILITY_URL =
  'https://fake.oecd.test/availableconstraint/OECD.SDD.NAD,DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD,1.0/all/all/all';
const FREQ_CODELIST_URL = 'https://fake.oecd.test/codelist/SDMX/CL_FREQ/2.1';

/** A single-attempt read of {@link AVAILABILITY_URL}, the shape a best-effort lookup takes. */
const AVAILABILITY_READ: StructureRead<unknown> = {
  attempts: 'once',
  decode: (payload) => payload,
  failureMessage: 'Failed to fetch OECD availability',
  url: AVAILABILITY_URL,
};

/**
 * The cache in front of every structure read, at the service seam: each case
 * drives the real `fetchOecd` path through a fetch fake and counts what reached
 * it. Every case builds its own service, as `initStructureService` does, so no
 * entry outlives the case that stored it. On fake time with the backoff jitter
 * pinned, so a ladder of retries and a stalled request settle without a wall
 * clock.
 */
describe('OecdStructureService — the response cache', () => {
  const http = createFetchMock();
  const config = getServerConfig();
  const configuredTimeoutMs = config.timeoutMs;
  const svc = (): OecdStructureService => new OecdStructureService('https://fake.oecd.test');

  beforeEach(() => {
    http.reset();
    http.install();
    config.timeoutMs = 30_000;
  });

  afterEach(() => {
    config.timeoutMs = configuredTimeoutMs;
    http.restore();
  });

  onPinnedClock();

  it('serves a repeat catalog read without a second request', async () => {
    http.route({ match: CATALOG_URL, respond: () => cacheableJson(MOCK_DATAFLOWS_RESPONSE) });
    const service = svc();

    const first = await service.fetchDataflows(budget());
    const second = await service.fetchDataflows(budget());

    expect(http.calls).toHaveLength(1);
    expect(second).toEqual(first);
    expect(second.map((f) => f.flowRef)).toEqual([
      'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_II',
      'ESTAT,DF_SDG_GLC',
    ]);
  });

  it('serves a repeat datastructure, concept scheme, and codelist read without a request', async () => {
    http.route(
      { match: NAMAIN_REFERENCE_URL, respond: () => cacheableJson(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => cacheableJson(CONCEPT_SCHEME_RESPONSE) },
      { match: FREQ_CODELIST_URL, respond: () => cacheableJson(MOCK_CODELIST_RESPONSE) },
    );
    const service = svc();
    /** What `oecd_get_dimension_values` reads for the FREQ dimension. */
    const readFreq = async () => {
      const dsd = await service.fetchDataStructure(budget(), NAMAIN_FLOW_REF);
      const codes = await service.fetchCodelist(
        budget(),
        'SDMX',
        'CL_FREQ',
        dsd.serviceRoot,
        dsd.dimensions[0]?.codelistVersion,
      );
      return { codes, dsd };
    };

    const first = await readFreq();
    const second = await readFreq();

    expect(http.calls.map((c) => c.request.url)).toEqual([
      NAMAIN_REFERENCE_URL,
      SCHEME_URL,
      FREQ_CODELIST_URL,
    ]);
    expect(second).toEqual(first);
    expect(second.dsd.dimensions[0]).toMatchObject({
      id: 'FREQ',
      name: 'Frequency of observation',
    });
    expect(second.codes).toEqual([
      { id: 'A', name: 'Annual' },
      { id: 'Q', name: 'Quarterly' },
    ]);
  });

  it('serves a repeat delegated datastructure the configured root holds without a request, its data root included', async () => {
    http.route(
      { match: EXT_DATAFLOW_URL, respond: () => cacheableJson(delegatingDataflow(DELEGATED_HREF)) },
      { match: EXT_DIRECT_URL, respond: () => cacheableJson(NAMELESS_DSD_RESPONSE) },
      { match: SCHEME_URL, respond: () => cacheableJson(CONCEPT_SCHEME_RESPONSE) },
    );
    const service = svc();

    const first = await service.fetchDataStructure(budget(), EXT_FLOW_REF);
    const second = await service.fetchDataStructure(budget(), EXT_FLOW_REF);

    expect(http.calls.map((c) => c.request.url)).toEqual([
      EXT_DATAFLOW_URL,
      EXT_DIRECT_URL,
      SCHEME_URL,
    ]);
    expect(second).toEqual(first);
    expect(second).toMatchObject({
      dataRoot: 'https://fake.oecd.test/sti-public/rest',
      serviceRoot: 'https://fake.oecd.test',
    });
  });

  /**
   * A delegated dataflow whose datastructure only the root its catalog entry
   * names holds. The configured root's datastructure route answers a 404, which
   * is never stored, so a repeat call reads which root answered from the
   * delegated root's stored response instead of asking the configured root again.
   */
  describe('a datastructure only the delegated root holds', () => {
    const configuredNotFound = () =>
      new Response('Could not find requested structures', {
        status: 404,
        headers: { 'cache-control': 'no-cache,no-store' },
      });
    const STI_ROOT = 'https://fake.oecd.test/sti-public/rest';

    it('serves a repeat call without a request when the delegated reference answered', async () => {
      http.route(
        {
          match: EXT_DATAFLOW_URL,
          respond: () => cacheableJson(delegatingDataflow(DELEGATED_HREF)),
        },
        { match: EXT_DIRECT_URL, respond: configuredNotFound },
        { match: DELEGATED_REFERENCE_URL, respond: () => cacheableJson(NAMELESS_DSD_RESPONSE) },
        { match: DELEGATED_SCHEME_URL, respond: () => cacheableJson(CONCEPT_SCHEME_RESPONSE) },
      );
      const service = svc();

      const first = await service.fetchDataStructure(budget(), EXT_FLOW_REF);
      const second = await service.fetchDataStructure(budget(), EXT_FLOW_REF);

      expect(http.calls.map((c) => c.request.url)).toEqual([
        EXT_DATAFLOW_URL,
        EXT_DIRECT_URL,
        DELEGATED_REFERENCE_URL,
        DELEGATED_SCHEME_URL,
      ]);
      expect(second).toEqual(first);
      expect(second).toMatchObject({ dataRoot: STI_ROOT, serviceRoot: STI_ROOT });
      expect(second.dimensions[0]).toMatchObject({ id: 'FREQ', name: 'Frequency of observation' });
    });

    it('serves a repeat call without a request when the delegated datastructure route answered', async () => {
      http.route(
        {
          match: EXT_DATAFLOW_URL,
          respond: () => cacheableJson(delegatingDataflow(DELEGATED_HREF)),
        },
        { match: EXT_DIRECT_URL, respond: configuredNotFound },
        { match: DELEGATED_REFERENCE_URL, respond: () => noResultsFound() },
        { match: DELEGATED_DIRECT_URL, respond: () => cacheableJson(NAMELESS_DSD_RESPONSE) },
        { match: DELEGATED_SCHEME_URL, respond: () => cacheableJson(CONCEPT_SCHEME_RESPONSE) },
      );
      const service = svc();

      const first = await service.fetchDataStructure(budget(), EXT_FLOW_REF);
      const cold = http.calls.length;
      const second = await service.fetchDataStructure(budget(), EXT_FLOW_REF);

      expect(cold).toBe(5);
      expect(http.calls).toHaveLength(5);
      expect(second).toEqual(first);
      expect(second).toMatchObject({ dataRoot: STI_ROOT, serviceRoot: STI_ROOT });
    });

    it('asks the configured root first again once the delegated root’s answer has expired', async () => {
      http.route(
        {
          match: EXT_DATAFLOW_URL,
          respond: () => cacheableJson(delegatingDataflow(DELEGATED_HREF)),
        },
        { match: EXT_DIRECT_URL, respond: configuredNotFound },
        {
          match: DELEGATED_REFERENCE_URL,
          respond: () => withCaching(NAMELESS_DSD_RESPONSE, 'public,max-age=60'),
        },
        { match: DELEGATED_SCHEME_URL, respond: () => cacheableJson(CONCEPT_SCHEME_RESPONSE) },
      );
      const service = svc();
      const startedAtMs = Date.now();

      await service.fetchDataStructure(budget(), EXT_FLOW_REF);
      const cold = http.calls.length;
      vi.setSystemTime(startedAtMs + 60_000);
      const later = await service.fetchDataStructure(budget(), EXT_FLOW_REF);

      // The pointer and the concept scheme are still fresh; the delegated answer is not.
      expect(http.calls.slice(cold).map((c) => c.request.url)).toEqual([
        EXT_DIRECT_URL,
        DELEGATED_REFERENCE_URL,
      ]);
      expect(later).toMatchObject({ serviceRoot: STI_ROOT });
    });
  });

  it('keeps each entry for its own max-age less its Age', async () => {
    http.route(
      {
        match: AVAILABILITY_URL,
        respond: () =>
          withCaching({ data: { contentConstraints: [] } }, 'public,max-age=7200', '200'),
      },
      { match: CATALOG_URL, respond: () => cacheableJson(MOCK_DATAFLOWS_RESPONSE) },
    );
    const service = svc();
    const readBoth = () =>
      Promise.all([
        service.readStructure(budget(), AVAILABILITY_READ),
        service.fetchDataflows(budget()),
      ]);
    const startedAtMs = Date.now();

    await readBoth();
    // 7,200 s granted, 200 of them already spent in a cache in front of OECD.
    vi.setSystemTime(startedAtMs + 6_999_999);
    await readBoth();
    expect(http.calls.map((c) => c.request.url)).toEqual([AVAILABILITY_URL, CATALOG_URL]);

    vi.setSystemTime(startedAtMs + 7_000_000);
    await readBoth();
    // Only the availability read has run out; the catalog's 86,400 s has not.
    expect(http.calls.map((c) => c.request.url)).toEqual([
      AVAILABILITY_URL,
      CATALOG_URL,
      AVAILABILITY_URL,
    ]);
  });

  it.each<{
    answer: (request: Request) => Promise<Response> | Response;
    code?: JsonRpcErrorCode;
    requests: number;
    upstream: string;
  }>([
    { upstream: 'a 404', answer: noResultsFound, code: JsonRpcErrorCode.NotFound, requests: 1 },
    {
      upstream: 'a 429',
      answer: () =>
        new Response('slow down', {
          status: 429,
          headers: { 'cache-control': 'public,max-age=86400', 'retry-after': '99999' },
        }),
      code: JsonRpcErrorCode.RateLimited,
      requests: 1,
    },
    {
      upstream: 'a 503',
      answer: () =>
        new Response('boom', { status: 503, headers: { 'cache-control': 'public,max-age=86400' } }),
      code: JsonRpcErrorCode.ServiceUnavailable,
      requests: 3,
    },
    // 30 s on the first attempt, the 1 s backoff, and the 19 s the budget leaves the second.
    { upstream: 'a timeout', answer: stall, code: JsonRpcErrorCode.Timeout, requests: 2 },
    {
      upstream: 'a 200 that names no max-age',
      answer: () => withCaching(MOCK_DATAFLOWS_RESPONSE, 'public'),
      requests: 1,
    },
    {
      upstream: 'a 200 without cache-control',
      answer: () => Response.json(MOCK_DATAFLOWS_RESPONSE),
      requests: 1,
    },
    {
      upstream: 'a 200 marked no-store',
      answer: () => withCaching(MOCK_DATAFLOWS_RESPONSE, 'no-store, max-age=86400'),
      requests: 1,
    },
    {
      upstream: 'a 200 marked no-cache',
      answer: () => withCaching(MOCK_DATAFLOWS_RESPONSE, 'public, No-Cache, max-age=86400'),
      requests: 1,
    },
    {
      upstream: 'a 200 whose Age has reached its max-age',
      answer: () => withCaching(MOCK_DATAFLOWS_RESPONSE, 'public,max-age=86400', '86400'),
      requests: 1,
    },
    {
      upstream: 'a 200 whose fields do not have the SDMX shape',
      answer: () => cacheableJson({ data: { dataflows: {} } }),
      code: JsonRpcErrorCode.SerializationError,
      requests: 1,
    },
    {
      upstream: 'a 200 whose body is not JSON',
      answer: () =>
        new Response('<html><title>Maintenance</title></html>', {
          headers: { 'cache-control': 'public,max-age=86400', 'content-type': 'text/html' },
        }),
      code: JsonRpcErrorCode.SerializationError,
      requests: 1,
    },
  ])(
    'stores nothing from $upstream: the next read asks again',
    async ({ answer, code, requests }) => {
      http.route({ match: CATALOG_URL, respond: answer });
      const service = svc();

      const first = await onFakeTime(() => service.fetchDataflows(budget()));
      expect(http.calls).toHaveLength(requests);
      const second = await onFakeTime(() => service.fetchDataflows(budget()));

      expect(http.calls).toHaveLength(2 * requests);
      for (const { error, value } of [first, second]) {
        if (code === undefined) {
          expect(error).toBeUndefined();
          expect(value).toHaveLength(3);
        } else {
          expect(error).toMatchObject({ code, message: 'Failed to fetch OECD dataflows' });
        }
      }
    },
  );

  it('sends one request for two reads of the same URL in flight together', async () => {
    http.route({
      match: CATALOG_URL,
      respond: (request) =>
        answerAfter(2_000, request, () => cacheableJson(MOCK_DATAFLOWS_RESPONSE)),
    });
    const service = svc();

    const [first, second] = await onFakeTime(() =>
      Promise.all([service.fetchDataflows(budget()), service.fetchDataflows(budget())]),
    ).then(({ value }) => value ?? []);

    expect(http.calls).toHaveLength(1);
    expect(first).toHaveLength(3);
    expect(second).toEqual(first);
  });

  it('leaves the other caller its result when one caller of a shared read aborts', async () => {
    const leaving = new AbortController();
    http.route({
      match: CATALOG_URL,
      respond: (request) => {
        // The request is in flight for both callers; one of them gives up.
        queueMicrotask(() => leaving.abort());
        return answerAfter(25_000, request, () => cacheableJson(MOCK_DATAFLOWS_RESPONSE));
      },
    });
    const service = svc();
    const startedAtMs = Date.now();

    const left = observe(service.fetchDataflows(budget(leaving.signal)));
    const stayed = observe(service.fetchDataflows(budget()));
    await vi.advanceTimersByTimeAsync(0);

    // The caller who left is answered at once, without waiting on the request.
    expect(left.settledAtMs).toBe(startedAtMs);
    expect(await rejectionOf(left)).toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: 'Failed to fetch OECD dataflows',
    });
    const stayedOutcome = await runUntil(stayed, startedAtMs + 25_000);
    expect(stayedOutcome.pendingBefore).toBe(true);
    expect(stayedOutcome.outcome).toMatchObject({ status: 'fulfilled', value: { length: 3 } });
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.request.signal.aborted).toBe(false);
  });

  it('aborts the request once every caller has left, and the next read starts a new one', async () => {
    const callers = [new AbortController(), new AbortController()];
    const requests: Request[] = [];
    http.route({
      match: CATALOG_URL,
      respond: (request) => {
        requests.push(request);
        if (requests.length === 1) {
          queueMicrotask(() => {
            for (const caller of callers) caller.abort();
          });
        }
        return answerAfter(2_000, request, () => cacheableJson(MOCK_DATAFLOWS_RESPONSE));
      },
    });
    const service = svc();

    const outcomes = await Promise.allSettled(
      callers.map((caller) => service.fetchDataflows(budget(caller.signal))),
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(outcomes).toMatchObject([
      { reason: { code: JsonRpcErrorCode.RequestCancelled }, status: 'rejected' },
      { reason: { code: JsonRpcErrorCode.RequestCancelled }, status: 'rejected' },
    ]);
    expect(requests[0]?.signal.aborted).toBe(true);

    const { value } = await onFakeTime(() => service.fetchDataflows(budget()));

    expect(requests).toHaveLength(2);
    expect(requests[1]?.signal.aborted).toBe(false);
    expect(value).toHaveLength(3);
  });

  it('starts a new request for a read that arrives as the abandoned one is aborted', async () => {
    const caller = new AbortController();
    const requests: Request[] = [];
    const service = svc();
    let arrived: Observed<OecdDataflow[]> | undefined;
    http.route({
      match: CATALOG_URL,
      respond: (request) => {
        requests.push(request);
        if (requests.length === 1) {
          // The moment the last caller's leaving aborts the request, before
          // that request has had any chance to settle.
          request.signal.addEventListener(
            'abort',
            () => {
              arrived = observe(service.fetchDataflows(budget()));
            },
            { once: true },
          );
          queueMicrotask(() => caller.abort());
        }
        return answerAfter(2_000, request, () => cacheableJson(MOCK_DATAFLOWS_RESPONSE));
      },
    });

    const left = await onFakeTime(() => service.fetchDataflows(budget(caller.signal)));

    expect(left.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(requests).toHaveLength(2);
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(requests[1]?.signal.aborted).toBe(false);
    expect(await arrived?.outcome).toMatchObject({ status: 'fulfilled', value: { length: 3 } });
  });

  it('ends a waiter at its own budget while the shared read resolves for the other', async () => {
    http.route({
      match: AVAILABILITY_URL,
      respond: (request) =>
        answerAfter(25_000, request, () =>
          withCaching({ data: { contentConstraints: [] } }, 'public,max-age=7200'),
        ),
    });
    const service = svc();
    // The call has already spent 31 s of its 50 s on the requests before this one.
    const late = budget();
    await vi.advanceTimersByTimeAsync(31_000);
    const startedAtMs = Date.now();

    const waiter = observe(service.readStructure(late, AVAILABILITY_READ));
    const other = observe(service.readStructure(budget(), AVAILABILITY_READ));
    const waited = await runUntil(waiter, startedAtMs + 19_000);
    const resolved = await runUntil(other, startedAtMs + 25_000);

    expect(waited.pendingBefore).toBe(true);
    const expiry = await rejectionOf(waiter);
    expect(expiry).toMatchObject({ code: JsonRpcErrorCode.Timeout });
    expect(isBudgetExpiry(expiry)).toBe(true);
    expect(resolved.pendingBefore).toBe(true);
    expect(resolved.outcome).toEqual({
      status: 'fulfilled',
      value: { data: { contentConstraints: [] } },
    });
    expect(http.calls).toHaveLength(1);
  });

  it('keeps a codelist read on one service root apart from the same read on another', async () => {
    const delegatedRoot = 'https://fake.oecd.test/sti-public/rest';
    const onConfigured = { data: { codelists: [{ codes: [{ id: 'A', name: 'Configured' }] }] } };
    const onDelegated = { data: { codelists: [{ codes: [{ id: 'A', name: 'Delegated' }] }] } };
    http.route(
      {
        match: 'https://fake.oecd.test/codelist/OECD.STI.PIE/CL_TIVA_MEASURE',
        respond: () => cacheableJson(onConfigured),
      },
      {
        match: `${delegatedRoot}/codelist/OECD.STI.PIE/CL_TIVA_MEASURE`,
        respond: () => cacheableJson(onDelegated),
      },
    );
    const service = svc();
    const configured = () => service.fetchCodelist(budget(), 'OECD.STI.PIE', 'CL_TIVA_MEASURE');
    const delegated = () =>
      service.fetchCodelist(budget(), 'OECD.STI.PIE', 'CL_TIVA_MEASURE', delegatedRoot);

    const a = await configured();
    const [aAgain, b] = await Promise.all([configured(), delegated()]);
    const bAgain = await delegated();

    expect([a, aAgain].map((codes) => codes[0]?.name)).toEqual(['Configured', 'Configured']);
    expect([b, bAgain].map((codes) => codes[0]?.name)).toEqual(['Delegated', 'Delegated']);
    expect(http.calls.map((c) => c.request.url)).toEqual([
      'https://fake.oecd.test/codelist/OECD.STI.PIE/CL_TIVA_MEASURE',
      `${delegatedRoot}/codelist/OECD.STI.PIE/CL_TIVA_MEASURE`,
    ]);
  });

  it('never serves the delegation lookup from the cache', async () => {
    const lookupUrl = 'https://fake.oecd.test/dataflow/OECD.STI.PIE/DSD_TIVA_MAINLV@DF_MAINLV';
    http.route({
      match: lookupUrl,
      respond: () => cacheableJson(delegatingDataflow(DELEGATED_HREF)),
    });

    for (let i = 0; i < 2; i++) {
      await expect(
        fetchExternalServiceRoot(budget(), 'https://fake.oecd.test', EXT_FLOW_REF),
      ).resolves.toBe('https://fake.oecd.test/sti-public/rest');
    }

    expect(http.calls).toHaveLength(2);
  });

  it('never serves a data request from the cache', async () => {
    http.route({
      match: (request) => request.url.startsWith('https://fake.oecd.test/data/'),
      respond: () =>
        cacheableJson({
          data: {
            dataSets: [{ observations: { '0:0': [1.5] } }],
            structures: [
              {
                dimensions: {
                  observation: [
                    { id: 'FREQ', values: [{ id: 'A', name: 'Annual' }] },
                    { id: 'TIME_PERIOD', values: [{ id: '2022', name: '2022' }] },
                  ],
                },
              },
            ],
          },
        }),
    });
    const data = new OecdDataService('https://fake.oecd.test');

    for (let i = 0; i < 2; i++) {
      const result = await data.fetchData(budget(), 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I', 'A.');
      expect(result.rows).toHaveLength(1);
    }

    expect(http.calls).toHaveLength(2);
  });
});

// ── fetchDirectorates ─────────────────────────────────────────────────────────

const AGENCY_SCHEME_RESPONSE = {
  data: {
    agencySchemes: [
      {
        id: 'AGENCIES',
        agencies: [
          { id: 'SDD', name: { en: 'Statistics and Data Directorate' } },
          { id: 'CTP', name: 'Centre for Tax Policy and Administration' },
          { id: 'ITF', name: 'International Transport Forum' },
        ],
      },
    ],
  },
};

describe('OecdStructureService.fetchDirectorates', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  onPinnedClock();

  it('maps directorate codes to their published names', async () => {
    http.route({
      match: 'https://fake.oecd.test/agencyscheme/OECD',
      respond: () => Response.json(AGENCY_SCHEME_RESPONSE),
    });

    const svc = new OecdStructureService('https://fake.oecd.test');
    const directorates = await svc.fetchDirectorates(budget());

    expect(directorates.get('SDD')).toBe('Statistics and Data Directorate');
    expect(directorates.get('CTP')).toBe('Centre for Tax Policy and Administration');
    expect(directorates.get('ITF')).toBe('International Transport Forum');
    expect(directorates.has('NAD')).toBe(false);
  });

  it('returns an empty map when the scheme carries no agencies', async () => {
    http.route({
      match: 'https://fake.oecd.test/agencyscheme/OECD',
      respond: () => Response.json({ data: { agencySchemes: [] } }),
    });

    const svc = new OecdStructureService('https://fake.oecd.test');
    expect((await svc.fetchDirectorates(budget())).size).toBe(0);
  });

  it('surfaces an upstream failure to the caller', async () => {
    http.route({
      match: 'https://fake.oecd.test/agencyscheme/OECD',
      respond: () => new Response('upstream boom', { status: 503 }),
    });

    const svc = new OecdStructureService('https://fake.oecd.test');
    const { elapsedMs, error } = await onFakeTime(() => svc.fetchDirectorates(budget()));

    expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect(http.calls).toHaveLength(3);
    expect(elapsedMs).toBe(3_000);
  });
});

// ── fetchCodelist ─────────────────────────────────────────────────────────────

const MOCK_CODELIST_RESPONSE = {
  data: {
    codelists: [
      {
        codes: [
          { id: 'A', name: { en: 'Annual' } },
          { id: 'Q', name: 'Quarterly' },
        ],
      },
    ],
  },
};

describe('OecdStructureService.fetchCodelist', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  onPinnedClock();

  it('returns parsed codes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json(MOCK_CODELIST_RESPONSE))),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const codes = await svc.fetchCodelist(budget(), 'OECD', 'CL_FREQ');

    expect(codes).toHaveLength(2);
    expect(codes[0]).toEqual({ id: 'A', name: 'Annual' });
    expect(codes[1]).toEqual({ id: 'Q', name: 'Quarterly' });
  });

  it('returns empty array when codelist has no codes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ data: { codelists: [{ codes: [] }] } }))),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const codes = await svc.fetchCodelist(budget(), 'OECD', 'CL_EMPTY');
    expect(codes).toHaveLength(0);
  });

  it('reads the codelist from the service root it is given', async () => {
    // Codelists are versioned per root: the configured base answers an id with
    // an older revision than the root that defined the datastructure using it.
    const http = createFetchMock();
    http.route({
      match: 'https://fake.oecd.test/sti-public/rest/codelist/OECD.STI.PIE/CL_TIVA_MEASURE',
      respond: () => Response.json(MOCK_CODELIST_RESPONSE),
    });
    http.install();

    try {
      const svc = new OecdStructureService('https://fake.oecd.test');
      const codes = await svc.fetchCodelist(
        budget(),
        'OECD.STI.PIE',
        'CL_TIVA_MEASURE',
        'https://fake.oecd.test/sti-public/rest',
      );

      expect(codes).toHaveLength(2);
      expect(http.calls).toHaveLength(1);
    } finally {
      http.restore();
    }
  });

  it('returns empty array when codelists array is empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ data: { codelists: [] } }))),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const codes = await svc.fetchCodelist(budget(), 'OECD', 'CL_MISSING');
    expect(codes).toHaveLength(0);
  });

  it('reads the codelist at the version it is given', async () => {
    // A codelist moves on independently of the datastructures using it, so the
    // unversioned request answers with codes a pinned dimension rejects.
    const http = createFetchMock();
    http.route({
      match: 'https://fake.oecd.test/codelist/OECD/CL_AREA/1.7',
      respond: () => Response.json(MOCK_CODELIST_RESPONSE),
    });
    http.install();

    try {
      const svc = new OecdStructureService('https://fake.oecd.test');
      const codes = await svc.fetchCodelist(budget(), 'OECD', 'CL_AREA', undefined, '1.7');

      expect(codes).toHaveLength(2);
      expect(http.calls.map((c) => c.request.url)).toEqual([
        'https://fake.oecd.test/codelist/OECD/CL_AREA/1.7',
      ]);
    } finally {
      http.restore();
    }
  });

  it('falls back to latest when the root no longer serves the referenced version', async () => {
    // An outdated list beats no list: the alternative is failing the whole
    // dimension over a revision OECD has retired.
    const http = createFetchMock();
    http.route(
      {
        match: 'https://fake.oecd.test/codelist/OECD/CL_AREA/1.7',
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
      {
        match: 'https://fake.oecd.test/codelist/OECD/CL_AREA',
        respond: () => Response.json(MOCK_CODELIST_RESPONSE),
      },
    );
    http.install();

    try {
      const svc = new OecdStructureService('https://fake.oecd.test');
      const codes = await svc.fetchCodelist(budget(), 'OECD', 'CL_AREA', undefined, '1.7');

      expect(codes).toHaveLength(2);
      expect(http.calls).toHaveLength(2);
    } finally {
      http.restore();
    }
  });

  it('reports an outage on the pinned request rather than retrying it unversioned', async () => {
    // Only a missing version earns the second request. A 503 says nothing about
    // which revision exists, and answering it with the latest would hand back a
    // different codelist than the one asked for.
    const http = createFetchMock();
    http.route({ match: () => true, respond: () => new Response('boom', { status: 503 }) });
    http.install();

    try {
      const svc = new OecdStructureService('https://fake.oecd.test');
      const { elapsedMs, error } = await onFakeTime(() =>
        svc.fetchCodelist(budget(), 'OECD', 'CL_AREA', undefined, '1.7'),
      );

      expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
      expect(http.calls).toHaveLength(3);
      expect(http.calls.every((c) => c.request.url.endsWith('/1.7'))).toBe(true);
      expect(elapsedMs).toBe(3_000);
    } finally {
      http.restore();
    }
  });

  it('preserves non-empty string parent on hierarchical codes and omits absent/empty/non-string parents', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            data: {
              codelists: [
                {
                  codes: [
                    { id: '_T', name: 'Total' },
                    { id: 'T_1000', name: 'Taxes on income', parent: '_T' },
                    { id: 'T_1100', name: { en: 'Individuals' }, parent: 'T_1000' },
                    { id: 'T_1110', name: 'Wages', parent: 'T_1100' },
                    { id: 'EMPTY_PARENT', name: 'Empty parent', parent: '' },
                    { id: 'NULL_PARENT', name: 'Null parent', parent: null },
                    { id: 'NUM_PARENT', name: 'Numeric parent', parent: 42 },
                  ],
                },
              ],
            },
          }),
        ),
      ),
    );

    const svc = new OecdStructureService('https://fake.oecd.test');
    const codes = await svc.fetchCodelist(budget(), 'OECD.CTP.TPS', 'CL_STANDARD_REVENUE');

    expect(codes).toEqual([
      { id: '_T', name: 'Total' },
      { id: 'T_1000', name: 'Taxes on income', parent: '_T' },
      { id: 'T_1100', name: 'Individuals', parent: 'T_1000' },
      { id: 'T_1110', name: 'Wages', parent: 'T_1100' },
      { id: 'EMPTY_PARENT', name: 'Empty parent' },
      { id: 'NULL_PARENT', name: 'Null parent' },
      { id: 'NUM_PARENT', name: 'Numeric parent' },
    ]);
    expect('parent' in (codes[0] ?? {})).toBe(false);
    expect('parent' in (codes[4] ?? {})).toBe(false);
    expect('parent' in (codes[5] ?? {})).toBe(false);
    expect('parent' in (codes[6] ?? {})).toBe(false);
  });
});

// ── htmlToMarkdown ────────────────────────────────────────────────────────────

describe('htmlToMarkdown', () => {
  it('converts double-quoted, single-quoted, unquoted, and reordered href anchors', () => {
    const html =
      '<p>See <a href="https://oecd.org/a">Double</a>, ' +
      "<a href='http://oecd.org/b'>Single</a>, " +
      '<a href=https://doi.org/10.1787/123 >(OECD, 2012)</a>, ' +
      '<a href= "https://oecd.org/spaced" target="_blank">SpacedEq</a>, and ' +
      '<a target="_blank" href="https://oecd.org/reordered">Reordered</a>.</p>';

    expect(htmlToMarkdown(html)).toBe(
      'See [Double](https://oecd.org/a), ' +
        '[Single](http://oecd.org/b), ' +
        '[(OECD, 2012)](https://doi.org/10.1787/123), ' +
        '[SpacedEq](https://oecd.org/spaced), and ' +
        '[Reordered](https://oecd.org/reordered).',
    );
  });

  it('handles nested inline tags, mailto trimming, entities, label brackets, and URL encoding', () => {
    const html =
      '<a href="https://webfs-els.oecd.org/files/HCQO/Guide (Nov 2026).pdf"><i>User [Guide]</i></a> ' +
      '<a href="https://data-explorer.oecd.org/vis?df[ds]=x&amp;df[id]=y"><b>Data</b> &amp; Explorer</a> ' +
      '<a href="mailto: RegionStat@oecd.org">RegionStat@oecd.org</a>';

    expect(htmlToMarkdown(html)).toBe(
      '[User \\[Guide\\]](https://webfs-els.oecd.org/files/HCQO/Guide%20%28Nov%202026%29.pdf) ' +
        '[Data & Explorer](https://data-explorer.oecd.org/vis?df[ds]=x&df[id]=y) ' +
        '[RegionStat@oecd.org](mailto:RegionStat@oecd.org)',
    );
  });

  it('emits plain text only for missing, empty, or unsafe hrefs', () => {
    const html =
      '<a>No href</a> · <a href="">Empty</a> · ' +
      '<a href="javascript:alert(1)">JS</a> · ' +
      '<a href="data:text/html,hi">Data</a> · ' +
      '<a href="ftp://example.org/x">FTP</a> · ' +
      '<a href="mailto:   ">BlankMail</a> · ' +
      '<a href="ENV.Stat@oecd.org">NoScheme</a>';

    expect(htmlToMarkdown(html)).toBe('No href · Empty · JS · Data · FTP · BlankMail · NoScheme');
  });

  it('handles unbalanced anchors, <a/> typos, and preserves bare < comparisons', () => {
    expect(
      htmlToMarkdown(
        'Before <a href="https://a.test">first <a href="https://b.test">second</a></a> after',
      ),
    ).toBe('Before first [second](https://b.test) after');

    expect(htmlToMarkdown('Start <a href="https://a.test">never closed')).toBe(
      'Start never closed',
    );

    expect(htmlToMarkdown('Stray</a></a> and >1 month and < 3 months, <6 months')).toBe(
      'Stray and >1 month and < 3 months, <6 months',
    );

    expect(
      htmlToMarkdown('<a href="https://a.test">TypoClose<a/> next <a href="https://b.test">OK</a>'),
    ).toBe('TypoClose next [OK](https://b.test)');
  });

  it('preserves links with unquoted trailing-slash href, quoted > in attributes, comments with >, backslashes in labels, mailto punctuation, and preceding !', () => {
    // Unquoted href ending in `/` must not be treated as self-closing `<a/>`.
    expect(htmlToMarkdown('<a href=https://oecd.org/x/>TrailSlash</a>')).toBe(
      '[TrailSlash](https://oecd.org/x/)',
    );
    // `>` inside quoted attribute values and HTML comments must not terminate the tag early.
    expect(
      htmlToMarkdown(
        '<!-- a > b --><a title="a > b" href="https://oecd.org/quoted">Quoted</a> after',
      ),
    ).toBe('[Quoted](https://oecd.org/quoted) after');
    // Backslashes in anchor labels are escaped before `[`/`]` so the closing `]` stays unescaped.
    expect(htmlToMarkdown('<a href="https://oecd.org/bs">foo\\</a>')).toBe(
      '[foo\\\\](https://oecd.org/bs)',
    );
    expect(htmlToMarkdown('<a href="https://oecd.org/bs2">foo\\[bar]</a>')).toBe(
      '[foo\\\\\\[bar\\]](https://oecd.org/bs2)',
    );
    // Parentheses/angle brackets in mailto: recipients are percent-encoded for CommonMark parity.
    expect(htmlToMarkdown('<a href="mailto:foo(bar)@example.com">Mail</a>')).toBe(
      '[Mail](mailto:foo%28bar%29@example.com)',
    );
    // A `!` directly before `<a ...>` must not turn into a CommonMark image `![label](url)`.
    expect(htmlToMarkdown('Important!<a href="https://oecd.org/read">Read</a>')).toBe(
      'Important! [Read](https://oecd.org/read)',
    );
  });

  it('reads a quote as a value delimiter only after `=`, and a quoted value running past a tag end as broken', () => {
    // A stray quote after a closed value (`"_blank"` with `target=` missing) is a literal character.
    expect(
      htmlToMarkdown(
        '<a href="https://oecd.org/outlook"_blank">Outlook</a> and key findings <a href="https://oecd.org/paper"_blank">paper</a>.',
      ),
    ).toBe('[Outlook](https://oecd.org/outlook) and key findings [paper](https://oecd.org/paper).');
    // Markup inside a quoted value stays inside it while no tag follows a `>` in the value.
    expect(htmlToMarkdown('<a title="<b>" href="https://oecd.org/7">L</a>')).toBe(
      '[L](https://oecd.org/7)',
    );
    // A typographic closing quote leaves `"` open past `>` and the next tag, so the tag ends at its first `>`.
    expect(
      htmlToMarkdown(
        'from the <a href="https://oecd.org/q=FDI”>Data Portal</a>, and also <a href="https://oecd.org/fig.htm”>FDI in Figures</a>.',
      ),
    ).toBe(
      'from the [Data Portal](https://oecd.org/q=FDI”), and also [FDI in Figures](https://oecd.org/fig.htm”).',
    );
    // Quotes inside unquoted values, attribute names, and end tags are literal.
    expect(
      htmlToMarkdown(
        '<a href=https://oecd.org/it\'s>L</a> don\'t <td width=5">cell</td> <p data-x\'y=1>text</p> x</b "y>z" w',
      ),
    ).toBe("[L](https://oecd.org/it's) don't cell\n\ntext\n\nxz\" w");
  });

  it('closes comments at `-->`, `--!>`, and the abrupt `<!-->` and `<!--->` forms', () => {
    expect(htmlToMarkdown('a<!-->b <a href="https://oecd.org/1">L</a>')).toBe(
      'a b [L](https://oecd.org/1)',
    );
    expect(htmlToMarkdown('a<!--->b')).toBe('a b');
    expect(htmlToMarkdown('a<!---->b<!-- -- -->c<!-- x --!>d')).toBe('a b c d');
    // `<!--!>` and `<!---!>` do not close: `--!>` needs both dashes after the opener.
    expect(htmlToMarkdown('a<!--!>hidden-->b<!---!>hidden-->c')).toBe('a b c');
  });

  it('strips <head>, <style>, and <script> blocks including contents (closed and unclosed)', () => {
    const html =
      '<!DOCTYPE html><html><head><title>Title</title><style>.x { color: red; }</style></head>' +
      '<body><script>alert(1)</script><p>Visible <a href="https://oecd.org">link</a>.</p></body></html>';
    expect(htmlToMarkdown(html)).toBe('Visible [link](https://oecd.org).');
    expect(htmlToMarkdown('<p>Keep</p><style>.unclosed { color: blue;')).toBe('Keep');
  });

  describe('linear-time scaling', () => {
    const BASE_CHARS = 5_000;
    const SIZES = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
    const TRIALS = 5;
    const CHARS_PER_MEASUREMENT = 640_000;
    const CPU_CEILING_US = 200_000;

    function cpuPerCallUs(text: string, expected: string): number {
      const calls = Math.max(1, Math.round(CHARS_PER_MEASUREMENT / text.length));
      let last = '';
      const start = process.threadCpuUsage();
      for (let i = 0; i < calls; i++) last = htmlToMarkdown(text);
      const { user, system } = process.threadCpuUsage(start);
      expect(last).toBe(expected);
      return (user + system) / calls;
    }

    function expectLinear(build: (n: number) => { input: string; expected: string }): void {
      const base = build(BASE_CHARS);
      for (const size of SIZES) {
        const sample = build(size);
        let leastGrowth = Number.POSITIVE_INFINITY;
        let leastCpu = Number.POSITIVE_INFINITY;
        for (let trial = 0; trial < TRIALS; trial++) {
          const baseline = cpuPerCallUs(base.input, base.expected);
          const cpu = cpuPerCallUs(sample.input, sample.expected);
          leastGrowth = Math.min(leastGrowth, cpu / baseline);
          leastCpu = Math.min(leastCpu, cpu);
        }
        expect(leastGrowth, `growth at ${size} characters`).toBeLessThan(4 * (size / BASE_CHARS));
        expect(leastCpu, `CPU per call at ${size} characters`).toBeLessThan(CPU_CEILING_US);
      }
    }

    it.each<[string, (n: number) => { input: string; expected: string }]>([
      [
        'repeated unclosed <a href> openers',
        (n) => {
          const unit = '<a href="https://x.test">';
          return { input: `${unit.repeat(Math.floor(n / unit.length))}tail`, expected: 'tail' };
        },
      ],
      [
        'nested openers with inline tags',
        (n) => {
          const unit = '<a href="https://x.test"><b>x';
          const count = Math.floor(n / unit.length);
          return {
            input: `${unit.repeat(count)}</a>`,
            expected: `${'x'.repeat(count - 1)}[x](https://x.test)`,
          };
        },
      ],
      [
        'overlapping unclosed <a prefixes',
        (n) => {
          const unit = '<<a href=';
          const count = Math.floor(n / unit.length);
          return { input: unit.repeat(count), expected: unit.repeat(count) };
        },
      ],
      [
        'one unclosed opener followed by long runs',
        (n) => ({ input: `<a href="https://x.test">${'a'.repeat(n)}`, expected: 'a'.repeat(n) }),
      ],
      [
        'unclosed style block opener followed by long runs',
        (n) => ({
          input: `ok<style>${'.a{color:red}'.repeat(Math.floor(n / 13))}`,
          expected: 'ok',
        }),
      ],
      [
        'one long line ending in a break',
        (n) => {
          const body = 'x1 y'.repeat(Math.floor(n / 4));
          return { input: `${body}\nz`, expected: `${body} z` };
        },
      ],
      [
        'breaks throughout',
        (n) => ({ input: `${'  \r\n'.repeat(Math.floor(n / 4))}ok`, expected: 'ok' }),
      ],
      [
        'repeated quoted > attributes',
        (n) => {
          const unit = '<a title="a > b">';
          return { input: `${unit.repeat(Math.floor(n / unit.length))}ok`, expected: 'ok' };
        },
      ],
      [
        'unclosed HTML comment opener followed by long runs',
        (n) => ({ input: `ok<!--${'x>'.repeat(Math.floor(n / 2))}`, expected: 'ok' }),
      ],
      [
        'stray quotes after closed values',
        (n) => {
          const unit = '<a href="https://x.test"_blank">y</a>';
          const count = Math.floor(n / unit.length);
          return { input: unit.repeat(count), expected: '[y](https://x.test)'.repeat(count) };
        },
      ],
      [
        'quoted values left open past the next tag',
        (n) => {
          const unit = '<a href="https://x.test/q”>y</a> ';
          const count = Math.floor(n / unit.length);
          return {
            input: unit.repeat(count),
            expected: Array.from({ length: count }, () => '[y](https://x.test/q”)').join(' '),
          };
        },
      ],
      [
        'one comment with dash runs before its close',
        (n) => ({ input: `ok<!--${'-x'.repeat(Math.floor(n / 2))}-->`, expected: 'ok' }),
      ],
    ])('scales linearly on %s', (_shape, build) => expectLinear(build), 0);
  });
});

// ── Dataflow metadata on fetchDataStructure (#57) ─────────────────────────────

describe('OecdStructureService.fetchDataStructure — dataflow metadata', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  const BASE = 'https://fake.oecd.test';
  const DELEGATED = 'https://fake.oecd.test/sti-public/rest';

  function dsdPayload(dataflows?: unknown[]) {
    return {
      data: {
        ...(dataflows ? { dataflows } : {}),
        dataStructures: [
          {
            id: 'DSD_META',
            description: 'DSD-level description must not leak into dataflow description',
            dataStructureComponents: {
              dimensionList: {
                dimensions: [{ id: 'FREQ', position: 0, name: 'Frequency' }],
                timeDimensions: [{ id: 'TIME_PERIOD', name: 'Time Period' }],
              },
            },
          },
        ],
      },
    };
  }

  it('extracts name, Markdown description, and 2-/3-segment EXT_RESOURCE with zero extra requests', async () => {
    const flowRef = 'OECD.SDD.NAD,DSD_META@DF_META';
    http.route({
      match: `${BASE}/dataflow/OECD.SDD.NAD/DSD_META@DF_META?references=datastructure`,
      respond: () =>
        Response.json(
          dsdPayload([
            {
              agencyID: 'OECD.SDD.NAD',
              id: 'DSD_META@DF_META',
              name: { en: 'Quarterly GDP Growth' },
              description:
                '<p>Full abstract. See <a href="https://oecd.org/guide.pdf">User Guide</a> and <a href="mailto: stat@oecd.org">stat@oecd.org</a>.</p>',
              annotations: [
                { type: 'NonProductionDataflow', text: 'true' },
                {
                  type: 'EXT_RESOURCE',
                  text: 'EXGR-csv-zip|https://webfs-sti.oecd.org/EXGR.zip',
                },
                {
                  type: 'EXT_RESOURCE',
                  texts: {
                    en: 'Download ITID|https://webfs-ctp.oecd.org/itid.xlsx|https://upload.wikimedia.org/icon.svg',
                  },
                },
                { type: 'EXT_RESOURCE', text: 'BrokenNoPipe' },
                { type: 'EXT_RESOURCE', text: 'BadScheme|javascript:alert(1)' },
                { type: 'EXT_RESOURCE', text: '|https://oecd.org/no-label' },
              ],
            },
          ]),
        ),
    });

    const svc = new OecdStructureService(BASE);
    const dsd = await svc.fetchDataStructure(budget(), flowRef);

    expect(http.calls).toHaveLength(1);
    expect(dsd.name).toBe('Quarterly GDP Growth');
    expect(dsd.description).toBe(
      'Full abstract. See [User Guide](https://oecd.org/guide.pdf) and [stat@oecd.org](mailto:stat@oecd.org).',
    );
    expect(dsd.resources).toEqual([
      { label: 'EXGR-csv-zip', url: 'https://webfs-sti.oecd.org/EXGR.zip' },
      { label: 'Download ITID', url: 'https://webfs-ctp.oecd.org/itid.xlsx' },
    ]);
  });

  it('omits description and resources on a bare flow whose dataflow entry carries only name', async () => {
    const flowRef = 'OECD.TAD.ARP,DF_AEI2024_DASHBOARD';
    http.route({
      match: `${BASE}/dataflow/OECD.TAD.ARP/DF_AEI2024_DASHBOARD?references=datastructure`,
      respond: () =>
        Response.json(
          dsdPayload([
            {
              agencyID: 'OECD.TAD.ARP',
              id: 'DF_AEI2024_DASHBOARD',
              name: 'Agri-Environmental indicators: 2024 Dashboard',
              annotations: [{ type: 'NonProductionDataflow', text: 'true' }],
            },
          ]),
        ),
    });

    const svc = new OecdStructureService(BASE);
    const dsd = await svc.fetchDataStructure(budget(), flowRef);

    expect(dsd.name).toBe('Agri-Environmental indicators: 2024 Dashboard');
    expect(dsd.description).toBeUndefined();
    expect(dsd.resources).toBeUndefined();
    expect('description' in dsd).toBe(false);
    expect('resources' in dsd).toBe(false);
  });

  it('preserves dataflow metadata from configured.reference when configured.direct answers without dataflows[]', async () => {
    const flowRef = 'OECD.SDD.TPS,DSD_META@DF_ITIC';
    http.route(
      {
        match: `${BASE}/dataflow/OECD.SDD.TPS/DSD_META@DF_ITIC?references=datastructure`,
        respond: () =>
          Response.json({
            data: {
              dataStructures: [],
              dataflows: [
                {
                  agencyID: 'OECD.SDD.TPS',
                  id: 'DSD_META@DF_ITIC',
                  isExternalReference: true,
                  name: 'ITIC Trade',
                  description: '<p>From configured stub.</p>',
                  annotations: [{ type: 'EXT_RESOURCE', text: 'Bulk|https://oecd.org/itic.zip' }],
                  links: [
                    {
                      rel: 'external',
                      href: `${DELEGATED}/dataflow/OECD.SDD.TPS/DSD_META@DF_ITIC/1.0`,
                    },
                  ],
                },
              ],
            },
          }),
      },
      {
        match: `${BASE}/datastructure/OECD.SDD.TPS/DSD_META`,
        respond: () => Response.json(dsdPayload()),
      },
    );

    const svc = new OecdStructureService(BASE);
    const dsd = await svc.fetchDataStructure(budget(), flowRef);

    expect(dsd.name).toBe('ITIC Trade');
    expect(dsd.description).toBe('From configured stub.');
    expect(dsd.resources).toEqual([{ label: 'Bulk', url: 'https://oecd.org/itic.zip' }]);
    expect(http.calls).toHaveLength(2);
  });

  it('prefers the delegated root dataflows[0] metadata when present, and preserves it on cached repeats', async () => {
    const flowRef = 'OECD.STI.PIE,DSD_META@DF_TIVA';
    const flowPath = '/dataflow/OECD.STI.PIE/DSD_META@DF_TIVA?references=datastructure';
    http.route(
      {
        match: `${BASE}${flowPath}`,
        respond: () =>
          cacheableJson({
            data: {
              dataStructures: [],
              dataflows: [
                {
                  agencyID: 'OECD.STI.PIE',
                  id: 'DSD_META@DF_TIVA',
                  isExternalReference: true,
                  name: 'Stub Name',
                  description: '<p>Stub description.</p>',
                  links: [
                    {
                      rel: 'external',
                      href: `${DELEGATED}/dataflow/OECD.STI.PIE/DSD_META@DF_TIVA/1.2`,
                    },
                  ],
                },
              ],
            },
          }),
      },
      {
        match: `${BASE}/datastructure/OECD.STI.PIE/DSD_META`,
        respond: () => new Response('Could not find requested structures', { status: 404 }),
      },
      {
        match: `${DELEGATED}${flowPath}`,
        respond: () =>
          cacheableJson(
            dsdPayload([
              {
                agencyID: 'OECD.STI.PIE',
                id: 'DSD_META@DF_TIVA',
                name: 'Delegated TiVA Name',
                description:
                  '<p>Delegated description with <a href="https://oecd.org/tiva">link</a>.</p>',
                annotations: [{ type: 'EXT_RESOURCE', text: 'TiVA Zip|https://oecd.org/tiva.zip' }],
              },
            ]),
          ),
      },
    );

    const svc = new OecdStructureService(BASE);
    const first = await svc.fetchDataStructure(budget(), flowRef);
    const repeat = await svc.fetchDataStructure(budget(), flowRef);

    expect(http.calls).toHaveLength(3);
    expect(first.name).toBe('Delegated TiVA Name');
    expect(first.description).toBe('Delegated description with [link](https://oecd.org/tiva).');
    expect(first.resources).toEqual([{ label: 'TiVA Zip', url: 'https://oecd.org/tiva.zip' }]);
    expect(repeat).toEqual(first);
  });

  it('falls through from empty singular name/description/text to plural localized maps', async () => {
    const flowRef = 'OECD.SDD.NAD,DSD_META@DF_EMPTY_SINGULAR';
    const refUrl = `${BASE}/dataflow/OECD.SDD.NAD/DSD_META@DF_EMPTY_SINGULAR?references=datastructure`;
    http.route({
      match: refUrl,
      respond: () =>
        Response.json(
          dsdPayload([
            {
              agencyID: 'OECD.SDD.NAD',
              id: 'DSD_META@DF_EMPTY_SINGULAR',
              name: '',
              names: { en: 'Plural Name' },
              description: '   ',
              descriptions: { en: '<p>Plural description.</p>' },
              annotations: [
                {
                  type: 'EXT_RESOURCE',
                  text: '',
                  texts: { en: 'Plural Doc|https://oecd.org/plural.pdf' },
                },
              ],
            },
          ]),
        ),
    });

    const svc = new OecdStructureService(BASE);
    const dsd = await svc.fetchDataStructure(budget(), flowRef);

    expect(dsd.name).toBe('Plural Name');
    expect(dsd.description).toBe('Plural description.');
    expect(dsd.resources).toEqual([{ label: 'Plural Doc', url: 'https://oecd.org/plural.pdf' }]);
  });
});

// ── Observation query structure ───────────────────────────────────────────

describe('OecdStructureService.fetchQueryStructure', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  const BASE = 'https://fake.oecd.test';
  const FLOW_REF = 'OECD.SDD.NAD,DSD_CNT@DF_CNT';
  const REF_URL = `${BASE}/dataflow/OECD.SDD.NAD/DSD_CNT@DF_CNT?references=datastructure`;
  const SCHEME_URL = `${BASE}/conceptscheme/OECD.SDD.NAD/CS_CNT/1.0`;

  const DSD_WITH_CONCEPTS = {
    data: {
      dataStructures: [
        {
          id: 'DSD_CNT',
          dataStructureComponents: {
            dimensionList: {
              dimensions: [
                {
                  id: 'FREQ',
                  position: 0,
                  conceptIdentity:
                    'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_CNT(1.0).FREQ',
                },
                {
                  id: 'REF_AREA',
                  position: 1,
                  conceptIdentity:
                    'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_CNT(1.0).REF_AREA',
                },
                {
                  id: 'MEASURE',
                  position: 2,
                  conceptIdentity:
                    'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD.SDD.NAD:CS_CNT(1.0).MEASURE',
                },
              ],
              timeDimensions: [{ id: 'TIME_PERIOD' }],
            },
          },
        },
      ],
    },
  };

  it('resolves dimension count in 1 structure request cold and 0 warm, without fetching concept schemes', async () => {
    http.route(
      { match: REF_URL, respond: () => cacheableJson(DSD_WITH_CONCEPTS) },
      {
        match: SCHEME_URL,
        respond: () =>
          cacheableJson({
            data: { conceptSchemes: [{ concepts: [{ id: 'FREQ', name: 'Frequency' }] }] },
          }),
      },
    );

    const svc = new OecdStructureService(BASE);
    const { dimensionCount: coldCount } = await svc.fetchQueryStructure(budget(), FLOW_REF);
    const { dimensionCount: warmCount } = await svc.fetchQueryStructure(budget(), FLOW_REF);

    expect(coldCount).toBe(3);
    expect(warmCount).toBe(3);
    // Only the structure request ran — never the concept scheme.
    expect(http.calls.map((c) => c.request.url)).toEqual([REF_URL]);

    // A subsequent fetchDataStructure reuses the cached structure and only fetches the concept scheme.
    const dsd = await svc.fetchDataStructure(budget(), FLOW_REF);
    expect(dsd.dimensions[0]?.name).toBe('Frequency');
    expect(http.calls.map((c) => c.request.url)).toEqual([REF_URL, SCHEME_URL]);
  });

  it('throws notFound for unknown dataflows and 0-dimension datastructures', async () => {
    http.route(
      {
        match: `${BASE}/dataflow/OECD.SDD.NAD/DSD_NONE@DF_NONE?references=datastructure`,
        respond: () => noResultsFound(),
      },
      {
        match: `${BASE}/dataflow/OECD.SDD.NAD/DSD_ZERO@DF_ZERO?references=datastructure`,
        respond: () =>
          Response.json({
            data: {
              dataStructures: [
                {
                  id: 'DSD_ZERO',
                  dataStructureComponents: { dimensionList: { dimensions: [] } },
                },
              ],
            },
          }),
      },
    );

    const svc = new OecdStructureService(BASE);
    const missingErr = await svc
      .fetchQueryStructure(budget(), 'OECD.SDD.NAD,DSD_NONE@DF_NONE')
      .catch((e: Error) => e);
    const zeroErr = await svc
      .fetchQueryStructure(budget(), 'OECD.SDD.NAD,DSD_ZERO@DF_ZERO')
      .catch((e: Error) => e);

    expect(isDataflowNotFound(missingErr as Error)).toBe(true);
    expect(isDataflowNotFound(zeroErr as Error)).toBe(true);
  });

  it('rejects malformed flow_ref without issuing any upstream request', async () => {
    http.route({ match: () => true, respond: () => Response.json(DSD_WITH_CONCEPTS) });
    const svc = new OecdStructureService(BASE);

    await expect(svc.fetchQueryStructure(budget(), 'BAD_REF')).rejects.toThrow(/Invalid flow_ref/);
    expect(http.calls).toHaveLength(0);
  });
});

// ── fetchDataflowVersions ─────────────────────────────────────────────────────

describe('OecdStructureService.fetchDataflowVersions', () => {
  const http = createFetchMock();
  const BASE = 'https://fake.oecd.test';
  const FLOW_REF = 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M';

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
  });

  afterEach(() => {
    vi.useRealTimers();
    http.restore();
  });

  it('returns discriminated read outcomes including case-insensitive matching and empty lists', async () => {
    http.route(
      {
        match: `${BASE}/dataflow/oecd.sdd.tps/dsd_lfs@df_ialfs_une_m/all`,
        respond: () =>
          Response.json({
            data: {
              dataflows: [
                { agencyID: 'OECD.SDD.TPS', id: 'DSD_LFS@DF_IALFS_UNE_M', version: '1.0' },
                { agencyID: 'OECD.SDD.TPS', id: 'DSD_LFS@DF_IALFS_UNE_M', version: '1.1' },
                { agencyID: 'OECD.SDD.TPS', id: 'DSD_OTHER@DF_OTHER', version: '9.9' },
              ],
            },
          }),
      },
      {
        match: `${BASE}/dataflow/OECD.SDD.TPS/DSD_EMPTY@DF_EMPTY/all`,
        respond: () => Response.json({ data: { dataflows: [] } }),
      },
    );

    const svc = new OecdStructureService(BASE);
    await expect(svc.fetchDataflowVersions(budget(), FLOW_REF.toLowerCase())).resolves.toEqual({
      kind: 'read',
      versions: ['1.0', '1.1'],
    });
    await expect(
      svc.fetchDataflowVersions(budget(), 'OECD.SDD.TPS,DSD_EMPTY@DF_EMPTY'),
    ).resolves.toEqual({ kind: 'read', versions: [] });
  });

  it('returns { kind: "failed" } on upstream failure and budget expiry, while propagating caller abort', async () => {
    http.route({
      match: `${BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M/all`,
      respond: () => new Response('Forbidden', { status: 403 }),
    });
    const svc = new OecdStructureService(BASE);
    await expect(svc.fetchDataflowVersions(budget(), FLOW_REF)).resolves.toEqual({
      kind: 'failed',
    });

    const controller = new AbortController();
    controller.abort();
    await expect(svc.fetchDataflowVersions(budget(controller.signal), FLOW_REF)).rejects.toThrow();

    vi.useFakeTimers({ now: 0 });
    const stalledSvc = new OecdStructureService(BASE);
    http.reset();
    http.route({
      match: `${BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M/all`,
      respond: (req) => stall(req),
    });
    const call = observe(stalledSvc.fetchDataflowVersions(budget().within(1500), FLOW_REF));
    const { outcome } = await runUntil(call, 1500);
    expect(outcome).toEqual({ status: 'fulfilled', value: { kind: 'failed' } });
  });
});

// ── fetchDataLastUpdated ──────────────────────────────────────────────────────

describe('OecdStructureService.fetchDataLastUpdated', () => {
  const http = createFetchMock();
  const BASE = 'https://fake.oecd.test';

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
  });

  afterEach(() => {
    vi.useRealTimers();
    http.restore();
  });

  it('reads validFrom for combined, bare, and delegated flows and caches 200 responses', async () => {
    const combinedUrl = `${BASE}/contentconstraint/OECD.SDD.TPS/CR_A_DSD_LFS%40DF_IALFS_UNE_M/1.0?detail=allstubs`;
    const bareUrl = `${BASE}/contentconstraint/OECD.TAD.ARP/CR_A_DF_AEI2024_DASHBOARD/1.0?detail=allstubs`;
    const delegatedRoot = `${BASE}/sti-public/rest`;
    const delegatedUrl = `${delegatedRoot}/contentconstraint/OECD.STI.PIE/CR_A_DSD_TIVA_MAINLV%40DF_MAINLV/1.2?detail=allstubs`;

    http.route(
      {
        match: combinedUrl,
        respond: () =>
          cacheableJson({
            data: {
              contentConstraints: [
                {
                  id: 'CR_A_DSD_LFS@DF_IALFS_UNE_M',
                  version: '1.0',
                  agencyID: 'OECD.SDD.TPS',
                  validFrom: '2026-12-24T02:05:44Z',
                },
              ],
            },
          }),
      },
      {
        match: bareUrl,
        respond: () =>
          cacheableJson({
            data: {
              contentConstraints: [
                {
                  id: 'CR_A_DF_AEI2024_DASHBOARD',
                  version: '1.0',
                  agencyID: 'OECD.TAD.ARP',
                  validFrom: '2025-03-18T10:50:48Z',
                },
              ],
            },
          }),
      },
      {
        match: delegatedUrl,
        respond: () =>
          cacheableJson({
            data: {
              contentConstraints: [
                {
                  id: 'CR_A_DSD_TIVA_MAINLV@DF_MAINLV',
                  version: '1.2',
                  agencyID: 'OECD.STI.PIE',
                  validFrom: '2026-11-24T06:12:44Z',
                },
              ],
            },
          }),
      },
    );

    const svc = new OecdStructureService(BASE);
    await expect(
      svc.fetchDataLastUpdated(budget(), 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M', '1.0'),
    ).resolves.toEqual({ kind: 'read', lastUpdated: '2026-12-24T02:05:44Z' });
    // Repeat hits ResponseCache (0 extra requests).
    await expect(
      svc.fetchDataLastUpdated(budget(), 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M', '1.0'),
    ).resolves.toEqual({ kind: 'read', lastUpdated: '2026-12-24T02:05:44Z' });
    await expect(
      svc.fetchDataLastUpdated(budget(), 'OECD.TAD.ARP,DF_AEI2024_DASHBOARD', '1.0'),
    ).resolves.toEqual({ kind: 'read', lastUpdated: '2025-03-18T10:50:48Z' });
    await expect(
      svc.fetchDataLastUpdated(
        budget(),
        'OECD.STI.PIE,DSD_TIVA_MAINLV@DF_MAINLV',
        '1.2',
        delegatedRoot,
      ),
    ).resolves.toEqual({ kind: 'read', lastUpdated: '2026-11-24T06:12:44Z' });

    expect(http.calls.map((c) => c.request.url)).toEqual([combinedUrl, bareUrl, delegatedUrl]);
  });

  it('returns { kind: "absent" } on HTTP 404 (uncached) and when validFrom is absent or invalid', async () => {
    const missingUrl = `${BASE}/contentconstraint/OECD.SDD.TPS/CR_A_DSD_NONE%40DF_NONE/1.0?detail=allstubs`;
    const emptyUrl = `${BASE}/contentconstraint/OECD.SDD.TPS/CR_A_DSD_EMPTY%40DF_EMPTY/1.0?detail=allstubs`;
    const badFieldUrl = `${BASE}/contentconstraint/OECD.SDD.TPS/CR_A_DSD_BAD%40DF_BAD/1.0?detail=allstubs`;

    http.route(
      { match: missingUrl, respond: noResultsFound },
      { match: emptyUrl, respond: () => Response.json({ data: { contentConstraints: [] } }) },
      {
        match: badFieldUrl,
        respond: () =>
          Response.json({ data: { contentConstraints: [{ id: 'CR_A_X', validFrom: 12345 }] } }),
      },
    );

    const svc = new OecdStructureService(BASE);
    await expect(
      svc.fetchDataLastUpdated(budget(), 'OECD.SDD.TPS,DSD_NONE@DF_NONE', '1.0'),
    ).resolves.toEqual({ kind: 'absent' });
    // 404 is not cached so a second lookup hits upstream again.
    await expect(
      svc.fetchDataLastUpdated(budget(), 'OECD.SDD.TPS,DSD_NONE@DF_NONE', '1.0'),
    ).resolves.toEqual({ kind: 'absent' });
    expect(http.calls.filter((c) => c.request.url === missingUrl)).toHaveLength(2);

    await expect(
      svc.fetchDataLastUpdated(budget(), 'OECD.SDD.TPS,DSD_EMPTY@DF_EMPTY', '1.0'),
    ).resolves.toEqual({ kind: 'absent' });
    await expect(
      svc.fetchDataLastUpdated(budget(), 'OECD.SDD.TPS,DSD_BAD@DF_BAD', '1.0'),
    ).resolves.toEqual({ kind: 'absent' });
  });

  it('returns { kind: "failed" } on non-404 errors and budget expiry, while propagating caller abort', async () => {
    const url = `${BASE}/contentconstraint/OECD.SDD.TPS/CR_A_DSD_LFS%40DF_IALFS_UNE_M/1.0?detail=allstubs`;
    http.route({ match: url, respond: () => new Response('Busy', { status: 503 }) });

    const svc = new OecdStructureService(BASE);
    await expect(
      svc.fetchDataLastUpdated(budget(), 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M', '1.0'),
    ).resolves.toEqual({ kind: 'failed' });

    const controller = new AbortController();
    controller.abort();
    await expect(
      svc.fetchDataLastUpdated(
        budget(controller.signal),
        'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M',
        '1.0',
      ),
    ).rejects.toThrow();

    vi.useFakeTimers({ now: 0 });
    const stalledSvc = new OecdStructureService(BASE);
    http.reset();
    http.route({ match: url, respond: (req) => stall(req) });
    const call = observe(
      stalledSvc.fetchDataLastUpdated(
        budget().within(1500),
        'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M',
        '1.0',
      ),
    );
    const { outcome } = await runUntil(call, 1500);
    expect(outcome).toEqual({ status: 'fulfilled', value: { kind: 'failed' } });
  });
});

// ── DEFAULT annotation & canonicalFlowRef ────────────────────────────────────

describe('OecdStructureService defaultSelection and canonicalFlowRef', () => {
  const http = createFetchMock();
  const BASE = 'https://fake.oecd.test';

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
  });

  afterEach(() => {
    http.restore();
  });

  function makeDsd(
    dimIds: string[],
    attrIds: string[],
    flow: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      data: {
        dataflows: [flow],
        dataStructures: [
          {
            id: 'DSD_TEST',
            dataStructureComponents: {
              ...(attrIds.length > 0
                ? { attributeList: { attributes: attrIds.map((id) => ({ id })) } }
                : {}),
              dimensionList: {
                dimensions: dimIds.map((id, position) => ({ id, position })),
                timeDimensions: [{ id: 'TIME_PERIOD' }],
              },
            },
          },
        ],
      },
    };
  }

  it('parses OECD.ELS.HD,DSD_SHA@DF_SHA and delegated OECD.DCD.FSD,DSD_CRS@DF_CRS DEFAULT annotations', async () => {
    const shaDims = [
      'REF_AREA',
      'FREQ',
      'MEASURE',
      'UNIT_MEASURE',
      'FINANCING_SCHEME',
      'FINANCING_SCHEME_REV',
      'FUNCTION',
      'MODE_PROVISION',
      'PROVIDER',
      'FACTOR_PROVISION',
      'ASSET_TYPE',
      'PRICE_BASE',
    ];
    const shaAttrs = [
      'BASE_PER',
      'CURRENCY',
      'OBS_STATUS',
      'OBS_STATUS2',
      'OBS_STATUS3',
      'UNIT_MULT',
      'DECIMALS',
    ];
    const crsDims = [
      'DONOR',
      'RECIPIENT',
      'SECTOR',
      'MEASURE',
      'CHANNEL',
      'MODALITY',
      'FLOW_TYPE',
      'PRICE_BASE',
      'MD_DIM',
      'MD_ID',
      'UNIT_MEASURE',
    ];
    const dcdRoot = `${BASE}/dcd-public/rest`;

    http.route(
      {
        match: `${BASE}/dataflow/OECD.ELS.HD/DSD_SHA@DF_SHA?references=datastructure`,
        respond: () =>
          Response.json(
            makeDsd(shaDims, shaAttrs, {
              agencyID: 'OECD.ELS.HD',
              id: 'DSD_SHA@DF_SHA',
              version: '1.1',
              annotations: [
                {
                  type: 'DEFAULT',
                  title:
                    'TIME_PERIOD_START=2015,FINANCING_SCHEME=_T,PROVIDER=_T,FUNCTION=_T,MEASURE=EXP_HEALTH,UNIT_MEASURE=PT_B1GQ',
                },
              ],
            }),
          ),
      },
      {
        match: `${BASE}/dataflow/OECD.DCD.FSD/DSD_CRS@DF_CRS?references=datastructure`,
        respond: () =>
          Response.json({
            data: {
              dataStructures: [],
              dataflows: [
                {
                  agencyID: 'OECD.DCD.FSD',
                  id: 'DSD_CRS@DF_CRS',
                  isExternalReference: true,
                  links: [
                    {
                      rel: 'external',
                      href: `${dcdRoot}/dataflow/OECD.DCD.FSD/DSD_CRS@DF_CRS/1.8`,
                    },
                  ],
                },
              ],
            },
          }),
      },
      {
        match: `${BASE}/datastructure/OECD.DCD.FSD/DSD_CRS`,
        respond: noResultsFound,
      },
      {
        match: `${dcdRoot}/dataflow/OECD.DCD.FSD/DSD_CRS@DF_CRS?references=datastructure`,
        respond: () =>
          Response.json(
            makeDsd(crsDims, ['OBS_STATUS'], {
              agencyID: 'OECD.DCD.FSD',
              id: 'DSD_CRS@DF_CRS',
              version: '1.8',
              annotations: [
                {
                  type: 'DEFAULT',
                  title:
                    'MD_DIM=_T,LASTNPERIODS=5,DONOR=DAC,SECTOR=1000,MEASURE=100,CHANNEL=_T,MODALITY=_T,FLOW_TYPE=D,PRICE_BASE=Q',
                },
              ],
            }),
          ),
      },
    );

    const svc = new OecdStructureService(BASE);
    const sha = await svc.fetchDataStructure(budget(), 'OECD.ELS.HD,DSD_SHA@DF_SHA');
    expect(sha.defaultSelection).toEqual({
      key: '..EXP_HEALTH.PT_B1GQ._T.._T.._T...',
      startPeriod: '2015',
    });

    const crs = await svc.fetchDataStructure(budget(), 'OECD.DCD.FSD,DSD_CRS@DF_CRS');
    expect(crs.defaultSelection).toEqual({
      key: 'DAC..1000.100._T._T.D.Q._T..',
      lastNPeriods: 5,
    });
  });

  it('resolves DEFAULT from fallbackMeta when a delegated flow is answered via direct /datastructure/', async () => {
    const stiRoot = `${BASE}/sti-public/rest`;
    http.route(
      {
        match: `${BASE}/dataflow/OECD.STI.PIE/DSD_ITIC@DF_ITIC?references=datastructure`,
        respond: () =>
          Response.json({
            data: {
              dataStructures: [],
              dataflows: [
                {
                  agencyID: 'OECD.STI.PIE',
                  id: 'DSD_ITIC@DF_ITIC',
                  version: '1.0',
                  isExternalReference: true,
                  annotations: [{ type: 'DEFAULT', title: 'FREQ=A,LASTNPERIODS=3' }],
                  links: [
                    {
                      rel: 'external',
                      href: `${stiRoot}/dataflow/OECD.STI.PIE/DSD_ITIC@DF_ITIC/1.0`,
                    },
                  ],
                },
              ],
            },
          }),
      },
      {
        match: `${BASE}/datastructure/OECD.STI.PIE/DSD_ITIC`,
        respond: () =>
          Response.json({
            data: {
              dataStructures: [
                {
                  id: 'DSD_ITIC',
                  dataStructureComponents: {
                    dimensionList: {
                      dimensions: [
                        { id: 'FREQ', position: 0 },
                        { id: 'REF_AREA', position: 1 },
                      ],
                    },
                  },
                },
              ],
            },
          }),
      },
    );

    const svc = new OecdStructureService(BASE);
    const dsd = await svc.fetchDataStructure(budget(), 'OECD.STI.PIE,DSD_ITIC@DF_ITIC');
    expect(dsd.defaultSelection).toEqual({ key: 'A.', lastNPeriods: 3 });
  });

  it('handles keyword-only, whitespace, attribute skipping, LASTNOBSERVATIONS suppression, and malformed entries', async () => {
    const cases: Array<[string, Record<string, unknown> | undefined]> = [
      ['LASTNPERIODS=1', { lastNPeriods: 1 }],
      [
        'TIME_PERIOD_START=2018,TIME_PERIOD_END=2025,LASTNOBSERVATIONS=1',
        { startPeriod: '2018', endPeriod: '2025' },
      ],
      ['LASTNOBSERVATIONS=4', { lastNObservations: 4 }],
      [' FREQ = A , REF_AREA = USA+CAN , OBS_STATUS = A ', { key: 'A.USA+CAN' }],
      ['OBS_STATUS=A', undefined],
      ['BAD_ENTRY_NO_EQUALS', undefined],
      ['FREQ=A,UNKNOWN_DIM=1', undefined],
      ['startPeriod=2020', undefined],
      ['TIME_PERIOD=2020+2030', undefined],
      ['REF_AREA=USA++CAN', undefined],
      ['REF_AREA=REF_AREA=USA', undefined],
      ['LASTNPERIODS=0', undefined],
      ['LASTNOBSERVATIONS=abc', undefined],
      ['TIME_PERIOD_END=2025,LASTNOBSERVATIONS=abc', undefined],
      ['FREQ=A,FREQ=Q', undefined],
      ['LASTNPERIODS=1,LASTNPERIODS=5', undefined],
      ['FREQ=', undefined],
    ];

    const svc = new OecdStructureService(BASE);
    for (const [idx, [title, expected]] of cases.entries()) {
      const flowRef = `OECD.SDD.NAD,DSD_CASE@DF_CASE_${idx}`;
      http.route({
        match: `${BASE}/dataflow/OECD.SDD.NAD/DSD_CASE@DF_CASE_${idx}?references=datastructure`,
        respond: () =>
          Response.json(
            makeDsd(['FREQ', 'REF_AREA'], ['OBS_STATUS'], {
              agencyID: 'OECD.SDD.NAD',
              id: `DSD_CASE@DF_CASE_${idx}`,
              annotations: [{ type: 'DEFAULT', title }],
            }),
          ),
      });
      const dsd = await svc.fetchDataStructure(budget(), flowRef);
      expect(dsd.defaultSelection, `case: ${title}`).toEqual(expected);
    }
  });

  it('sets canonicalFlowRef from matching dataflows[0] and ignores mismatched or malformed ids', async () => {
    http.route(
      {
        match: `${BASE}/dataflow/oecd.sdd.tps/dsd_lfs@df_ialfs_une_m?references=datastructure`,
        respond: () =>
          Response.json(
            makeDsd(['FREQ'], [], {
              agencyID: 'OECD.SDD.TPS',
              id: 'DSD_LFS@DF_IALFS_UNE_M',
            }),
          ),
      },
      {
        match: `${BASE}/dataflow/oecd.sdd.tps/dsd_other@df_other?references=datastructure`,
        respond: () =>
          Response.json(
            makeDsd(['FREQ'], [], {
              agencyID: 'OECD.SDD.TPS',
              id: 'DSD_DIFFERENT@DF_DIFFERENT',
            }),
          ),
      },
    );

    const svc = new OecdStructureService(BASE);
    const matched = await svc.fetchDataStructure(budget(), 'oecd.sdd.tps, dsd_lfs@df_ialfs_une_m');
    expect(matched.flowRef).toBe('oecd.sdd.tps,dsd_lfs@df_ialfs_une_m');
    expect(matched.canonicalFlowRef).toBe('OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M');

    const mismatched = await svc.fetchDataStructure(budget(), 'oecd.sdd.tps,dsd_other@df_other');
    expect(mismatched.canonicalFlowRef).toBeUndefined();
  });
});

// ── StructureRead extensions (accept, allowNoContent) & peekCachedDataflows ──

describe('OecdStructureService StructureRead extensions and peekCachedDataflows', () => {
  const http = createFetchMock();
  const BASE = 'https://fake.oecd.test';

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
  });

  afterEach(() => {
    http.restore();
  });

  it('sends custom accept header and isolates ResponseCache entries by accept + url', async () => {
    const customAccept = 'application/vnd.sdmx.structure+json;version=2.0';
    const targetUrl = `${BASE}/dataflow/OECD.SDD.NAD/DSD_NAAG@DF_NAAG_I`;
    http.route({
      match: targetUrl,
      respond: (request) => {
        const accept = request.headers.get('accept');
        return cacheableJson({ seenAccept: accept });
      },
    });

    const svc = new OecdStructureService(BASE);
    const defaultRes = await svc.readStructure(budget(), {
      attempts: 'once',
      decode: (payload) => payload as { seenAccept: string },
      failureMessage: 'Failed default read',
      url: targetUrl,
    });
    const customRes = await svc.readStructure(budget(), {
      accept: customAccept,
      attempts: 'once',
      decode: (payload) => payload as { seenAccept: string },
      failureMessage: 'Failed custom read',
      url: targetUrl,
    });
    const defaultAgain = await svc.readStructure(budget(), {
      attempts: 'once',
      decode: (payload) => payload as { seenAccept: string },
      failureMessage: 'Failed default cached read',
      url: targetUrl,
    });
    const customAgain = await svc.readStructure(budget(), {
      accept: customAccept,
      attempts: 'once',
      decode: (payload) => payload as { seenAccept: string },
      failureMessage: 'Failed custom cached read',
      url: targetUrl,
    });

    expect(defaultRes.seenAccept).toBe('application/vnd.sdmx.structure+json;version=1.0');
    expect(customRes.seenAccept).toBe(customAccept);
    expect(defaultAgain).toEqual(defaultRes);
    expect(customAgain).toEqual(customRes);
    expect(http.calls).toHaveLength(2);
  });

  it('invokes decode(undefined) and caches 204 responses only when allowNoContent is true', async () => {
    const url = `${BASE}/metadata/structure/OECD.SDD.NAD/MSD_TEST`;
    http.route({
      match: url,
      respond: () =>
        new Response(null, {
          status: 204,
          headers: { 'cache-control': 'public,max-age=7200' },
        }),
    });

    const svc = new OecdStructureService(BASE);
    const decodeSpy = vi.fn((payload: unknown) => (payload === undefined ? 'empty-204' : 'body'));

    const first = await svc.readStructure(budget(), {
      allowNoContent: true,
      attempts: 'once',
      decode: decodeSpy,
      failureMessage: 'Failed 204 read',
      url,
    });
    const second = await svc.readStructure(budget(), {
      allowNoContent: true,
      attempts: 'once',
      decode: decodeSpy,
      failureMessage: 'Failed 204 cached read',
      url,
    });

    expect(first).toBe('empty-204');
    expect(second).toBe('empty-204');
    expect(decodeSpy).toHaveBeenCalledTimes(1);
    expect(decodeSpy).toHaveBeenCalledWith(undefined);
    expect(http.calls).toHaveLength(1);

    // Without allowNoContent, a 204 response still fails as SerializationError (empty non-JSON body).
    const strictSvc = new OecdStructureService(BASE);
    await expect(
      strictSvc.readStructure(budget(), {
        attempts: 'once',
        decode: (payload) => payload,
        failureMessage: 'Failed strict read',
        url,
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.SerializationError });
  });

  it('peeks warm cached dataflows for all agencies or one agency without issuing requests', async () => {
    const agencyUrl = `${BASE}/dataflow/OECD.SDD.NAD`;
    http.route(
      {
        match: agencyUrl,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.SDD.NAD',
                  id: 'DSD_NAAG@DF_NAAG_I',
                  version: '1.4',
                  name: 'National Accounts at a Glance',
                },
              ],
            },
          }),
      },
      {
        match: `${BASE}/dataflow`,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.SDD.NAD',
                  id: 'DSD_NAAG@DF_NAAG_I',
                  version: '1.4',
                  name: 'National Accounts at a Glance',
                },
                {
                  agencyID: 'OECD.ELS.HD',
                  id: 'DSD_SHA@DF_SHA',
                  version: 'invalid-ver',
                  name: 'Health Expenditure',
                },
              ],
            },
          }),
      },
    );

    const svc = new OecdStructureService(BASE);
    expect(svc.peekCachedDataflows()).toBeUndefined();
    expect(svc.peekCachedDataflows('OECD.SDD.NAD')).toBeUndefined();
    expect(svc.peekCachedDataflows('OECD/../bad')).toBeUndefined();
    expect(http.calls).toHaveLength(0);

    const all = await svc.fetchDataflows(budget());
    expect(all[0]?.version).toBe('1.4');
    expect(all[1]?.version).toBeUndefined();
    expect(svc.peekCachedDataflows()).toEqual(all);
    expect(svc.peekCachedDataflows('OECD.SDD.NAD')).toBeUndefined();
    expect(http.calls).toHaveLength(1);

    const scoped = await svc.fetchDataflows(budget(), 'OECD.SDD.NAD');
    expect(svc.peekCachedDataflows('OECD.SDD.NAD')).toEqual(scoped);
    expect(http.calls).toHaveLength(2);
  });
});

// ── OECD topics (OECD:OECDCS1 categoryscheme + categorisation/all) (#98) ─────

describe('OecdStructureService topics (#98)', () => {
  const http = createFetchMock();
  const BASE = 'https://fake.oecd.test';

  const SAMPLE_CATEGORY_SCHEME = {
    data: {
      categorySchemes: [
        {
          id: 'OECDCS1',
          agencyID: 'OECD',
          version: '5.4',
          categories: [
            {
              id: 'AGR',
              name: 'Agriculture and fisheries',
              categories: [
                {
                  id: 'AGR_TRD',
                  name: 'Agricultural trade and markets',
                  categories: [
                    {
                      id: 'AGR_TRD_OUT',
                      name: 'Agricultural market outlook (OECD-FAO agricultural outlook)',
                    },
                  ],
                },
              ],
            },
            {
              id: 'ECO',
              name: { en: 'Economy' },
              categories: [
                {
                  id: 'ECO_NAD',
                  name: 'National accounts',
                  categories: [
                    {
                      id: 'ECO_NAD_GNF',
                      name: 'Government non-financial accounts',
                      categories: [{ id: 'ECO_NAD_GNF_PNS', name: 'Pensions' }],
                    },
                    {
                      id: 'ECO_NAD_FBS',
                      name: 'Financial balance sheets',
                      categories: [{ id: 'ECO_NAD_FBS_PNS', name: 'Pensions' }],
                    },
                  ],
                },
              ],
            },
            {
              id: 'FIN',
              name: 'Finance and investment',
              categories: [
                {
                  id: 'FIN_PIN',
                  name: 'Pensions and insurance',
                  categories: [{ id: 'FIN_PIN_PEN', name: 'Pensions' }],
                },
              ],
            },
            {
              id: 'GEO',
              name: 'Regional, rural and urban development',
              categories: [{ id: 'GEO_URB', name: 'Cities and functional urban areas' }],
            },
            {
              id: 'TRD',
              name: 'Trade',
              categories: [
                {
                  id: 'TRD_MRK',
                  name: 'Agricultural trade and markets',
                  categories: [
                    {
                      id: 'TRD_MRK_OUT',
                      name: 'Agricultural market outlook (OECD-FAO Agricultural Outlook)',
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const SAMPLE_CATEGORISATIONS = {
    data: {
      categorisations: [
        // Exact catalog version 1.2 replaces stale 1.0 topic (must NOT merge)
        {
          source: 'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.ECO:DSD_A@DF_A(1.0)',
          target: 'urn:sdmx:org.sdmx.infomodel.categoryscheme.Category=OECD:OECDCS1(5.4).TRD',
        },
        {
          source: 'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.ECO:DSD_A@DF_A(1.2)',
          target:
            'urn:sdmx:org.sdmx.infomodel.categoryscheme.Category=OECD:OECDCS1(5.4).ECO.ECO_NAD.ECO_NAD_GNF.ECO_NAD_GNF_PNS',
        },
        // Catalog version 1.6 absent; must pick highest numeric version 1.4 over 1.2 (DSD_FUA_CLIM@DF_DROUGHT pattern)
        {
          source:
            'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.CFE.EDS:DSD_FUA_CLIM@DF_DROUGHT(1.2)',
          target: 'urn:sdmx:org.sdmx.infomodel.categoryscheme.Category=OECD:OECDCS1(5.4).TRD',
        },
        {
          source:
            'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.CFE.EDS:DSD_FUA_CLIM@DF_DROUGHT(1.4)',
          target:
            'urn:sdmx:org.sdmx.infomodel.categoryscheme.Category=OECD:OECDCS1(5.4).GEO.GEO_URB',
        },
        // Numeric version ordering: 1.14 must beat 1.9 (lexicographically "1.9" > "1.14")
        {
          source: 'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.FIN:DSD_NUM@DF_NUM(1.9)',
          target: 'urn:sdmx:org.sdmx.infomodel.categoryscheme.Category=OECD:OECDCS1(5.4).TRD',
        },
        {
          source:
            'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.FIN:DSD_NUM@DF_NUM(1.14)',
          target:
            'urn:sdmx:org.sdmx.infomodel.categoryscheme.Category=OECD:OECDCS1(5.4).FIN.FIN_PIN.FIN_PIN_PEN',
        },
        // Dangling path (not in OECDCS1) must be ignored
        {
          source:
            'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.CFE.EDS:DSD_FUA_CLIM@DF_DROUGHT(1.6)',
          target:
            'urn:sdmx:org.sdmx.infomodel.categoryscheme.Category=OECD:OECDCS1(5.4).DELETED.PATH',
        },
        // Non-Dataflow source and non-OECDCS1 target must be ignored
        {
          source: 'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.ECO:DSD_A(1.2)',
          target: 'urn:sdmx:org.sdmx.infomodel.categoryscheme.Category=OECD:OECDCS1(5.4).ECO',
        },
        {
          source: 'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.ECO:DSD_OTHER@DF_X(1.0)',
          target: 'urn:sdmx:org.sdmx.infomodel.categoryscheme.Category=ESTAT:OTHER(1.0).FOO',
        },
      ],
    },
  };

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
  });

  afterEach(() => {
    http.restore();
  });

  it('compares dot-separated numeric SDMX versions numerically', () => {
    expect(compareSdmxVersion('1.14', '1.9')).toBeGreaterThan(0);
    expect(compareSdmxVersion('1.9', '1.14')).toBeLessThan(0);
    expect(compareSdmxVersion('2.0', '1.99')).toBeGreaterThan(0);
    expect(compareSdmxVersion('1.2.1', '1.2')).toBeGreaterThan(0);
    expect(compareSdmxVersion('1.4', '1.2')).toBeGreaterThan(0);
    expect(compareSdmxVersion('1.0', '1.0')).toBe(0);
  });

  it('parses recursive 4-level OECDCS1 tree, repeated folded names, and version-resolved categorisations', async () => {
    http.route(
      {
        match: `${BASE}/categoryscheme/OECD/OECDCS1`,
        respond: () =>
          Response.json(SAMPLE_CATEGORY_SCHEME, {
            headers: { 'cache-control': 'public,max-age=7200' },
          }),
      },
      {
        match: `${BASE}/categorisation/all`,
        respond: () =>
          Response.json(SAMPLE_CATEGORISATIONS, {
            headers: { 'cache-control': 'public,max-age=7200' },
          }),
      },
    );

    const svc = new OecdStructureService(BASE);
    const index = await svc.fetchTopicsIndex(budget(), 'retry');

    expect(index.tree.topTopics.map((t) => t.path)).toEqual(['AGR', 'ECO', 'FIN', 'GEO', 'TRD']);
    // 4-level recursive descendants from ECO include ECO_NAD_GNF_PNS and ECO_NAD_FBS_PNS
    expect(
      index.tree.descendantsByPath.get('ECO')?.has('ECO.ECO_NAD.ECO_NAD_GNF.ECO_NAD_GNF_PNS'),
    ).toBe(true);
    expect(
      index.tree.descendantsByPath.get('ECO')?.has('ECO.ECO_NAD.ECO_NAD_FBS.ECO_NAD_FBS_PNS'),
    ).toBe(true);
    // Repeated folded names: Pensions x3 and case-differing Agricultural market outlook x2
    expect(index.tree.byFoldedName.get('pensions')?.map((t) => t.path)).toEqual([
      'ECO.ECO_NAD.ECO_NAD_GNF.ECO_NAD_GNF_PNS',
      'ECO.ECO_NAD.ECO_NAD_FBS.ECO_NAD_FBS_PNS',
      'FIN.FIN_PIN.FIN_PIN_PEN',
    ]);
    expect(
      index.tree.byFoldedName
        .get('agricultural market outlook (oecd-fao agricultural outlook)')
        ?.map((t) => t.path),
    ).toEqual(['AGR.AGR_TRD.AGR_TRD_OUT', 'TRD.TRD_MRK.TRD_MRK_OUT']);

    // Exact catalog version 1.2 does NOT merge removed 1.0 topic TRD
    expect(index.topicsFor({ flowRef: 'OECD.ECO,DSD_A@DF_A', version: '1.2' })).toEqual([
      { path: 'ECO.ECO_NAD.ECO_NAD_GNF.ECO_NAD_GNF_PNS', name: 'Pensions' },
    ]);
    // Catalog 1.6 has only dangling path -> ignored, falls back to highest valid 1.4 (not 1.2)
    expect(
      index.topicsFor({ flowRef: 'OECD.CFE.EDS,DSD_FUA_CLIM@DF_DROUGHT', version: '1.6' }),
    ).toEqual([{ path: 'GEO.GEO_URB', name: 'Cities and functional urban areas' }]);
    // Catalog 2.0 absent -> numeric 1.14 beats 1.9
    expect(index.topicsFor({ flowRef: 'OECD.FIN,DSD_NUM@DF_NUM', version: '2.0' })).toEqual([
      { path: 'FIN.FIN_PIN.FIN_PIN_PEN', name: 'Pensions' },
    ]);
    // Uncategorized / non-OECDCS1 flow -> empty
    expect(index.topicsFor({ flowRef: 'OECD.ECO,DSD_OTHER@DF_X', version: '1.0' })).toEqual([]);

    // Second call hits ResponseCache for both endpoints (still 2 total HTTP calls)
    const cached = await svc.fetchTopicsIndex(budget(), 'once');
    expect(cached.tree.topTopics).toHaveLength(5);
    expect(http.calls).toHaveLength(2);
    // buildTopicsIndex works directly from cached components too
    expect(
      buildTopicsIndex(index.tree, index.categorisations).topicsFor({
        flowRef: 'OECD.FIN,DSD_NUM@DF_NUM',
        version: '2.0',
      }),
    ).toEqual([{ path: 'FIN.FIN_PIN.FIN_PIN_PEN', name: 'Pensions' }]);
  });

  it('aborts sibling topic read when one fails and propagates caller abort', async () => {
    const requests: Request[] = [];
    http.route(
      {
        match: `${BASE}/categoryscheme/OECD/OECDCS1`,
        respond: (request) => {
          requests.push(request);
          return new Response('bad gateway', { status: 502 });
        },
      },
      {
        match: `${BASE}/categorisation/all`,
        respond: (request) => {
          requests.push(request);
          return stall(request);
        },
      },
    );

    const svc = new OecdStructureService(BASE);
    await expect(svc.fetchTopicsIndex(budget(), 'once')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
    const catReq = requests.find((r) => r.url.endsWith('/categorisation/all'));
    expect(catReq?.signal.aborted).toBe(true);

    // Caller abort propagates as RequestCancelled
    const caller = new AbortController();
    caller.abort();
    await expect(svc.fetchTopicsIndex(budget(caller.signal), 'once')).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
  });
});

// ── Related dataflows (RELATED_DATA annotation + warm peek + v2 stubs) (#99) ─

describe('OecdStructureService related_dataflows (#99)', () => {
  const http = createFetchMock();
  const BASE = 'https://fake.oecd.test';
  const DELEGATED = 'https://fake.oecd.test/sti-public/rest';

  function dsdWith(dataflows: unknown[]) {
    return {
      data: {
        dataflows,
        dataStructures: [
          {
            id: 'DSD_REL',
            dataStructureComponents: {
              dimensionList: {
                dimensions: [{ id: 'FREQ', position: 0, name: 'Frequency' }],
              },
            },
          },
        ],
      },
    };
  }

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
  });

  afterEach(() => {
    vi.useRealTimers();
    http.restore();
  });

  it('parses V2/v2 RELATED_DATA, strips self-links and invalid segments, deduplicates in order, and ignores categoryscheme links', async () => {
    http.route(
      {
        match: `${BASE}/dataflow/OECD.CTP.TPS/DSD_ETR@DF_ETR_XBRD?references=datastructure`,
        respond: () =>
          Response.json(
            dsdWith([
              {
                agencyID: 'OECD.CTP.TPS',
                id: 'DSD_ETR@DF_ETR_XBRD',
                annotations: [
                  {
                    type: 'RELATED_DATA',
                    title: 'categoryscheme/OECD/OECDCS1/all/TAX?references=dataflow',
                  },
                  {
                    type: 'RELATED_DATA',
                    title: 'categoryscheme/OECD/OECDCS1/latest/TAX?references=dataflow',
                  },
                  {
                    type: 'RELATED_DATA',
                    title: 'v2/structure/dataflow/../evil/DSD_A@DF_A/latest',
                  },
                  {
                    type: 'RELATED_DATA',
                    title:
                      'v2/structure/dataflow/,/DSD_RDTAX@DF_RDTAX,..,@BAD,DSD@,DSD_A@DF_B?x=1,dsd_etr@df_etr_xbrd,DSD_RDTAX@DF_RDTAX,DF_BARE_TARGET/latest',
                  },
                ],
              },
            ]),
          ),
      },
      {
        match: `${BASE}/dataflow/OECD.SDD.NAD/DSD_NAMAIN10@DF_TABLE4_PPP_P31S14?references=datastructure`,
        respond: () =>
          Response.json(
            dsdWith([
              {
                agencyID: 'OECD.SDD.NAD',
                id: 'DSD_NAMAIN10@DF_TABLE4_PPP_P31S14',
                annotations: [
                  {
                    type: 'RELATED_DATA',
                    title:
                      'V2/structure/dataflow/OECD.SDD.NAD/DSD_NAMAIN10@DF_TABLE4_PPP_P31S14/latest',
                  },
                ],
              },
            ]),
          ),
      },
    );

    const svc = new OecdStructureService(BASE);
    const parsed = await svc.fetchDataStructure(budget(), 'OECD.CTP.TPS,DSD_ETR@DF_ETR_XBRD');
    expect(parsed.relatedData).toEqual([{ id: 'DSD_RDTAX@DF_RDTAX' }, { id: 'DF_BARE_TARGET' }]);

    // Self-only flow omits relatedData completely
    const selfOnly = await svc.fetchDataStructure(
      budget(),
      'OECD.SDD.NAD,DSD_NAMAIN10@DF_TABLE4_PPP_P31S14',
    );
    expect(selfOnly.relatedData).toBeUndefined();
    expect('relatedData' in selfOnly).toBe(false);
  });

  it('carries RELATED_DATA through fallbackMeta on delegated flows when delegated root omits it', async () => {
    const flowRef = 'OECD.SDD.TPS,DSD_BIMTS@DF_BIMTS_HS2017_4D';
    const flowPath = '/dataflow/OECD.SDD.TPS/DSD_BIMTS@DF_BIMTS_HS2017_4D?references=datastructure';
    http.route(
      {
        match: `${BASE}${flowPath}`,
        respond: () =>
          cacheableJson({
            data: {
              dataStructures: [],
              dataflows: [
                {
                  agencyID: 'OECD.SDD.TPS',
                  id: 'DSD_BIMTS@DF_BIMTS_HS2017_4D',
                  version: '1.0',
                  isExternalReference: true,
                  annotations: [
                    {
                      type: 'RELATED_DATA',
                      title:
                        'V2/structure/dataflow/OECD.SDD.TPS/DSD_BIMTS@DF_BIMTS_CPA_2_1,DSD_BIMTS@DF_BIMTS_HS2017_2D,DSD_BIMTS_6D@DF_BIMTS_HS2017_6D/latest',
                    },
                  ],
                  links: [
                    {
                      rel: 'external',
                      href: `${DELEGATED}/dataflow/OECD.SDD.TPS/DSD_BIMTS@DF_BIMTS_HS2017_4D/1.0`,
                    },
                  ],
                },
              ],
            },
          }),
      },
      {
        match: `${BASE}/datastructure/OECD.SDD.TPS/DSD_BIMTS`,
        respond: () => noResultsFound(),
      },
      {
        match: `${DELEGATED}${flowPath}`,
        respond: () =>
          cacheableJson(
            dsdWith([
              {
                agencyID: 'OECD.SDD.TPS',
                id: 'DSD_BIMTS@DF_BIMTS_HS2017_4D',
                version: '1.0',
                name: 'BIMTS HS 2017 4-digit',
                // Delegated root omits RELATED_DATA — must fall back to /public/rest stub!
              },
            ]),
          ),
      },
    );

    const svc = new OecdStructureService(BASE);
    const first = await svc.fetchDataStructure(budget(), flowRef);
    const second = await svc.fetchDataStructure(budget(), flowRef);

    expect(first.name).toBe('BIMTS HS 2017 4-digit');
    expect(first.relatedData).toEqual([
      { agencyId: 'OECD.SDD.TPS', id: 'DSD_BIMTS@DF_BIMTS_CPA_2_1' },
      { agencyId: 'OECD.SDD.TPS', id: 'DSD_BIMTS@DF_BIMTS_HS2017_2D' },
      { agencyId: 'OECD.SDD.TPS', id: 'DSD_BIMTS_6D@DF_BIMTS_HS2017_6D' },
    ]);
    expect(second.relatedData).toEqual(first.relatedData);
    expect(http.calls).toHaveLength(3);
  });

  it('resolves via warm catalog peek (all-agency and per-agency) with 0 requests, and falls back to cached v2 stub read preserving annotation order', async () => {
    const allCatalogUrl = `${BASE}/dataflow`;
    const agencyCatalogUrl = `${BASE}/dataflow/OECD.SDD.NAD`;
    const explicitStubUrl = `${BASE}/v2/structure/dataflow/OECD.SDD.NAD/DSD_EGDNA_CONS_MSI@DF_CONS_MSI,DSD_EGDNA_CONS_INC@DF_CONS_INC/latest?detail=allstubs`;
    const wildcardStubUrl = `${BASE}/v2/structure/dataflow/*/DSD_RDTAX@DF_RDTAX,DSD_ETR@DF_ETR_BASELINE/latest?detail=allstubs`;

    http.route(
      {
        match: allCatalogUrl,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.STI.STP',
                  id: 'DSD_RDTAX@DF_RDTAX',
                  name: 'R&D tax expenditure',
                },
                {
                  agencyID: 'OECD.CTP.TPS',
                  id: 'DSD_ETR@DF_ETR_BASELINE',
                  name: 'Effective tax rates - Baseline',
                },
              ],
            },
          }),
      },
      {
        match: agencyCatalogUrl,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.SDD.NAD',
                  id: 'DSD_EGDNA_CONS_INC@DF_CONS_INC',
                  name: 'Household consumption by income quintile',
                },
                {
                  agencyID: 'OECD.SDD.NAD',
                  id: 'DSD_EGDNA_CONS_MSI@DF_CONS_MSI',
                  name: 'Household consumption by main source of income',
                },
              ],
            },
          }),
      },
      {
        match: explicitStubUrl,
        respond: () =>
          Response.json(
            {
              data: {
                dataflows: [
                  {
                    agencyID: 'OECD.SDD.NAD',
                    id: 'DSD_EGDNA_CONS_INC@DF_CONS_INC',
                    name: 'Household consumption by income quintile',
                    version: '1.0',
                  },
                  {
                    agencyID: 'OECD.SDD.NAD',
                    id: 'DSD_EGDNA_CONS_MSI@DF_CONS_MSI',
                    name: 'Household consumption by main source of income',
                    version: '1.0',
                  },
                ],
              },
            },
            { headers: { 'cache-control': 'public,max-age=7200' } },
          ),
      },
      {
        match: wildcardStubUrl,
        respond: () =>
          Response.json(
            {
              data: {
                dataflows: [
                  {
                    agencyID: 'OECD.CTP.TPS',
                    id: 'DSD_ETR@DF_ETR_BASELINE',
                    name: 'Effective tax rates - Baseline',
                    version: '2.1',
                  },
                  {
                    agencyID: 'OECD.STI.STP',
                    id: 'DSD_RDTAX@DF_RDTAX',
                    name: 'R&D tax expenditure',
                    version: '1.0',
                  },
                ],
              },
            },
            { headers: { 'cache-control': 'public,max-age=7200' } },
          ),
      },
    );

    // 1. Cold explicit-agency stub read preserves annotation order (MSI before INC) and caches
    const coldSvc = new OecdStructureService(BASE);
    const explicitLinks = [
      { agencyId: 'OECD.SDD.NAD', id: 'DSD_EGDNA_CONS_MSI@DF_CONS_MSI' },
      { agencyId: 'OECD.SDD.NAD', id: 'DSD_EGDNA_CONS_INC@DF_CONS_INC' },
    ];
    const coldExplicit = await coldSvc.resolveRelatedDataflows(
      budget(),
      'OECD.SDD.NAD,DSD_EGDNA_CONS_HHT@DF_CONS_HHT',
      explicitLinks,
    );
    expect(coldExplicit).toEqual({
      kind: 'read',
      related: [
        {
          flowRef: 'OECD.SDD.NAD,DSD_EGDNA_CONS_MSI@DF_CONS_MSI',
          name: 'Household consumption by main source of income',
        },
        {
          flowRef: 'OECD.SDD.NAD,DSD_EGDNA_CONS_INC@DF_CONS_INC',
          name: 'Household consumption by income quintile',
        },
      ],
    });
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.request.headers.get('accept')).toBe(
      'application/vnd.sdmx.structure+json;version=2.0',
    );
    await coldSvc.resolveRelatedDataflows(
      budget(),
      'OECD.SDD.NAD,DSD_EGDNA_CONS_HHT@DF_CONS_HHT',
      explicitLinks,
    );
    expect(http.calls).toHaveLength(1);

    // 2. Warm single-agency catalog resolves explicit links with 0 stub requests
    const agencySvc = new OecdStructureService(BASE);
    await agencySvc.fetchDataflows(budget(), 'OECD.SDD.NAD');
    const callsBeforeAgencyPeek = http.calls.length;
    const agencyResolved = await agencySvc.resolveRelatedDataflows(
      budget(),
      'OECD.SDD.NAD,DSD_EGDNA_CONS_HHT@DF_CONS_HHT',
      explicitLinks,
    );
    expect(http.calls).toHaveLength(callsBeforeAgencyPeek);
    expect(agencyResolved).toEqual(coldExplicit);

    // 3. Warm all-agency catalog resolves cross-agency bare-comma links with 0 stub requests
    const allSvc = new OecdStructureService(BASE);
    await allSvc.fetchDataflows(budget());
    const callsBeforeAllPeek = http.calls.length;
    const allResolved = await allSvc.resolveRelatedDataflows(
      budget(),
      'OECD.CTP.TPS,DSD_ETR@DF_ETR_XBRD',
      [{ id: 'DSD_RDTAX@DF_RDTAX' }, { id: 'DSD_ETR@DF_ETR_BASELINE' }],
    );
    expect(http.calls).toHaveLength(callsBeforeAllPeek);
    expect(allResolved).toEqual({
      kind: 'read',
      related: [
        { flowRef: 'OECD.STI.STP,DSD_RDTAX@DF_RDTAX', name: 'R&D tax expenditure' },
        { flowRef: 'OECD.CTP.TPS,DSD_ETR@DF_ETR_BASELINE', name: 'Effective tax rates - Baseline' },
      ],
    });
  });

  it('degrades stub timeout/HTTP failure keeping explicit-agency flow_refs and omitting bare-comma links, while propagating caller abort', async () => {
    vi.useFakeTimers({ now: 0 });
    const mixedUrl = `${BASE}/v2/structure/dataflow/*/DSD_EXPLICIT@DF_EXP,DSD_BARE@DF_BARE/latest?detail=allstubs`;
    http.route({ match: mixedUrl, respond: (req) => stall(req) });

    const svc = new OecdStructureService(BASE);
    const links = [
      { agencyId: 'OECD.SDD.NAD', id: 'DSD_EXPLICIT@DF_EXP' },
      { id: 'DSD_BARE@DF_BARE' },
    ];
    const pending = svc.resolveRelatedDataflows(
      budget().within(1500),
      'OECD.SDD.NAD,DSD_SELF@DF_SELF',
      links,
    );
    await vi.advanceTimersByTimeAsync(1500);
    const degraded = await pending;
    expect(degraded).toEqual({
      kind: 'degraded',
      related: [{ flowRef: 'OECD.SDD.NAD,DSD_EXPLICIT@DF_EXP' }],
    });

    // Caller abort propagates as RequestCancelled
    const caller = new AbortController();
    queueMicrotask(() => caller.abort());
    const aborted = observe(
      svc.resolveRelatedDataflows(
        budget(caller.signal).within(1500),
        'OECD.SDD.NAD,DSD_SELF@DF_SELF',
        links,
      ),
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(await rejectionOf(aborted)).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });
});

// ── Archived OECD dataflows (#95) ─────────────────────────────────────────────

describe('OecdStructureService archived OECD dataflows (#95)', () => {
  const PUBLIC_BASE = 'https://sdmx.oecd.test/public/rest';
  const ARCHIVE_ROOT = 'https://sdmx.oecd.test/archive/rest';
  const http = createFetchMock();

  const EO83_DSD = {
    data: {
      dataflows: [
        {
          id: 'DF_EO83_OUTLOOK83',
          version: '1.0',
          agencyID: 'OECD',
          name: 'Economic Outlook No 83 - June 2008 - Public version',
          structure:
            'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD:DSD_EO83_OUTLOOK83(1.0)',
        },
      ],
      dataStructures: [
        {
          id: 'DSD_EO83_OUTLOOK83',
          version: '1.0',
          agencyID: 'OECD',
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
                {
                  id: 'VARIABLE',
                  position: 1,
                  conceptIdentity:
                    'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD:CS_EO83_OUTLOOK83(1.0).VARIABLE',
                  localRepresentation: {
                    enumeration:
                      'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=OECD:CL_EO83_OUTLOOK83__VARIABLE(1.0)',
                  },
                },
                {
                  id: 'FREQUENCY',
                  position: 2,
                  conceptIdentity:
                    'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD:CS_EO83_OUTLOOK83(1.0).FREQUENCY',
                },
              ],
              timeDimensions: [
                {
                  id: 'TIME_PERIOD',
                  position: 3,
                  conceptIdentity:
                    'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=OECD:CS_EO83_OUTLOOK83(1.0).TIME',
                },
              ],
            },
          },
        },
      ],
    },
  };

  const EO83_CS = {
    data: {
      conceptSchemes: [
        {
          id: 'CS_EO83_OUTLOOK83',
          agencyID: 'OECD',
          version: '1.0',
          concepts: [
            { id: 'LOCATION', name: 'Country' },
            { id: 'VARIABLE', name: 'Variable' },
            { id: 'FREQUENCY', name: 'Frequency' },
            { id: 'TIME', name: 'Time' },
          ],
        },
      ],
    },
  };

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = PUBLIC_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('fetches and caches /archive/rest/dataflow/OECD/all/latest with archived: true and delegates fetchDataflows("oecd")', async () => {
    http.route({
      match: `${ARCHIVE_ROOT}/dataflow/OECD/all/latest`,
      respond: () =>
        cacheableJson({
          data: {
            dataflows: [
              {
                agencyID: 'OECD',
                id: 'DF_FDI_FLOW_PARTNER',
                version: '1.0',
                name: 'FDI flows by partner country',
                structure:
                  'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD:DSD_FDI_FLOW_PARTNER(1.0)',
              },
              {
                agencyID: 'OECD',
                id: 'DF_BLI',
                version: '1.0',
                name: 'Better Life Index',
                structure:
                  'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD:DSD_BLI(1.0)',
              },
            ],
          },
        }),
    });

    const svc = new OecdStructureService(PUBLIC_BASE);
    expect(svc.peekCachedArchivedDataflows()).toBeUndefined();

    const first = await svc.fetchArchivedDataflows(budget());
    expect(first).toEqual([
      {
        flowRef: 'OECD,DF_FDI_FLOW_PARTNER',
        agencyId: 'OECD',
        archived: true,
        flowId: 'DF_FDI_FLOW_PARTNER',
        dsdId: 'DSD_FDI_FLOW_PARTNER',
        name: 'FDI flows by partner country',
        version: '1.0',
      },
      {
        flowRef: 'OECD,DF_BLI',
        agencyId: 'OECD',
        archived: true,
        flowId: 'DF_BLI',
        dsdId: 'DSD_BLI',
        name: 'Better Life Index',
        version: '1.0',
      },
    ]);
    expect(http.calls).toHaveLength(1);

    // Warm cache serves repeat fetchArchivedDataflows, peekCachedDataflows('oecd'), and fetchDataflows('oecd') with 0 requests
    expect(svc.peekCachedArchivedDataflows()).toEqual(first);
    expect(svc.peekCachedDataflows('oecd')).toEqual(first);
    const second = await svc.fetchDataflows(budget(), 'oecd');
    expect(second).toEqual(first);
    expect(http.calls).toHaveLength(1);
  });

  it('routes OECD and lowercase oecd structure, concept scheme, versions, last-updated, and query structure to archiveRoot', async () => {
    http.route(
      {
        match: `${ARCHIVE_ROOT}/dataflow/OECD/DF_EO83_OUTLOOK83?references=datastructure`,
        respond: () => cacheableJson(EO83_DSD),
      },
      {
        match: `${ARCHIVE_ROOT}/conceptscheme/OECD/CS_EO83_OUTLOOK83/1.0`,
        respond: () => cacheableJson(EO83_CS),
      },
      {
        match: `${ARCHIVE_ROOT}/dataflow/OECD/DF_EO83_OUTLOOK83/all`,
        respond: () => cacheableJson({ data: { dataflows: EO83_DSD.data.dataflows } }),
      },
      {
        match: `${ARCHIVE_ROOT}/contentconstraint/OECD/CR_A_DF_EO83_OUTLOOK83/1.0?detail=allstubs`,
        respond: () =>
          cacheableJson({
            data: { contentConstraints: [{ validFrom: '2024-04-26T16:13:25Z' }] },
          }),
      },
    );

    const svc = new OecdStructureService(PUBLIC_BASE);
    const dsd = await svc.fetchDataStructure(budget(), 'oecd,DF_EO83_OUTLOOK83');
    expect(dsd).toMatchObject({
      agencyId: 'oecd',
      archived: true,
      canonicalFlowRef: 'OECD,DF_EO83_OUTLOOK83',
      dataRoot: ARCHIVE_ROOT,
      serviceRoot: ARCHIVE_ROOT,
      version: '1.0',
      name: 'Economic Outlook No 83 - June 2008 - Public version',
    });
    expect(dsd.dimensions.map((d) => [d.id, d.name])).toEqual([
      ['LOCATION', 'Country'],
      ['VARIABLE', 'Variable'],
      ['FREQUENCY', 'Frequency'],
    ]);
    expect(dsd.timeDimension).toEqual({ id: 'TIME_PERIOD', name: 'Time', position: 4 });

    // Canonical OECD ref shares cache entry with lowercase oecd (0 extra requests!)
    const qs = await svc.fetchQueryStructure(budget(), 'OECD,DF_EO83_OUTLOOK83');
    expect(qs).toEqual({
      archived: true,
      canonicalFlowRef: 'OECD,DF_EO83_OUTLOOK83',
      dimensionCount: 3,
      dimensionIds: ['LOCATION', 'VARIABLE', 'FREQUENCY'],
      dataRoot: ARCHIVE_ROOT,
      version: '1.0',
    });
    expect(http.calls).toHaveLength(2);

    // Direct fetchDataflowVersions / fetchDataLastUpdated without root arg default to archiveRoot
    expect(await svc.fetchDataflowVersions(budget(), 'oecd,DF_EO83_OUTLOOK83')).toEqual({
      kind: 'read',
      versions: ['1.0'],
    });
    expect(await svc.fetchDataLastUpdated(budget(), 'oecd,DF_EO83_OUTLOOK83', '1.0')).toEqual({
      kind: 'read',
      lastUpdated: '2024-04-26T16:13:25Z',
    });
    expect(http.calls.map((c) => c.request.url)).toEqual([
      `${ARCHIVE_ROOT}/dataflow/OECD/DF_EO83_OUTLOOK83?references=datastructure`,
      `${ARCHIVE_ROOT}/conceptscheme/OECD/CS_EO83_OUTLOOK83/1.0`,
      `${ARCHIVE_ROOT}/dataflow/OECD/DF_EO83_OUTLOOK83/all`,
      `${ARCHIVE_ROOT}/contentconstraint/OECD/CR_A_DF_EO83_OUTLOOK83/1.0?detail=allstubs`,
    ]);
  });

  it('keeps dual-listed non-OECD flows delegating to /archive/rest via /public/rest without archived: true', async () => {
    http.route(
      {
        match: `${PUBLIC_BASE}/dataflow/OECD.SDD.TPS/DSD_PDB@DF_PDB_LV?references=datastructure`,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.SDD.TPS',
                  id: 'DSD_PDB@DF_PDB_LV',
                  version: '1.0',
                  isExternalReference: true,
                  links: [
                    {
                      rel: 'external',
                      href: `${ARCHIVE_ROOT}/dataflow/OECD.SDD.TPS/DSD_PDB@DF_PDB_LV/1.0`,
                    },
                  ],
                },
              ],
            },
          }),
      },
      {
        match: `${PUBLIC_BASE}/datastructure/OECD.SDD.TPS/DSD_PDB`,
        respond: () => noResultsFound(),
      },
      {
        match: `${ARCHIVE_ROOT}/dataflow/OECD.SDD.TPS/DSD_PDB@DF_PDB_LV?references=datastructure`,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD.SDD.TPS',
                  id: 'DSD_PDB@DF_PDB_LV',
                  version: '1.0',
                  name: 'GDP per capita and productivity levels',
                },
              ],
              dataStructures: [
                {
                  id: 'DSD_PDB',
                  dataStructureComponents: {
                    dimensionList: {
                      dimensions: [{ id: 'REF_AREA', position: 0 }],
                    },
                  },
                },
              ],
            },
          }),
      },
    );

    const svc = new OecdStructureService(PUBLIC_BASE);
    const dsd = await svc.fetchDataStructure(budget(), 'OECD.SDD.TPS,DSD_PDB@DF_PDB_LV');
    expect(dsd.serviceRoot).toBe(ARCHIVE_ROOT);
    expect(dsd.dataRoot).toBe(ARCHIVE_ROOT);
    expect(dsd.archived).toBeUndefined();
  });

  it('resolves RELATED_DATA links pointing to archived OECD flows via archiveRoot stubs or warm archive cache', async () => {
    http.route(
      {
        match: `${ARCHIVE_ROOT}/v2/structure/dataflow/OECD/DF_FDI_FLOW_PARTNER/latest?detail=allstubs`,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD',
                  id: 'DF_FDI_FLOW_PARTNER',
                  version: '1.0',
                  name: 'FDI flows by partner country',
                },
              ],
            },
          }),
      },
      {
        match: `${ARCHIVE_ROOT}/dataflow/OECD/all/latest`,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                {
                  agencyID: 'OECD',
                  id: 'DF_FDI_FLOW_PARTNER',
                  version: '1.0',
                  name: 'FDI flows by partner country',
                  structure:
                    'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD:DSD_FDI_FLOW_PARTNER(1.0)',
                },
              ],
            },
          }),
      },
    );

    // Cold path uses archiveRoot v2 stub endpoint
    const coldSvc = new OecdStructureService(PUBLIC_BASE);
    const cold = await coldSvc.resolveRelatedDataflows(
      budget(),
      'OECD.DAF.INV,DSD_FDI@DF_FDI_FLOW_CTRY',
      [{ agencyId: 'OECD', id: 'DF_FDI_FLOW_PARTNER' }],
    );
    expect(cold).toEqual({
      kind: 'read',
      related: [{ flowRef: 'OECD,DF_FDI_FLOW_PARTNER', name: 'FDI flows by partner country' }],
    });
    expect(http.calls.map((c) => c.request.url)).toEqual([
      `${ARCHIVE_ROOT}/v2/structure/dataflow/OECD/DF_FDI_FLOW_PARTNER/latest?detail=allstubs`,
    ]);

    // Warm archive catalog resolves explicit OECD related link with 0 v2 stub requests
    const warmSvc = new OecdStructureService(PUBLIC_BASE);
    await warmSvc.fetchArchivedDataflows(budget());
    const callsBefore = http.calls.length;
    const warm = await warmSvc.resolveRelatedDataflows(
      budget(),
      'OECD.DAF.INV,DSD_FDI@DF_FDI_FLOW_CTRY',
      [{ agencyId: 'OECD', id: 'DF_FDI_FLOW_PARTNER' }],
    );
    expect(http.calls).toHaveLength(callsBefore);
    expect(warm).toEqual(cold);
  });

  it('uses archiveRoot for missing-edition lookup on archived flows', async () => {
    http.route(
      {
        match: `${ARCHIVE_ROOT}/dataflow/OECD/DF_EO83_OUTLOOK83/2.0?references=datastructure`,
        respond: () => noResultsFound(),
      },
      {
        match: `${ARCHIVE_ROOT}/dataflow/OECD/DF_EO83_OUTLOOK83?references=datastructure`,
        respond: () => cacheableJson(EO83_DSD),
      },
      {
        match: `${ARCHIVE_ROOT}/dataflow/OECD/DF_EO83_OUTLOOK83/all`,
        respond: () => cacheableJson({ data: { dataflows: EO83_DSD.data.dataflows } }),
      },
    );

    const svc = new OecdStructureService(PUBLIC_BASE);
    await expect(
      svc.fetchDataStructure(budget(), 'OECD,DF_EO83_OUTLOOK83', '2.0'),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('Published editions: 1.0.'),
    });
  });
});

// ── Singleton accessor ────────────────────────────────────────────────────────

describe('initStructureService / getStructureService', () => {
  it('getStructureService returns instance after init', () => {
    // Stub env so parseEnvConfig succeeds
    process.env.OECD_BASE_URL = 'https://sdmx.oecd.org/public/rest';
    process.env.OECD_TIMEOUT_MS = '30000';
    initStructureService();
    const svc = getStructureService();
    expect(svc).toBeInstanceOf(OecdStructureService);
  });
});
