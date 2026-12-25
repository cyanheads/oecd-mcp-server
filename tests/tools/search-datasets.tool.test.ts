/**
 * @fileoverview Tests for oecd_search_datasets tool.
 * @module tests/tools/search-datasets.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { oecdListAgencies } from '@/mcp-server/tools/definitions/list-agencies.tool.js';
import { oecdSearchDatasets } from '@/mcp-server/tools/definitions/search-datasets.tool.js';
import { initStructureService } from '@/services/oecd-structure/oecd-structure-service.js';
import { declaredRecovery, toolWireError, toolWireFailure } from '../helpers/error-contract.js';
import { cacheableJson } from '../helpers/oecd-response.js';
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

/**
 * Building a definition with a clamped `limit` reads the server config, so it is
 * parsed when this file imports the tool — before any `beforeEach` runs.
 */
vi.hoisted(() => {
  process.env.OECD_BASE_URL = 'https://fake.oecd.test';
  process.env.OECD_TIMEOUT_MS = '5000';
});

const FAKE_BASE = 'https://fake.oecd.test';

/**
 * Real API format: id is "DSD_XXX@DF_YYY" (combined), structure is a string URN,
 * description is authored HTML and absent for part of the catalog. OECD tags
 * every catalogued dataflow `NonProductionDataflow` under `type`, production
 * flows included, as the SPI entry here is.
 */
const DATAFLOWS_RESPONSE = {
  data: {
    dataflows: [
      {
        agencyID: 'OECD.SDD.NAD',
        id: 'DSD_NAAG@DF_NAAG_I',
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.SDD.NAD:DSD_NAAG(1.0)',
        name: 'National Accounts at a Glance',
        description: '<p>Headline national accounts aggregates for OECD economies.</p>',
        annotations: [],
      },
      {
        agencyID: 'OECD.EDU.IMEP',
        id: 'DSD_SPI@DF_SPI',
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.EDU.IMEP:DSD_SPI(1.0)',
        name: 'SPI',
        description:
          '<p>Assessment results measuring <strong>student</strong> performance across participating economies.</p>',
        annotations: [{ type: 'NonProductionDataflow', text: 'true' }],
      },
      {
        agencyID: 'OECD.SDD',
        id: 'DSD_HEALTH@DF_HEALTH',
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.SDD:DSD_HEALTH(1.0)',
        name: 'Health Statistics',
        annotations: [],
      },
    ],
  },
};

/** Ten uniformly-named dataflows, for exercising limit/offset windows. */
const PAGED_RESPONSE = {
  data: {
    dataflows: Array.from({ length: 10 }, (_, i) => ({
      agencyID: 'OECD.SDD.NAD',
      id: `DSD_TAX@DF_TAX_${i}`,
      structure:
        'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.SDD.NAD:DSD_TAX(1.0)',
      name: `Tax revenue series ${i}`,
      annotations: [],
    })),
  },
};

/** A fresh `Response` per call — a single instance can only be read once. */
function stubFetchJson(body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json(body))),
  );
}

describe('oecdSearchDatasets', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
    stubFetchJson(DATAFLOWS_RESPONSE);
  });

  it('returns matching dataflows for a keyword search', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'national accounts glance' });
    const result = await oecdSearchDatasets.handler(input, ctx);

    expect(result.source).toBe('OECD');
    expect(result.total_matches).toBe(1);
    expect(result.result_count).toBe(1);
    expect(result.offset).toBe(0);
    expect(result.dataflows[0]).toMatchObject({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      agency_id: 'OECD.SDD.NAD',
      name: 'National Accounts at a Glance',
      matched_in: 'name',
    });
  });

  it('respects the limit parameter', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'tax', limit: 3 });
    stubFetchJson(PAGED_RESPONSE);
    const result = await oecdSearchDatasets.handler(input, ctx);

    expect(result.result_count).toBe(3);
    expect(result.total_matches).toBe(10);
  });

  it('reports no non_production status on either surface, since OECD annotates every flow alike', async () => {
    const result = await runToolContract(oecdSearchDatasets, { query: 'spi' });

    expect(result.isError).toBeFalsy();
    const [flow] = (result.structuredContent as { dataflows: Array<Record<string, unknown>> })
      .dataflows;
    expect(flow).toMatchObject({ flow_ref: 'OECD.EDU.IMEP,DSD_SPI@DF_SPI' });
    expect(flow).not.toHaveProperty('non_production');
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('OECD.EDU.IMEP,DSD_SPI@DF_SPI');
    expect(text).not.toContain('non_production');
    expect(JSON.stringify(z.toJSONSchema(oecdSearchDatasets.output))).not.toContain(
      'non_production',
    );
  });

  it('throws ctx.fail(no_match) when no dataflows match', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'xyzzy_no_match_possible' });
    await expect(oecdSearchDatasets.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
    });
  });

  it('throws ctx.fail(upstream_unavailable) when fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network error')));
    const input = oecdSearchDatasets.input.parse({ query: 'gdp' });
    await expect(toolWireError(oecdSearchDatasets, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'upstream_unavailable',
        retryable: true,
        recovery: { hint: declaredRecovery(oecdSearchDatasets, 'upstream_unavailable') },
      },
    });
  }, 20_000);

  it('names a throttled catalog read rate_limited rather than a generic outage', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(
            new Response(
              'You have exceeded the number of requests currently permitted in the OECD Data API.',
              { status: 429, headers: { 'retry-after': '99999' } },
            ),
          ),
        ),
    );
    const input = oecdSearchDatasets.input.parse({ query: 'gdp' });

    await expect(toolWireError(oecdSearchDatasets, input)).resolves.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: {
        reason: 'rate_limited',
        retryable: true,
        recovery: { hint: declaredRecovery(oecdSearchDatasets, 'rate_limited') },
      },
    });
  });

  it('throws ctx.fail(agency_not_found) when the agency 404s', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(new Response('Could not find requested structures', { status: 404 })),
      ),
    );
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'gdp', agency_id: 'OECD.ELS' });

    const error = await Promise.resolve(oecdSearchDatasets.handler(input, ctx)).catch(
      (e: Error) => e,
    );
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'agency_not_found' },
    });
    expect((error as Error).message).toContain('OECD.ELS');
    // A caller mistake is terminal, not a transient outage to retry.
    expect((error as { data?: Record<string, unknown> }).data?.retryable).not.toBe(true);
  });

  it('throws ctx.fail(agency_not_found) for an agency_id outside the SDMX character set', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'gdp', agency_id: 'OECD/../secrets' });

    const error = await Promise.resolve(oecdSearchDatasets.handler(input, ctx)).catch(
      (e: Error) => e,
    );
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'agency_not_found' },
    });
    expect((error as { data?: Record<string, unknown> }).data?.retryable).not.toBe(true);
    // An identifier that cannot name any agency never reaches the network.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('formats results with flow_ref, agency, description, matched_in, and offset', () => {
    const output = {
      dataflows: [
        {
          flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
          agency_id: 'OECD.SDD.NAD',
          name: 'National Accounts',
          description: 'Headline national accounts aggregates.',
          matched_in: 'both' as const,
        },
      ],
      result_count: 1,
      total_matches: 12,
      offset: 4,
      source: 'OECD' as const,
    };
    const blocks = oecdSearchDatasets.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I');
    expect(text).toContain('National Accounts');
    expect(text).toContain('OECD.SDD.NAD');
    expect(text).toContain('Headline national accounts aggregates.');
    expect(text).toContain('matched_in: both');
    expect(text).toContain('offset 4');
  });
});

// ── Description matching (#14) ────────────────────────────────────────────────

describe('oecdSearchDatasets description matching', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
    stubFetchJson(DATAFLOWS_RESPONSE);
  });

  it('matches a term that appears only in the description', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'student' });
    const result = await oecdSearchDatasets.handler(input, ctx);

    expect(result.total_matches).toBe(1);
    expect(result.dataflows[0]).toMatchObject({
      name: 'SPI',
      matched_in: 'description',
    });
  });

  it('reports both when the query spans name and description', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'spi student' });
    const result = await oecdSearchDatasets.handler(input, ctx);

    expect(result.dataflows[0]?.matched_in).toBe('both');
  });

  it('omits description for a dataflow OECD ships without one', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'health' });
    const result = await oecdSearchDatasets.handler(input, ctx);

    expect(result.dataflows[0]?.name).toBe('Health Statistics');
    expect(result.dataflows[0]).not.toHaveProperty('description');
    expect(result.dataflows[0]?.matched_in).toBe('name');
  });

  it('returns descriptions as plain text, free of the upstream HTML', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'glance' });
    const result = await oecdSearchDatasets.handler(input, ctx);

    expect(result.dataflows[0]?.description).toBe(
      'Headline national accounts aggregates for OECD economies.',
    );
  });

  it('truncates a long description on a word boundary', async () => {
    const sentence = 'This dataset provides comparable indicators across member economies. ';
    stubFetchJson({
      data: {
        dataflows: [
          {
            agencyID: 'OECD.SDD.NAD',
            id: 'DSD_LONG@DF_LONG',
            structure:
              'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.SDD.NAD:DSD_LONG(1.0)',
            name: 'Verbose flow',
            description: `<p>${sentence.repeat(20)}</p>`,
            annotations: [],
          },
        ],
      },
    });

    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'verbose' });
    const result = await oecdSearchDatasets.handler(input, ctx);

    const description = result.dataflows[0]?.description ?? '';
    expect(description.length).toBeLessThanOrEqual(241);
    expect(description.endsWith('…')).toBe(true);
    expect(description).not.toContain(' …');
  });
});

// ── Word-start matching and name-first ranking (#50) ──────────────────────────

/** A catalog entry in the shape the dataflow endpoint publishes. */
function catalogFlow(agencyID: string, id: string, name: string, description?: string) {
  return {
    agencyID,
    id,
    structure: `urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=${agencyID}:${id.split('@')[0]}(1.0)`,
    name,
    ...(description ? { description } : {}),
    annotations: [],
  };
}

/**
 * Live catalog records the `TiVA`, `house prices`, and `rio markers` searches
 * reach, cut to the text that decides them, in an order that puts the mid-word
 * and description-only hits ahead of the name matches.
 */
const RANKING_RESPONSE = {
  data: {
    dataflows: [
      catalogFlow(
        'OECD.ELS.JAI',
        'DSD_TAXBEN_SBE@DF_SBE',
        'Strictness of activation requirements for benefit recipients',
        'This indicator measures the strictness of activity-related eligibility criteria for recipients of unemployment benefits.',
      ),
      catalogFlow(
        'OECD.ENV.EPI',
        'DSD_LAND_USE@DF_LAND_USE',
        'Land use',
        '<p>Land resources include cultivated land, forest, and built-up areas.</p>',
      ),
      catalogFlow(
        'OECD.SDD.TPS',
        'DSD_BATIS@DF_BATIS',
        'Balanced trade in services (BaTIS)',
        'Balanced trade in services data form an essential input to the OECD Trade in Value Added (TiVA) initiative.',
      ),
      catalogFlow(
        'OECD.STI.PIE',
        'DSD_TIVA_MAINLV@DF_MAINLV',
        'Trade in Value Added (TiVA) 2025 edition: Principal Indicators, levels',
        '<font color="#00008B"><strong>Trade in Value Added (TiVA)</strong></font> is a collection of measures that provide insights into global production networks.',
      ),
      catalogFlow(
        'OECD.STI.PIE',
        'DSD_TIVA_FDVA@DF_FDVA',
        'Trade in Value Added (TiVA) 2025 edition: Origin of value added in final demand',
        'The origin of value added in final demand is derived from the Inter-Country Input-Output tables.',
      ),
      catalogFlow(
        'OECD.SDD.TPS',
        'DSD_RPP@DF_RPP',
        'Residential property indices',
        'House prices and rents across OECD economies.',
      ),
      catalogFlow(
        'OECD.SDD.NAD',
        'DSD_NAMAIN10@DF_TABLE1_EXPENDITURE_CPC',
        'Annual GDP and components - expenditure approach, US $, current prices, current PPPs, millions',
        'Final consumption expenditure of households and government, gross fixed capital formation, exports and imports.',
      ),
      catalogFlow(
        'OECD.CTP.TPS',
        'DSD_NECR@DF_NECRSHARES',
        'Shares of emissions priced',
        'The share of greenhouse gas emissions with a carbon price, net of fossil fuel prices support.',
      ),
      catalogFlow(
        'OECD.ECO.MPD',
        'DSD_AN_HOUSE_PRICES@DF_HOUSE_PRICES',
        'Analytical house prices indicators',
        'Residential Property Prices Indices measure the prices of residential properties over time.',
      ),
      catalogFlow(
        'OECD.DCD.FSD',
        'DSD_RIOMRKR@DF_RIOMARKERS',
        'RioMarkers: Aid (ODA) activities targeting global environmental objectives',
        'Bilateral commitment data on aid in support of environment sustainability.',
      ),
    ],
  },
};

const MAINLV = 'OECD.STI.PIE,DSD_TIVA_MAINLV@DF_MAINLV';
const FDVA = 'OECD.STI.PIE,DSD_TIVA_FDVA@DF_FDVA';
const BATIS = 'OECD.SDD.TPS,DSD_BATIS@DF_BATIS';
const HOUSE_PRICES = 'OECD.ECO.MPD,DSD_AN_HOUSE_PRICES@DF_HOUSE_PRICES';
const TABLE1 = 'OECD.SDD.NAD,DSD_NAMAIN10@DF_TABLE1_EXPENDITURE_CPC';
const RPP = 'OECD.SDD.TPS,DSD_RPP@DF_RPP';

describe('oecdSearchDatasets word-start matching and ranking', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
    stubFetchJson(RANKING_RESPONSE);
  });

  async function search(query: string, extra: { limit?: number; offset?: number } = {}) {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const result = await oecdSearchDatasets.handler(
      oecdSearchDatasets.input.parse({ query, ...extra }),
      ctx,
    );
    return { result, ctx };
  }

  it('matches a token as a word prefix, case-insensitively', async () => {
    const { result } = await search('PRICE');

    expect(result.dataflows.map((d) => d.flow_ref)).toContain(HOUSE_PRICES);
  });

  it('matches a token that opens on a separator wherever it occurs', async () => {
    stubFetchJson({
      data: {
        dataflows: [
          catalogFlow(
            'OECD.STI.STP',
            'DSD_MSTI@DF_MSTI',
            'Main Science and Technology Indicators',
            'Indicators of the financial and human resources devoted to R&D.',
          ),
        ],
      },
    });

    const { result } = await search('science & technology');

    expect(result.dataflows.map((d) => d.flow_ref)).toEqual(['OECD.STI.STP,DSD_MSTI@DF_MSTI']);
  });

  it('requires every token to match', async () => {
    await expect(search('house prices xyzzy')).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
    });
  });

  it('matches a token at a lowercase-to-uppercase step in the published name', async () => {
    const { result } = await search('rio markers');

    expect(result.dataflows.map((d) => d.flow_ref)).toEqual([
      'OECD.DCD.FSD,DSD_RIOMRKR@DF_RIOMARKERS',
    ]);
    expect(result.dataflows[0]?.matched_in).toBe('name');
  });

  it('skips a token that sits inside a word and counts only word-start matches', async () => {
    const { result } = await search('TiVA');

    const refs = result.dataflows.map((d) => d.flow_ref);
    expect(refs).not.toContain('OECD.ELS.JAI,DSD_TAXBEN_SBE@DF_SBE');
    expect(refs).not.toContain('OECD.ENV.EPI,DSD_LAND_USE@DF_LAND_USE');
    expect(result.total_matches).toBe(3);
    expect(result.result_count).toBe(3);
  });

  it('lists name matches first, then split matches, then description-only, each in catalog order', async () => {
    const tiva = await search('TiVA');
    expect(tiva.result.dataflows.map((d) => [d.flow_ref, d.matched_in])).toEqual([
      [MAINLV, 'both'],
      [FDVA, 'name'],
      [BATIS, 'description'],
    ]);

    const housePrices = await search('house prices');
    expect(housePrices.result.dataflows.map((d) => [d.flow_ref, d.matched_in])).toEqual([
      [HOUSE_PRICES, 'name'],
      [TABLE1, 'both'],
      [RPP, 'description'],
    ]);
  });

  it('keeps catalog order inside the split and description-only tiers', async () => {
    // Two flows in each lower tier, the name match between them in the catalog.
    stubFetchJson({
      data: {
        dataflows: [
          catalogFlow(
            'OECD.SDD.TPS',
            'DSD_RPP@DF_RPP',
            'Residential property indices',
            'House prices and rents across OECD economies.',
          ),
          catalogFlow(
            'OECD.SDD.NAD',
            'DSD_NAMAIN10@DF_TABLE1_EXPENDITURE_CPC',
            'Annual GDP and components - expenditure approach, US $, current prices, current PPPs, millions',
            'Final consumption expenditure of households and government, gross fixed capital formation, exports and imports.',
          ),
          catalogFlow(
            'OECD.ECO.MPD',
            'DSD_AN_HOUSE_PRICES@DF_HOUSE_PRICES',
            'Analytical house prices indicators',
          ),
          catalogFlow(
            'OECD.ECO.MPD',
            'DSD_REM@DF_REAL_ESTATE',
            'Real estate market indicators',
            'Nominal and real house prices, rents, and price-to-income ratios.',
          ),
          catalogFlow(
            'OECD.SDD.TPS',
            'DSD_PRICES@DF_PRICES_ALL',
            'Consumer prices, all items',
            'Price indices for the goods and services households buy.',
          ),
        ],
      },
    });

    const { result } = await search('house prices');

    expect(result.dataflows.map((d) => [d.flow_ref, d.matched_in])).toEqual([
      [HOUSE_PRICES, 'name'],
      [TABLE1, 'both'],
      ['OECD.SDD.TPS,DSD_PRICES@DF_PRICES_ALL', 'both'],
      [RPP, 'description'],
      ['OECD.ECO.MPD,DSD_REM@DF_REAL_ESTATE', 'description'],
    ]);
  });

  it('pages the ranked list with offset and discloses the total while matches remain', async () => {
    const pages: string[] = [];
    const disclosed: Array<number | undefined> = [];
    for (const offset of [0, 1, 2, 3]) {
      const { result, ctx } = await search('house prices', { limit: 1, offset });
      pages.push(...result.dataflows.map((d) => d.flow_ref));
      disclosed.push(getEnrichment(ctx).totalCount as number | undefined);
      expect(result.total_matches).toBe(3);
    }

    expect(pages).toEqual([HOUSE_PRICES, TABLE1, RPP]);
    expect(disclosed).toEqual([3, 3, undefined, undefined]);
  });

  it('carries the ranked order on both surfaces', async () => {
    const result = await runToolContract(oecdSearchDatasets, { query: 'house prices' });

    expect(result.isError).toBeFalsy();
    const refs = (
      result.structuredContent as { dataflows: Array<{ flow_ref: string }> }
    ).dataflows.map((d) => d.flow_ref);
    expect(refs).toEqual([HOUSE_PRICES, TABLE1, RPP]);
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const positions = refs.map((ref) => text.indexOf(ref));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(text).not.toContain('DF_NECRSHARES');
  });
});

// ── Pagination and truncation disclosure (#5, #15) ────────────────────────────

describe('oecdSearchDatasets pagination', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
    stubFetchJson(PAGED_RESPONSE);
  });

  it('validates an uncapped success against the advertised output schema', async () => {
    // Regression: totalCount is only enriched when a page is capped, so a
    // required enrichment field failed every uncapped search.
    const result = await runToolContract(oecdSearchDatasets, { query: 'tax', limit: 20 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      result_count: 10,
      total_matches: 10,
      offset: 0,
    });
    expect(result.structuredContent).not.toHaveProperty('totalCount');
  });

  it('discloses totalCount only when matches remain beyond the page', async () => {
    const capped = createMockContext({ errors: oecdSearchDatasets.errors });
    await oecdSearchDatasets.handler(
      oecdSearchDatasets.input.parse({ query: 'tax', limit: 4 }),
      capped,
    );
    expect(getEnrichment(capped).totalCount).toBe(10);

    const uncapped = createMockContext({ errors: oecdSearchDatasets.errors });
    await oecdSearchDatasets.handler(
      oecdSearchDatasets.input.parse({ query: 'tax', limit: 20 }),
      uncapped,
    );
    expect(getEnrichment(uncapped).totalCount).toBeUndefined();
  });

  it('applies offset before limit', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'tax', limit: 3, offset: 4 });
    const result = await oecdSearchDatasets.handler(input, ctx);

    expect(result.offset).toBe(4);
    expect(result.result_count).toBe(3);
    expect(result.total_matches).toBe(10);
    expect(result.dataflows.map((d) => d.name)).toEqual([
      'Tax revenue series 4',
      'Tax revenue series 5',
      'Tax revenue series 6',
    ]);
  });

  it('keeps the disclosure offset-aware on the final page', async () => {
    // offset 5 + limit 5 returns the last five of ten: nothing remains, so the
    // pre-offset comparison (matches.length > returned) must not fire.
    const last = createMockContext({ errors: oecdSearchDatasets.errors });
    const lastPage = await oecdSearchDatasets.handler(
      oecdSearchDatasets.input.parse({ query: 'tax', limit: 5, offset: 5 }),
      last,
    );
    expect(lastPage.result_count).toBe(5);
    expect(getEnrichment(last).totalCount).toBeUndefined();

    // A middle page still leaves matches behind, so the total is disclosed.
    const middle = createMockContext({ errors: oecdSearchDatasets.errors });
    await oecdSearchDatasets.handler(
      oecdSearchDatasets.input.parse({ query: 'tax', limit: 5, offset: 2 }),
      middle,
    );
    expect(getEnrichment(middle).totalCount).toBe(10);
  });

  it('returns an empty page rather than no_match when offset is past the end', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'tax', limit: 5, offset: 50 });
    const result = await oecdSearchDatasets.handler(input, ctx);

    expect(result.dataflows).toHaveLength(0);
    expect(result.result_count).toBe(0);
    expect(result.total_matches).toBe(10);
    expect(result.offset).toBe(50);
  });

  it('returns an empty page when offset lands exactly on total_matches', async () => {
    const ctx = createMockContext({ errors: oecdSearchDatasets.errors });
    const input = oecdSearchDatasets.input.parse({ query: 'tax', offset: 10 });
    const result = await oecdSearchDatasets.handler(input, ctx);

    expect(result.result_count).toBe(0);
    expect(result.total_matches).toBe(10);
  });
});

// ── Limit clamp (#51) ─────────────────────────────────────────────────────────

/**
 * The clamp's value table lives at its own seam (`tests/utils/count-limit.test.ts`);
 * these prove this tool is wired to it, with a 2,000 cap, one case per side.
 */
describe('oecdSearchDatasets limit clamp', () => {
  /** One more match than the per-call cap serves. */
  const OVER_CAP_RESPONSE = {
    data: {
      dataflows: Array.from({ length: 2_001 }, (_, i) =>
        catalogFlow('OECD.SDD.NAD', `DSD_TAX@DF_TAX_${i}`, `Tax revenue series ${i}`),
      ),
    },
  };
  let clampLimits: boolean;

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    clampLimits = getServerConfig().clampLimits;
    initStructureService();
    stubFetchJson(OVER_CAP_RESPONSE);
  });

  afterEach(() => {
    getServerConfig().clampLimits = clampLimits;
  });

  it('serves a limit above the cap at 2,000 with the notice on both surfaces', async () => {
    const result = await runToolContract(oecdSearchDatasets, { query: 'tax', limit: 5000 });

    expect(result.isError).toBeFalsy();
    const notice = '`limit` 5000 is above the per-call maximum of 2000; served 2000.';
    expect(result.structuredContent).toMatchObject({
      result_count: 2_000,
      total_matches: 2_001,
      notice,
      totalCount: 2_001,
    });
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('limit');
    expect(text).toContain('is above the per-call maximum of 2000; served 2000.');
  });

  it('serves a limit at or below the cap as asked, with no notice', async () => {
    const result = await runToolContract(oecdSearchDatasets, { query: 'tax', limit: 101 });

    expect(result.structuredContent).toMatchObject({ result_count: 101, total_matches: 2_001 });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('advertises no maximum, and still rejects a limit below 1 or a fraction', () => {
    const limit = z.toJSONSchema(oecdSearchDatasets.input).properties?.limit;

    expect(limit).toMatchObject({ type: 'integer', minimum: 1, default: 20 });
    expect(limit).not.toHaveProperty('maximum');
    expect(oecdSearchDatasets.input.safeParse({ query: 'tax', limit: 0 }).success).toBe(false);
    expect(oecdSearchDatasets.input.safeParse({ query: 'tax', limit: 1.5 }).success).toBe(false);
  });

  it('rejects a limit above the cap and advertises it as the maximum under OECD_CLAMP_LIMITS=false', () => {
    getServerConfig().clampLimits = false;
    const limit = z.toJSONSchema(oecdSearchDatasets.input).properties?.limit;

    expect(limit).toMatchObject({ type: 'integer', maximum: 2_000 });
    expect(oecdSearchDatasets.input.safeParse({ query: 'tax', limit: 2_001 }).success).toBe(false);
    expect(oecdSearchDatasets.input.safeParse({ query: 'tax', limit: 2_000 }).success).toBe(true);
  });
});

// ── Catalog reuse (#49) ───────────────────────────────────────────────────────

/**
 * The tools reach the catalog through the structure service's response cache.
 * What the cache stores, for how long, and what it refuses are tabled at its
 * own seam; this proves the catalog tools are wired through it.
 */
describe('oecdSearchDatasets catalog reuse', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    // A fresh service holds an empty cache, so no earlier test's catalog is served here.
    initStructureService();
  });

  afterEach(() => {
    http.restore();
  });

  it('reads the catalog once for two searches and an agency listing inside its max-age', async () => {
    http.route(
      { match: `${FAKE_BASE}/dataflow`, respond: () => cacheableJson(DATAFLOWS_RESPONSE) },
      {
        match: `${FAKE_BASE}/agencyscheme/OECD`,
        respond: () => cacheableJson({ data: { agencySchemes: [] } }),
      },
    );

    const national = await runToolContract(oecdSearchDatasets, { query: 'national' });
    const student = await runToolContract(oecdSearchDatasets, { query: 'student' });
    const agencies = await runToolContract(oecdListAgencies, {});

    expect(http.calls.filter((c) => c.request.url === `${FAKE_BASE}/dataflow`)).toHaveLength(1);
    // Each call still answers from the catalog the one request returned.
    expect(national.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I' }],
      total_matches: 1,
    });
    expect(student.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.EDU.IMEP,DSD_SPI@DF_SPI' }],
      total_matches: 1,
    });
    expect(agencies.structuredContent).toMatchObject({ total_agencies: 3, total_dataflows: 3 });
  });
});

// ── Upstream failure wiring ───────────────────────────────────────────────────

/**
 * How each upstream failure reaches this tool's caller. The mechanisms — the
 * reason mapping and the call's budget — are tabled at the HTTP boundary; these
 * prove the tool is wired to them, one case per side of each branch.
 */
describe('oecdSearchDatasets upstream failure wiring', () => {
  const input = { query: 'national' };
  let configured: { baseUrl: string; timeoutMs: number };
  let fake: ScriptedFetch | undefined;

  function serve(catalog: ScriptedAnswer): ScriptedFetch {
    fake = installScriptedFetch(() => catalog);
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

  it('names a catalog body that is not JSON upstream_unreadable, after one request', async () => {
    const http = serve(PROXY_PAGE);
    const hint = declaredRecovery(oecdSearchDatasets, 'upstream_unreadable');

    const { error, text } = await toolWireFailure(oecdSearchDatasets, input);

    expect(http.requests).toHaveLength(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_unreadable', recovery: { hint }, retryable: false },
    });
    expect(error.message).toContain('not JSON (declared content type: text/html)');
    expect(text).toContain(hint);
  });

  it('names a catalog 422 upstream_error, carrying the status and OECD’s text', async () => {
    serve({ body: 'Semantic error in the structure query', kind: 'answer', status: 422 });

    const error = await toolWireError(oecdSearchDatasets, input);

    expect(error.data).toMatchObject({
      reason: 'upstream_error',
      recovery: { hint: declaredRecovery(oecdSearchDatasets, 'upstream_error') },
    });
    expect(error.message).toContain(
      'OECD answered HTTP 422: Semantic error in the structure query',
    );
  });

  it('ends a stalled catalog read as upstream_timeout when the call’s budget runs out', async () => {
    vi.useFakeTimers({ now: 0 });
    const http = serve(STALL);

    const call = observe(toolWireError(oecdSearchDatasets, input));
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
          recovery: { hint: declaredRecovery(oecdSearchDatasets, 'upstream_timeout') },
        },
      },
    });
  });

  it('lets a failure with no OECD answer behind it through as itself', async () => {
    getServerConfig().baseUrl = 'ftp://fake.oecd.test';
    initStructureService();
    const http = serve(json(DATAFLOWS_RESPONSE));

    const error = await toolWireError(oecdSearchDatasets, input);

    expect(http.requests).toHaveLength(0);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_url' },
    });
  });
});

// ── Catalog and agency listing with optional query (#58) ──────────────────────

describe('oecdSearchDatasets catalog and agency listing (optional query)', () => {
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

  it('advertises query as optional in the input schema and matched_in as optional in output', () => {
    const inputSchema = z.toJSONSchema(oecdSearchDatasets.input, { io: 'input' }) as {
      required?: string[];
    };
    const outputSchema = z.toJSONSchema(oecdSearchDatasets.output) as {
      properties?: {
        dataflows?: { items?: { required?: string[] } };
      };
    };

    expect(inputSchema.required ?? []).not.toContain('query');
    expect(outputSchema.properties?.dataflows?.items?.required ?? []).not.toContain('matched_in');
  });

  it('lists all dataflows for an agency_id when query is omitted, in catalog order without matched_in', async () => {
    const agencyCatalog = {
      data: {
        dataflows: [
          catalogFlow(
            'OECD.ELS.HD',
            'DSD_SHA@DF_SHA',
            'Health expenditure and financing',
            '<p>Annual health spending indicators.</p>',
          ),
          catalogFlow('OECD.ELS.HD', 'DSD_HEALTH_STAT@DF_HOSP', 'Hospital aggregates'),
        ],
      },
    };
    http.route({
      match: `${FAKE_BASE}/dataflow/OECD.ELS.HD`,
      respond: () => Response.json(agencyCatalog),
    });

    const result = await runToolContract(oecdSearchDatasets, { agency_id: 'OECD.ELS.HD' });

    expect(result.isError).toBeFalsy();
    expect(http.calls.map((c) => c.request.url)).toEqual([`${FAKE_BASE}/dataflow/OECD.ELS.HD`]);
    const structured = result.structuredContent as {
      dataflows: Array<Record<string, unknown>>;
      result_count: number;
      total_matches: number;
      offset: number;
      source: string;
    };
    expect(structured).toMatchObject({
      result_count: 2,
      total_matches: 2,
      offset: 0,
      source: 'OECD',
    });
    expect(structured.dataflows.map((d) => d.flow_ref)).toEqual([
      'OECD.ELS.HD,DSD_SHA@DF_SHA',
      'OECD.ELS.HD,DSD_HEALTH_STAT@DF_HOSP',
    ]);
    for (const df of structured.dataflows) {
      expect(df).not.toHaveProperty('matched_in');
    }
    expect(structured.dataflows[0]?.description).toBe('Annual health spending indicators.');
    expect(structured.dataflows[1]).not.toHaveProperty('description');

    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('- **OECD.ELS.HD,DSD_SHA@DF_SHA**\n');
    expect(text).toContain('- **OECD.ELS.HD,DSD_HEALTH_STAT@DF_HOSP**\n');
    expect(text).toContain('Health expenditure and financing');
    expect(text).toContain('Annual health spending indicators.');
    expect(text).not.toContain('matched_in');
  });

  it('lists the full catalog in catalog order when called with {}', async () => {
    http.route({
      match: `${FAKE_BASE}/dataflow`,
      respond: () => Response.json(DATAFLOWS_RESPONSE),
    });

    const result = await runToolContract(oecdSearchDatasets, {});

    expect(result.isError).toBeFalsy();
    expect(http.calls.map((c) => c.request.url)).toEqual([`${FAKE_BASE}/dataflow`]);
    const structured = result.structuredContent as {
      dataflows: Array<Record<string, unknown>>;
      result_count: number;
      total_matches: number;
      offset: number;
    };
    expect(structured).toMatchObject({ result_count: 3, total_matches: 3, offset: 0 });
    expect(structured.dataflows.map((d) => d.flow_ref)).toEqual([
      'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      'OECD.EDU.IMEP,DSD_SPI@DF_SPI',
      'OECD.SDD,DSD_HEALTH@DF_HEALTH',
    ]);
    for (const df of structured.dataflows) {
      expect(df).not.toHaveProperty('matched_in');
    }
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).not.toContain('matched_in');
  });

  it.each(['', '   \t\n  '])(
    'treats blank query %j the same as omitted query, omitting matched_in on both surfaces',
    async (blankQuery) => {
      http.route({
        match: `${FAKE_BASE}/dataflow`,
        respond: () => Response.json(DATAFLOWS_RESPONSE),
      });

      const result = await runToolContract(oecdSearchDatasets, { query: blankQuery });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        dataflows: Array<Record<string, unknown>>;
        result_count: number;
        total_matches: number;
      };
      expect(structured).toMatchObject({ result_count: 3, total_matches: 3 });
      expect(structured.dataflows.map((d) => d.flow_ref)).toEqual([
        'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
        'OECD.EDU.IMEP,DSD_SPI@DF_SPI',
        'OECD.SDD,DSD_HEALTH@DF_HEALTH',
      ]);
      for (const df of structured.dataflows) {
        expect(df).not.toHaveProperty('matched_in');
      }
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).not.toContain('matched_in');
    },
  );

  it('pages catalog listings with limit, offset, totalCount disclosure, and empty past-end pages', async () => {
    http.route({
      match: `${FAKE_BASE}/dataflow`,
      respond: () => Response.json(PAGED_RESPONSE),
    });

    const first = await runToolContract(oecdSearchDatasets, { limit: 4, offset: 0 });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toMatchObject({
      result_count: 4,
      total_matches: 10,
      offset: 0,
      totalCount: 10,
    });
    expect(
      (first.structuredContent as { dataflows: Array<{ name: string }> }).dataflows.map(
        (d) => d.name,
      ),
    ).toEqual([
      'Tax revenue series 0',
      'Tax revenue series 1',
      'Tax revenue series 2',
      'Tax revenue series 3',
    ]);

    const last = await runToolContract(oecdSearchDatasets, { limit: 4, offset: 8 });
    expect(last.isError).toBeFalsy();
    expect(last.structuredContent).toMatchObject({
      result_count: 2,
      total_matches: 10,
      offset: 8,
    });
    expect(last.structuredContent).not.toHaveProperty('totalCount');
    expect(
      (last.structuredContent as { dataflows: Array<{ name: string }> }).dataflows.map(
        (d) => d.name,
      ),
    ).toEqual(['Tax revenue series 8', 'Tax revenue series 9']);

    const pastEnd = await runToolContract(oecdSearchDatasets, { limit: 4, offset: 15 });
    expect(pastEnd.isError).toBeFalsy();
    expect(pastEnd.structuredContent).toMatchObject({
      dataflows: [],
      result_count: 0,
      total_matches: 10,
      offset: 15,
    });
    expect(pastEnd.structuredContent).not.toHaveProperty('totalCount');
  });

  it('throws no_match without "undefined" when an agency publishes zero dataflows and query is omitted', async () => {
    http.route({
      match: `${FAKE_BASE}/dataflow/OECD.EMPTY`,
      respond: () => Response.json({ data: { dataflows: [] } }),
    });

    const { error, text } = await toolWireFailure(oecdSearchDatasets, {
      agency_id: 'OECD.EMPTY',
    });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'no_match',
        recovery: { hint: declaredRecovery(oecdSearchDatasets, 'no_match') },
      },
    });
    expect(error.message).toContain('OECD.EMPTY');
    expect(error.message).not.toContain('undefined');
    expect(text).not.toContain('undefined');
  });

  it('throws no_match without "undefined" when the whole catalog is empty and query is omitted or blank', async () => {
    http.route({
      match: `${FAKE_BASE}/dataflow`,
      respond: () => Response.json({ data: { dataflows: [] } }),
    });

    for (const args of [{}, { query: '   ' }]) {
      const { error, text } = await toolWireFailure(oecdSearchDatasets, args);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_match' },
      });
      expect(error.message).not.toContain('undefined');
      expect(text).not.toContain('undefined');
    }
  });

  it('still rejects an invalid agency_id before hitting the network when query is omitted', async () => {
    http.route({
      match: `${FAKE_BASE}`,
      respond: () => Response.json(DATAFLOWS_RESPONSE),
    });

    const error = await toolWireError(oecdSearchDatasets, { agency_id: 'OECD/../secrets' });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'agency_not_found' },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('preserves three-tier ranking and matched_in on both surfaces when a non-blank query runs', async () => {
    http.route({
      match: `${FAKE_BASE}/dataflow`,
      respond: () => Response.json(RANKING_RESPONSE),
    });

    const result = await runToolContract(oecdSearchDatasets, { query: 'house prices' });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      dataflows: Array<{ flow_ref: string; matched_in?: string }>;
    };
    expect(structured.dataflows.map((d) => [d.flow_ref, d.matched_in])).toEqual([
      [HOUSE_PRICES, 'name'],
      [TABLE1, 'both'],
      [RPP, 'description'],
    ]);
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain(`- **${HOUSE_PRICES}** (matched_in: name)`);
    expect(text).toContain(`- **${TABLE1}** (matched_in: both)`);
    expect(text).toContain(`- **${RPP}** (matched_in: description)`);
  });
});

// ── Text folding, quotes, internal hyphen, and empty-after-folding (#80) ──────

describe('oecdSearchDatasets text folding and query normalization (#80)', () => {
  const FOLD_CATALOG = {
    data: {
      dataflows: [
        catalogFlow(
          'OECD.ECO.MPD',
          'DSD_AN_HOUSE_PRICES@DF_HOUSE_PRICES',
          'Analytical house prices indicators',
          'Residential property prices across OECD economies.',
        ),
        catalogFlow(
          'OECD.SDD.TPS',
          'DSD_TURKEY@DF_TURKIYE',
          'Türkiye economic indicators',
          'Key macro indicators for Türkiye and Côte d’Ivoire.',
        ),
        catalogFlow(
          'OECD.ELS.HD',
          'DSD_COVID@DF_COVID19',
          'COVID-19 health indicators',
          'Tracking COVID\u201119 outcomes and People’s Republic comparisons.',
        ),
        catalogFlow(
          'OECD.SDD.NAD',
          'DSD_NON_OECD@DF_NON_OECD',
          'Non-OECD economies trade',
          'Merchandise trade for Non-OECD economies.',
        ),
        catalogFlow(
          'OECD.SDD.NAD',
          'DSD_SPLIT_NON@DF_SPLIT_NON',
          'Non member OECD economies',
          'Countries outside the OECD grouping.',
        ),
        catalogFlow(
          'OECD.GOV.GIP',
          'DSD_GREEN@DF_GREEN',
          'Green budgeting\u00A0indexes',
          'Budgeting practices across OECD members.',
        ),
      ],
    },
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
    stubFetchJson(FOLD_CATALOG);
  });

  it('matches unaccented, curly-apostrophe, dash-variant, and NBSP queries while preserving OECD spelling', async () => {
    const turkiye = await runToolContract(oecdSearchDatasets, { query: 'Turkiye' });
    expect(turkiye.isError).toBeFalsy();
    expect(turkiye.structuredContent).toMatchObject({
      dataflows: [
        { flow_ref: 'OECD.SDD.TPS,DSD_TURKEY@DF_TURKIYE', name: 'Türkiye economic indicators' },
      ],
      total_matches: 1,
    });
    const turkiyeText = turkiye.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(turkiyeText).toContain('Türkiye economic indicators');

    const cote = await runToolContract(oecdSearchDatasets, { query: "Cote d'Ivoire" });
    expect(cote.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.SDD.TPS,DSD_TURKEY@DF_TURKIYE', matched_in: 'description' }],
    });

    const peoples = await runToolContract(oecdSearchDatasets, { query: "people's republic" });
    expect(peoples.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.ELS.HD,DSD_COVID@DF_COVID19', matched_in: 'description' }],
    });

    const covidEnDash = await runToolContract(oecdSearchDatasets, { query: 'covid–19' });
    expect(covidEnDash.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.ELS.HD,DSD_COVID@DF_COVID19', matched_in: 'both' }],
    });

    const nbsp = await runToolContract(oecdSearchDatasets, { query: 'budgeting indexes' });
    expect(nbsp.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.GOV.GIP,DSD_GREEN@DF_GREEN', matched_in: 'name' }],
    });

    const apostropheLed = await runToolContract(oecdSearchDatasets, { query: '’s' });
    expect(apostropheLed.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.ELS.HD,DSD_COVID@DF_COVID19', matched_in: 'description' }],
    });
  });

  it('strips straight and curly outer double quotes from search tokens', async () => {
    for (const query of ['"house prices"', '“house prices”']) {
      const result = await runToolContract(oecdSearchDatasets, { query });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        dataflows: [{ flow_ref: HOUSE_PRICES, matched_in: 'name' }],
        total_matches: 1,
      });
    }
  });

  it('matches an internal hyphen against a space adjacently without splitting the token', async () => {
    const housePrices = await runToolContract(oecdSearchDatasets, { query: 'house-prices' });
    expect(housePrices.isError).toBeFalsy();
    expect(housePrices.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: HOUSE_PRICES, matched_in: 'name' }],
      total_matches: 1,
    });

    const nonOecd = await runToolContract(oecdSearchDatasets, { query: 'non-oecd' });
    expect(nonOecd.isError).toBeFalsy();
    expect(nonOecd.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.SDD.NAD,DSD_NON_OECD@DF_NON_OECD', matched_in: 'both' }],
      total_matches: 1,
    });
  });

  it.each(['""', '"""', '“”', '\u0301', '"\u0301"'])(
    'fails no_match when non-blank query %j folds to zero tokens instead of listing the catalog',
    async (query) => {
      const { error } = await toolWireFailure(oecdSearchDatasets, { query });

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_match' },
      });
      expect(error.message).toContain('No dataflows matched');
    },
  );
});

// ── Name-tier ranking by uncovered words (#75) ────────────────────────────────

describe('oecdSearchDatasets name-tier uncovered-word ranking (#75)', () => {
  const UNEMPLOYMENT_CATALOG = {
    data: {
      dataflows: [
        catalogFlow(
          'OECD.CFE.EDS',
          'DSD_LA_LABOUR_DDOWN@DF_LABOUR_RATES_DDOWN',
          'Unemployment rates of tertiary-educated adults, by field of study, age group and gender',
          'Longer name-tier match that appears first in catalog order.',
        ),
        catalogFlow(
          'OECD.ELS.JAI',
          'DSD_TAXBEN_NRR@DF_NRR',
          'Net replacement rate in unemployment',
          'Three uncovered words in the name.',
        ),
        catalogFlow(
          'OECD.ELS.JAI',
          'DSD_TAXBEN_TIE@DF_TIE',
          'Tax rate in unemployment benefits',
          'Tied with DF_NRR at three uncovered words, appears later in catalog.',
        ),
        catalogFlow(
          'OECD.SDD.TPS',
          'DSD_LFS@DF_SPLIT',
          'Unemployment indicators',
          'Headline rate series across OECD economies.',
        ),
        catalogFlow(
          'OECD.SDD.TPS',
          'DSD_LFS@DF_DESC_ONLY',
          'Labour market overview',
          'Monthly unemployment rate across OECD economies.',
        ),
        catalogFlow(
          'OECD.SDD.TPS',
          'DSD_LFS@DF_IALFS_UNE_M',
          'Monthly unemployment rates',
          'Headline monthly harmonised unemployment rates.',
        ),
      ],
    },
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
    stubFetchJson(UNEMPLOYMENT_CATALOG);
  });

  it('ranks name-tier matches by fewest uncovered words with catalog order breaking ties, keeping lower tiers behind', async () => {
    const result = await runToolContract(oecdSearchDatasets, { query: 'unemployment rate' });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      dataflows: Array<{ flow_ref: string; matched_in?: string }>;
      total_matches: number;
    };
    expect(structured.total_matches).toBe(6);
    expect(structured.dataflows.map((d) => [d.flow_ref, d.matched_in])).toEqual([
      ['OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M', 'both'],
      ['OECD.ELS.JAI,DSD_TAXBEN_NRR@DF_NRR', 'name'],
      ['OECD.ELS.JAI,DSD_TAXBEN_TIE@DF_TIE', 'name'],
      ['OECD.CFE.EDS,DSD_LA_LABOUR_DDOWN@DF_LABOUR_RATES_DDOWN', 'name'],
      ['OECD.SDD.TPS,DSD_LFS@DF_SPLIT', 'both'],
      ['OECD.SDD.TPS,DSD_LFS@DF_DESC_ONLY', 'description'],
    ]);

    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const positions = structured.dataflows.map((d) => text.indexOf(d.flow_ref));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('reproduces the uncovered-word ranking identically across paged offset windows on both surfaces', async () => {
    const page = await runToolContract(oecdSearchDatasets, {
      query: 'unemployment rate',
      limit: 2,
      offset: 1,
    });

    expect(page.isError).toBeFalsy();
    const structured = page.structuredContent as {
      dataflows: Array<{ flow_ref: string; matched_in?: string }>;
      total_matches: number;
      totalCount?: number;
    };
    expect(structured.total_matches).toBe(6);
    expect(structured.totalCount).toBe(6);
    expect(structured.dataflows.map((d) => d.flow_ref)).toEqual([
      'OECD.ELS.JAI,DSD_TAXBEN_NRR@DF_NRR',
      'OECD.ELS.JAI,DSD_TAXBEN_TIE@DF_TIE',
    ]);
    const text = page.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text.indexOf('DF_NRR')).toBeLessThan(text.indexOf('DF_TIE'));
  });

  it('handles repeated words, duplicate tokens, and multi-word tokens in name-tier ranking', async () => {
    stubFetchJson({
      data: {
        dataflows: [
          catalogFlow('OECD.STI.STP', 'DSD_RD@DF_LONG', 'Business enterprise R&D expenditure'),
          catalogFlow('OECD.STI.STP', 'DSD_RD@DF_SHORT', 'R&D indicators'),
        ],
      },
    });

    const result = await runToolContract(oecdSearchDatasets, { query: 'R&D r&d' });
    expect(
      (result.structuredContent as { dataflows: Array<{ flow_ref: string }> }).dataflows.map(
        (d) => d.flow_ref,
      ),
    ).toEqual(['OECD.STI.STP,DSD_RD@DF_SHORT', 'OECD.STI.STP,DSD_RD@DF_LONG']);
  });
});

// ── Exact dataflow ID lookup (#87) and agency_id trimming (#83) ───────────────

describe('oecdSearchDatasets exact ID lookup (#87) and agency_id trimming (#83)', () => {
  const ID_CATALOG = {
    data: {
      dataflows: [
        catalogFlow(
          'OECD.SDD.TPS',
          'DSD_LFS@DF_IALFS_UNE_M',
          'Monthly unemployment rates',
          'Harmonised monthly unemployment rates.',
        ),
        {
          agencyID: 'OECD.TAD.ARP',
          id: 'DF_AEI2024_DASHBOARD',
          structure:
            'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=OECD.TAD.ARP:DSD_AEI(1.0)',
          name: 'Agri-Environmental Indicators 2024 Dashboard',
          annotations: [],
        },
        catalogFlow('OECD.CFE.RDG', 'DSD_DASHBOARD@DEBT', 'Subnational government debt'),
        catalogFlow('OECD.SDD.NAD', 'DSD_DEBT@DF_GOV_DEBT', 'Central government debt'),
        catalogFlow('OECD.ENV.EPI', 'DSD_A@DF_ALL', 'Environmental dataflow all'),
        catalogFlow('OECD.STI.PIE', 'DSD_B@DF_ALL', 'Science dataflow all'),
        catalogFlow('OECD.ELS.HD', 'DSD_C@DF_ALL', 'Health dataflow all'),
      ],
    },
  };

  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.SDD.TPS`,
        respond: () =>
          Response.json({
            data: {
              dataflows: ID_CATALOG.data.dataflows.filter((d) => d.agencyID === 'OECD.SDD.TPS'),
            },
          }),
      },
      {
        match: `${FAKE_BASE}/dataflow/OECD.ENV.EPI`,
        respond: () =>
          Response.json({
            data: {
              dataflows: ID_CATALOG.data.dataflows.filter((d) => d.agencyID === 'OECD.ENV.EPI'),
            },
          }),
      },
      { match: `${FAKE_BASE}/dataflow`, respond: () => Response.json(ID_CATALOG) },
    );
  });

  afterEach(() => {
    http.restore();
  });

  it.each([
    [
      'full combined flow_ref (mixed case + spaces)',
      '  oecd.sdd.tps,dsd_lfs@df_ialfs_une_m  ',
      'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M',
    ],
    [
      'full bare flow_ref',
      'OECD.TAD.ARP,DF_AEI2024_DASHBOARD',
      'OECD.TAD.ARP,DF_AEI2024_DASHBOARD',
    ],
    ['combined dsd_id@df_id', 'DSD_LFS@DF_IALFS_UNE_M', 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M'],
    ['df_id containing underscore', 'df_ialfs_une_m', 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M'],
    [
      'bare df_id containing underscore',
      'df_aei2024_dashboard',
      'OECD.TAD.ARP,DF_AEI2024_DASHBOARD',
    ],
  ])(
    'returns exact match in catalog order without matched_in for %s',
    async (_label, query, expectedRef) => {
      const result = await runToolContract(oecdSearchDatasets, { query });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        dataflows: Array<Record<string, unknown>>;
        total_matches: number;
      };
      expect(structured.total_matches).toBe(1);
      expect(structured.dataflows[0]?.flow_ref).toBe(expectedRef);
      expect(structured.dataflows[0]).not.toHaveProperty('matched_in');
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(expectedRef);
      expect(text).not.toContain('matched_in');
    },
  );

  it('returns all shared df_id matches in catalog order with pagination and totalCount', async () => {
    const result = await runToolContract(oecdSearchDatasets, {
      query: 'DF_ALL',
      limit: 2,
      offset: 1,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      dataflows: Array<{ flow_ref: string; matched_in?: string }>;
      result_count: number;
      total_matches: number;
      totalCount?: number;
    };
    expect(structured).toMatchObject({ result_count: 2, total_matches: 3 });
    expect(structured.totalCount).toBeUndefined();
    expect(structured.dataflows.map((d) => d.flow_ref)).toEqual([
      'OECD.STI.PIE,DSD_B@DF_ALL',
      'OECD.ELS.HD,DSD_C@DF_ALL',
    ]);
    for (const df of structured.dataflows) {
      expect(df).not.toHaveProperty('matched_in');
    }

    const firstPage = await runToolContract(oecdSearchDatasets, {
      query: 'DF_ALL',
      limit: 1,
      offset: 0,
    });
    expect(firstPage.structuredContent).toMatchObject({ total_matches: 3, totalCount: 3 });
  });

  it('scopes ID lookup by agency_id and falls through to normal search on miss', async () => {
    const scoped = await runToolContract(oecdSearchDatasets, {
      query: 'DF_ALL',
      agency_id: 'OECD.ENV.EPI',
    });
    expect(scoped.isError).toBeFalsy();
    expect(scoped.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.ENV.EPI,DSD_A@DF_ALL' }],
      total_matches: 1,
    });

    const wrongAgency = await toolWireFailure(oecdSearchDatasets, {
      query: 'DSD_LFS@DF_IALFS_UNE_M',
      agency_id: 'OECD.ENV.EPI',
    });
    expect(wrongAgency.error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
    });

    const unknownId = await toolWireFailure(oecdSearchDatasets, {
      query: 'DSD_UNKNOWN@DF_UNKNOWN',
    });
    expect(unknownId.error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
    });
  });

  it('keeps ordinary word-start matching for df_id without underscore, partial IDs, and mixed queries', async () => {
    const debt = await runToolContract(oecdSearchDatasets, { query: 'debt' });
    expect(debt.isError).toBeFalsy();
    const structured = debt.structuredContent as {
      dataflows: Array<{ flow_ref: string; matched_in?: string }>;
      total_matches: number;
    };
    expect(structured.total_matches).toBe(2);
    expect(structured.dataflows.every((d) => d.matched_in === 'name')).toBe(true);

    const partial = await toolWireFailure(oecdSearchDatasets, { query: 'IALFS' });
    expect(partial.error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
    });

    const mixed = await toolWireFailure(oecdSearchDatasets, {
      query: 'DF_IALFS_UNE_M unemployment',
    });
    expect(mixed.error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_match' },
    });
  });

  it('trims surrounding whitespace on agency_id (#83)', async () => {
    const trimmed = await runToolContract(oecdSearchDatasets, {
      query: 'unemployment',
      agency_id: '  OECD.SDD.TPS  ',
    });
    expect(trimmed.isError).toBeFalsy();
    expect(http.calls.map((c) => c.request.url)).toEqual([`${FAKE_BASE}/dataflow/OECD.SDD.TPS`]);
    expect(trimmed.structuredContent).toMatchObject({
      dataflows: [{ flow_ref: 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M' }],
    });
  });

  it('treats whitespace-only agency_id as unset (#83)', async () => {
    const blankAgency = await runToolContract(oecdSearchDatasets, {
      query: 'debt',
      agency_id: '   \t ',
    });
    expect(blankAgency.isError).toBeFalsy();
    expect(http.calls.map((c) => c.request.url)).toEqual([`${FAKE_BASE}/dataflow`]);
    expect(blankAgency.structuredContent).toMatchObject({ total_matches: 2 });
  });

  it('still rejects agency_id with internal spaces before hitting the network (#83)', async () => {
    const internalSpace = await toolWireError(oecdSearchDatasets, {
      query: 'debt',
      agency_id: 'OECD.SDD TPS',
    });
    expect(internalSpace).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'agency_not_found' },
    });
    expect(http.calls).toHaveLength(0);
  });
});
