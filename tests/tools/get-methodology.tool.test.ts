/**
 * @fileoverview Tests for oecd_get_methodology tool.
 * @module tests/tools/get-methodology.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import {
  createFetchMock,
  createMockContext,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig } from '@/config/server-config.js';
import { oecdGetMethodology } from '@/mcp-server/tools/definitions/get-methodology.tool.js';
import { METHODOLOGY_ACCEPT } from '@/services/oecd-structure/methodology.js';
import { initStructureService } from '@/services/oecd-structure/oecd-structure-service.js';
import { declaredRecovery, toolWireError, toolWireFailure } from '../helpers/error-contract.js';
import { cacheableJson, noResultsFound } from '../helpers/oecd-response.js';
import {
  installScriptedFetch,
  onFakeTime,
  onPinnedClock,
  PROXY_PAGE,
  STALL,
  json as scriptedJson,
} from '../helpers/scripted-fetch.js';

vi.hoisted(() => {
  process.env.OECD_BASE_URL = 'https://fake.oecd.test';
  process.env.OECD_TIMEOUT_MS = '5000';
});

const FAKE_BASE = 'https://fake.oecd.test';
const DELEGATED_ROOT = 'https://fake.oecd.test/dcd-public/rest';

const LFS_FLOW = 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M';
const EO_FLOW = 'OECD.ECO.MAD,DSD_EO@DF_EO';
const MSTI_FLOW = 'OECD.STI.STP,DSD_MSTI@DF_MSTI';
const BARE_FLOW = 'OECD.TAD.ARP,DF_AEI2024_DASHBOARD';
const DELEGATED_FLOW = 'OECD.DCD.FSD,DSD_CRS@DF_CRS';

function makeDsd(
  agencyID: string,
  id: string,
  version: string,
  dimIds: readonly string[],
): Record<string, unknown> {
  return {
    data: {
      dataflows: [{ id, agencyID, version, name: id }],
      dataStructures: [
        {
          id: id.includes('@') ? id.slice(0, id.indexOf('@')) : `DSD_${id}`,
          dataStructureComponents: {
            dimensionList: {
              dimensions: dimIds.map((dimId, position) => ({
                id: dimId,
                position,
                localRepresentation: {},
              })),
              timeDimensions: [{ id: 'TIME_PERIOD', position: dimIds.length }],
            },
          },
        },
      ],
    },
  };
}

const LFS_DSD = makeDsd('OECD.SDD.TPS', 'DSD_LFS@DF_IALFS_UNE_M', '1.0', [
  'REF_AREA',
  'MEASURE',
  'UNIT_MEASURE',
  'TRANSFORMATION',
  'ADJUSTMENT',
  'SEX',
  'AGE',
  'ACTIVITY',
  'FREQ',
]);

const EO_DSD = makeDsd('OECD.ECO.MAD', 'DSD_EO@DF_EO', '1.6', ['REF_AREA', 'MEASURE', 'FREQ']);
const MSTI_DSD = makeDsd('OECD.STI.STP', 'DSD_MSTI@DF_MSTI', '1.3', [
  'REF_AREA',
  'FREQ',
  'MEASURE',
  'UNIT_MEASURE',
  'PRICE_BASE',
  'TRANSFORMATION',
]);
const BARE_DSD = makeDsd('OECD.TAD.ARP', 'DF_AEI2024_DASHBOARD', '1.0', ['REF_AREA', 'MEASURE']);
const DELEGATED_DSD = makeDsd('OECD.DCD.FSD', 'DSD_CRS@DF_CRS', '1.8', ['DONOR', 'RECIPIENT']);

const DELEGATED_POINTER = {
  data: {
    dataflows: [
      {
        id: 'DSD_CRS@DF_CRS',
        agencyID: 'OECD.DCD.FSD',
        version: '1.8',
        isExternalReference: true,
        links: [
          {
            rel: 'external',
            href: `${DELEGATED_ROOT}/dataflow/OECD.DCD.FSD/DSD_CRS@DF_CRS/1.8`,
          },
        ],
      },
    ],
  },
};

const LFS_MSD = {
  data: {
    dataSets: [
      {
        attributes: [],
        dimensionGroupAttributes: {
          '0:0:0:~:~:~:~:~:~:~': [0, 0],
          '1:0:0:~:~:~:~:~:~:~': [null, 1, 0, 0],
          '2:0:0:~:~:~:~:~:~:~': [1],
          '~:0:~:~:~:~:~:~:~:~': [null, null, null, null, 0],
        },
      },
    ],
    structures: [
      {
        links: [
          {
            rel: 'datastructure',
            urn: 'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.SDD.TPS:DSD_LFS@DF_IALFS_UNE_M(1.0)',
          },
        ],
        dimensions: {
          dataSet: [],
          series: [
            {
              id: 'REF_AREA',
              keyPosition: 0,
              values: [
                { id: 'KOR', name: 'Korea' },
                { id: 'JPN', name: 'Japan' },
                { id: 'CRI', name: 'Costa Rica' },
              ],
            },
            {
              id: 'MEASURE',
              keyPosition: 1,
              values: [{ id: 'UNE_LF_M', name: 'Monthly unemployment rate' }],
            },
            {
              id: 'UNIT_MEASURE',
              keyPosition: 2,
              values: [
                { id: 'PT_LF_SUB', name: 'Percentage of labour force in the same subgroup' },
              ],
            },
            { id: 'TRANSFORMATION', keyPosition: 3 },
            { id: 'ADJUSTMENT', keyPosition: 4 },
            { id: 'SEX', keyPosition: 5 },
            { id: 'AGE', keyPosition: 6 },
            { id: 'ACTIVITY', keyPosition: 7 },
            { id: 'FREQ', keyPosition: 8 },
          ],
          observation: [{ id: 'TIME_PERIOD', keyPosition: 9 }],
        },
        attributes: {
          dataSet: [],
          dimensionGroup: [
            {
              id: 'CONTACT',
              name: 'Contact',
              values: [
                { value: { en: '<p>Statistics Korea</p>' } },
                {
                  value: {
                    en: '<p>Instituto Nacional de Estad&iacute;stica y Censos (INEC)</p>',
                  },
                },
              ],
            },
            {
              id: 'QUALITY_ASSMNT',
              name: 'Quality management - quality assessment',
              values: [
                {
                  value: {
                    en: '<p>From 2005, the job search criterion changed from 1 week to 4 weeks, and the data were revised back June 1999.</p>',
                  },
                },
                {
                  value: {
                    en: '<p>Data refer to persons aged 15 years and over.</p>',
                  },
                },
              ],
            },
            {
              id: 'DATA_SOURCE',
              name: 'Data source',
              values: [{ value: { en: '<p>Japan Labour Force Survey</p>' } }],
            },
            {
              id: 'REC_USE_LIM',
              name: 'Recommended uses and limitations',
              values: [{ value: { en: '<p>2011 excludes three prefectures.</p>' } }],
            },
            {
              id: 'STAT_CONC_DEF',
              name: 'Statistical concepts and definitions',
              values: [
                {
                  value: {
                    en: '<p>The unemployment rate is the ratio of number of persons unemployed and the number of persons in the labour force.</p>',
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  },
};

const EO_MSD = {
  data: {
    dataSets: [
      {
        attributes: [],
        dimensionGroupAttributes: {
          '~:0:~:~': [0],
          '0:0:~:~': [null, 0],
        },
      },
    ],
    structures: [
      {
        links: [
          {
            rel: 'datastructure',
            urn: 'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.ECO.MAD:DSD_EO@DF_EO(1.6)',
          },
        ],
        dimensions: {
          series: [
            { id: 'REF_AREA', keyPosition: 0, values: [{ id: 'NOR', name: 'Norway' }] },
            {
              id: 'MEASURE',
              keyPosition: 1,
              values: [{ id: 'BSII', name: 'Balance of primary income' }],
            },
            { id: 'FREQ', keyPosition: 2 },
          ],
          observation: [{ id: 'TIME_PERIOD', keyPosition: 3 }],
        },
        attributes: {
          dimensionGroup: [
            {
              id: 'COMMENT',
              name: 'Comment',
              values: [
                {
                  value: {
                    en: 'The cut-off date for information used in the compilation of the projections is 30 November 2026.',
                  },
                },
              ],
            },
            {
              id: 'DATA_SOURCE',
              name: 'Data source',
              values: [{ value: { en: 'Statistics Norway' } }],
            },
          ],
        },
      },
    ],
  },
};

const MSTI_MSD = {
  data: {
    dataSets: [
      {
        attributes: [],
        dimensionGroupAttributes: {
          '~:~:~:~:~:~:~': [0, 0],
          '0:~:~:~:~:~:~': [null, null, 0],
        },
      },
    ],
    structures: [
      {
        links: [
          {
            rel: 'datastructure',
            urn: 'urn:sdmx:org.sdmx.infomodel.datastructure.Dataflow=OECD.STI.STP:DSD_MSTI@DF_MSTI(1.3)',
          },
        ],
        dimensions: {
          series: [
            { id: 'REF_AREA', keyPosition: 0, values: [{ id: 'ARG', name: 'Argentina' }] },
            { id: 'FREQ', keyPosition: 1 },
            { id: 'MEASURE', keyPosition: 2 },
            { id: 'UNIT_MEASURE', keyPosition: 3 },
            { id: 'PRICE_BASE', keyPosition: 4 },
            { id: 'TRANSFORMATION', keyPosition: 5 },
          ],
          observation: [{ id: 'TIME_PERIOD', keyPosition: 6 }],
        },
        attributes: {
          dimensionGroup: [
            {
              id: 'CONTACT',
              name: 'Contact',
              values: [
                {
                  value: {
                    en: '<p>Questions can be sent to <a href="mailto:RDSurvey@oecd.org">RDSurvey@oecd.org</a>.</p>',
                  },
                },
              ],
            },
            {
              id: 'DATE_LAST_UPDATE',
              name: 'Date last updated - last updated',
              values: [{ value: { en: '30 March 2026' } }],
            },
            {
              id: 'STAT_CONC_DEF',
              name: 'Statistical concepts and definitions',
              values: [{ value: { en: '<p>Argentina R&amp;D coverage note.</p>' } }],
            },
          ],
        },
      },
    ],
  },
};

/** Build a large synthetic MSD payload to exercise default limit 20, cap 200, and pagination. */
function makeManyNotesMsd(count: number) {
  const values = Array.from({ length: count }, (_, i) => ({
    id: `C${String(i).padStart(3, '0')}`,
    name: `Country ${i}`,
  }));
  const dga: Record<string, number[]> = {};
  for (let i = 0; i < count; i++) {
    dga[`${i}:~:~`] = [0];
  }
  return {
    data: {
      dataSets: [{ attributes: [], dimensionGroupAttributes: dga }],
      structures: [
        {
          dimensions: {
            series: [
              { id: 'REF_AREA', keyPosition: 0, values },
              { id: 'MEASURE', keyPosition: 1 },
            ],
            observation: [{ id: 'TIME_PERIOD', keyPosition: 2 }],
          },
          attributes: {
            dimensionGroup: [
              {
                id: 'DATA_SOURCE',
                name: 'Data source',
                values: [{ value: { en: 'National statistical office' } }],
              },
            ],
          },
        },
      ],
    },
  };
}

describe('oecdGetMethodology', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    getServerConfig().clampLimits = true;
    initStructureService();
  });

  afterEach(() => {
    http.restore();
    getServerConfig().clampLimits = true;
    vi.restoreAllMocks();
  });

  it('passes mcp-ts-core definition linting (format-parity, depth, enrichment, errors) with zero errors or warnings', () => {
    const report = validateDefinitions({ tools: [oecdGetMethodology] });
    expect(report.passed).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('returns Korea series break, contact, and open-country concept note, and caches follow-up key/topic/offset calls with 0 extra requests', async () => {
    const dsdUrl = `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M?references=datastructure`;
    const msdUrl = `${FAKE_BASE}/v2/data/dataflow/OECD.SDD.TPS/DSD_LFS%40DF_IALFS_UNE_M/~/*?attributes=msd&measures=none`;

    http.route(
      { match: dsdUrl, respond: () => cacheableJson(LFS_DSD) },
      {
        match: msdUrl,
        respond: () =>
          Response.json(LFS_MSD, { headers: { 'cache-control': 'public,max-age=7200' } }),
      },
    );

    const korResult = await runToolContract(oecdGetMethodology, {
      flow_ref: LFS_FLOW,
      key: 'KOR........',
    });
    expect(korResult.isError).toBeUndefined();
    const korData = korResult.structuredContent as {
      flow_ref: string;
      version?: string;
      notes: Array<{
        topic: string;
        topic_name: string;
        applies_to: Record<string, { code: string; label: string }>;
        text: string;
      }>;
      topics: Array<{ id: string; name: string; count: number }>;
      total: number;
      source: string;
    };
    expect(korData.flow_ref).toBe(LFS_FLOW);
    expect(korData.version).toBe('1.0');
    expect(korData.source).toBe('OECD');
    expect(korData.total).toBe(3);
    expect(korData.notes.map((n) => n.topic)).toEqual([
      'STAT_CONC_DEF',
      'CONTACT',
      'QUALITY_ASSMNT',
    ]);
    expect(korData.notes[2]?.text).toContain('job search criterion changed from 1 week to 4 weeks');
    expect(korData.topics).toEqual([
      { id: 'CONTACT', name: 'Contact', count: 1 },
      { id: 'QUALITY_ASSMNT', name: 'Quality management - quality assessment', count: 1 },
      { id: 'STAT_CONC_DEF', name: 'Statistical concepts and definitions', count: 1 },
    ]);

    const korText = (korResult.content as Array<{ text?: string }>).map((b) => b.text).join('\n');
    expect(korText).toContain('Statistics Korea');
    expect(korText).toContain('job search criterion changed from 1 week to 4 weeks');
    expect(korText).toContain('`QUALITY_ASSMNT`');
    expect(korText).toContain('`REF_AREA`=`KOR` (Korea)');
    expect(korText).not.toContain('\\_');

    // First call issued exactly 2 requests: DSD + v2 MSD with SDMX v2 Accept header.
    expect(http.calls).toHaveLength(2);
    expect(http.calls[1]?.request.headers.get('accept')).toBe(METHODOLOGY_ACCEPT);

    // Repeat calls with KOR+JPN, lowercase key, topic filter, CRI (&iacute;), and offset cost 0 requests!
    const bothCtx = createMockContext({ errors: oecdGetMethodology.errors });
    const both = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: LFS_FLOW, key: 'KOR+JPN........' }),
      bothCtx,
    );
    expect(both.total).toBe(6);
    expect(both.notes[0]?.topic).toBe('STAT_CONC_DEF');
    expect(both.topics[0]).toEqual({
      id: 'QUALITY_ASSMNT',
      name: 'Quality management - quality assessment',
      count: 2,
    });

    // Topic filter is case-insensitive and preserves post-key topics summary before topic filtering.
    const topicFiltered = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({
        flow_ref: LFS_FLOW,
        key: 'kor+jpn........',
        topic: 'quality_assmnt',
      }),
      createMockContext({ errors: oecdGetMethodology.errors }),
    );
    expect(topicFiltered.total).toBe(2);
    expect(topicFiltered.notes.every((n) => n.topic === 'QUALITY_ASSMNT')).toBe(true);
    expect(topicFiltered.topics).toEqual(both.topics);

    // Costa Rica CONTACT decodes &iacute; -> í cleanly.
    const cri = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: LFS_FLOW, key: 'CRI........', topic: 'CONTACT' }),
      createMockContext({ errors: oecdGetMethodology.errors }),
    );
    expect(cri.notes[0]?.text).toBe('Instituto Nacional de Estadística y Censos (INEC)');

    // Still only the original 2 requests!
    expect(http.calls).toHaveLength(2);
  });

  it('returns DF_EO cut-off note under COMMENT with bound MEASURE and DF_MSTI dataset-wide {} notes first', async () => {
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.ECO.MAD/DSD_EO@DF_EO?references=datastructure`,
        respond: () => cacheableJson(EO_DSD),
      },
      {
        match: `${FAKE_BASE}/v2/data/dataflow/OECD.ECO.MAD/DSD_EO%40DF_EO/~/*?attributes=msd&measures=none`,
        respond: () => cacheableJson(EO_MSD),
      },
      {
        match: `${FAKE_BASE}/dataflow/OECD.STI.STP/DSD_MSTI@DF_MSTI?references=datastructure`,
        respond: () => cacheableJson(MSTI_DSD),
      },
      {
        match: `${FAKE_BASE}/v2/data/dataflow/OECD.STI.STP/DSD_MSTI%40DF_MSTI/~/*?attributes=msd&measures=none`,
        respond: () => cacheableJson(MSTI_MSD),
      },
    );

    const eo = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: EO_FLOW, topic: 'COMMENT' }),
      createMockContext({ errors: oecdGetMethodology.errors }),
    );
    expect(eo.version).toBe('1.6');
    expect(eo.total).toBe(1);
    expect(eo.notes[0]).toEqual({
      topic: 'COMMENT',
      topic_name: 'Comment',
      applies_to: { MEASURE: { code: 'BSII', label: 'Balance of primary income' } },
      text: 'The cut-off date for information used in the compilation of the projections is 30 November 2026.',
    });

    const msti = await runToolContract(oecdGetMethodology, { flow_ref: MSTI_FLOW });
    const mstiData = msti.structuredContent as {
      notes: Array<{ topic: string; applies_to: Record<string, unknown>; text: string }>;
      total: number;
    };
    expect(mstiData.total).toBe(3);
    expect(mstiData.notes[0]?.applies_to).toEqual({});
    expect(mstiData.notes[1]?.applies_to).toEqual({});
    expect(mstiData.notes[2]?.applies_to).toEqual({
      REF_AREA: { code: 'ARG', label: 'Argentina' },
    });

    const mstiText = (msti.content as Array<{ text?: string }>).map((b) => b.text).join('\n');
    expect(mstiText).toContain('**Applies to:** Dataset-wide (all dimensions)');
    expect(mstiText).toContain('[RDSurvey@oecd.org](mailto:RDSurvey@oecd.org)');
  });

  it('handles HTTP 204 on bare dataflows with empty notes/topics and a clear notice', async () => {
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.TAD.ARP/DF_AEI2024_DASHBOARD?references=datastructure`,
        respond: () => cacheableJson(BARE_DSD),
      },
      {
        match: `${FAKE_BASE}/v2/data/dataflow/OECD.TAD.ARP/DF_AEI2024_DASHBOARD/~/*?attributes=msd&measures=none`,
        respond: () => new Response(null, { status: 204 }),
      },
    );

    const ctx = createMockContext({ errors: oecdGetMethodology.errors });
    const result = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: BARE_FLOW }),
      ctx,
    );

    expect(result).toEqual({
      flow_ref: BARE_FLOW,
      version: '1.0',
      notes: [],
      topics: [],
      total: 0,
      source: 'OECD',
    });
    expect(getEnrichment(ctx).notice).toBe(
      `OECD publishes no reference metadata notes for ${BARE_FLOW}.`,
    );
  });

  it('routes delegated flows to dsd.dataRoot instead of /public/rest', async () => {
    const publicPointer = `${FAKE_BASE}/dataflow/OECD.DCD.FSD/DSD_CRS@DF_CRS?references=datastructure`;
    const publicDirect = `${FAKE_BASE}/datastructure/OECD.DCD.FSD/DSD_CRS`;
    const delegatedRef = `${DELEGATED_ROOT}/dataflow/OECD.DCD.FSD/DSD_CRS@DF_CRS?references=datastructure`;
    const delegatedMsd = `${DELEGATED_ROOT}/v2/data/dataflow/OECD.DCD.FSD/DSD_CRS%40DF_CRS/~/*?attributes=msd&measures=none`;
    const publicMsd = `${FAKE_BASE}/v2/data/dataflow/OECD.DCD.FSD/DSD_CRS%40DF_CRS/~/*?attributes=msd&measures=none`;

    http.route(
      { match: publicPointer, respond: () => cacheableJson(DELEGATED_POINTER) },
      { match: publicDirect, respond: noResultsFound },
      { match: delegatedRef, respond: () => cacheableJson(DELEGATED_DSD) },
      { match: delegatedMsd, respond: () => new Response(null, { status: 204 }) },
      { match: publicMsd, respond: () => new Response('Internal server error', { status: 500 }) },
    );

    const ctx = createMockContext({ errors: oecdGetMethodology.errors });
    const result = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: DELEGATED_FLOW }),
      ctx,
    );

    expect(result.notes).toEqual([]);
    expect(result.total).toBe(0);
    expect(http.calls.map((c) => c.request.url)).toContain(delegatedMsd);
    expect(http.calls.map((c) => c.request.url)).not.toContain(publicMsd);
  });

  it('fails dataflow_not_found before calling v2 MSD on nonexistent flows and missing editions', async () => {
    const bogusRef = `${FAKE_BASE}/dataflow/OECD.FAKE/DSD_NOPE@DF_NOPE?references=datastructure`;
    const missingEd = `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M/9.9?references=datastructure`;
    const latestEd = `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M?references=datastructure`;
    const allEd = `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M/all`;

    http.route(
      { match: bogusRef, respond: noResultsFound },
      { match: missingEd, respond: noResultsFound },
      { match: latestEd, respond: () => cacheableJson(LFS_DSD) },
      {
        match: allEd,
        respond: () =>
          cacheableJson({
            data: {
              dataflows: [
                { id: 'DSD_LFS@DF_IALFS_UNE_M', agencyID: 'OECD.SDD.TPS', version: '1.0' },
              ],
            },
          }),
      },
    );

    const bogusErr = await toolWireError(oecdGetMethodology, {
      flow_ref: 'OECD.FAKE,DSD_NOPE@DF_NOPE',
    });
    expect(bogusErr.code).toBe(JsonRpcErrorCode.NotFound);
    expect(bogusErr.data.reason).toBe('dataflow_not_found');

    const editionErr = await toolWireError(oecdGetMethodology, {
      flow_ref: LFS_FLOW,
      version: '9.9',
    });
    expect(editionErr.code).toBe(JsonRpcErrorCode.NotFound);
    expect(editionErr.data.reason).toBe('dataflow_not_found');
    expect(editionErr.message).toContain('Published editions: 1.0');

    // Never touched any /v2/ endpoint!
    expect(http.calls.some((c) => c.request.url.includes('/v2/'))).toBe(false);
  });

  it('enforces key validation, blank omission, trailing empty segment trimming, dot-only arity notices, and unknown topic/key notices', async () => {
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M?references=datastructure`,
        respond: () => cacheableJson(LFS_DSD),
      },
      {
        match: `${FAKE_BASE}/v2/data/dataflow/OECD.SDD.TPS/DSD_LFS%40DF_IALFS_UNE_M/~/*?attributes=msd&measures=none`,
        respond: () => cacheableJson(LFS_MSD),
      },
    );

    // Invalid character rejects before any fetch and preserves literal underscores.
    const badChar = await toolWireFailure(oecdGetMethodology, {
      flow_ref: LFS_FLOW,
      key: '_bad/key',
    });
    expect(badChar.error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(badChar.error.data.reason).toBe('invalid_key');
    expect(badChar.text).toContain('`_bad/key`');
    expect(http.calls).toHaveLength(0);

    // Too few segments -> invalid_key.
    const tooShort = await toolWireError(oecdGetMethodology, {
      flow_ref: LFS_FLOW,
      key: 'KOR..',
    });
    expect(tooShort.data.reason).toBe('invalid_key');
    expect(tooShort.message).toContain('3 segments');

    // Non-empty extra segment -> invalid_key.
    const tooLong = await toolWireError(oecdGetMethodology, {
      flow_ref: LFS_FLOW,
      key: 'KOR.........2024',
    });
    expect(tooLong.data.reason).toBe('invalid_key');
    expect(tooLong.message).toContain('10 segments');

    // Trailing empty segments trimmed cleanly.
    const trimmed = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: LFS_FLOW, key: 'KOR..........' }),
      createMockContext({ errors: oecdGetMethodology.errors }),
    );
    expect(trimmed.total).toBe(3);

    // Blank key and blank topic treated as omitted.
    const blankCtx = createMockContext({ errors: oecdGetMethodology.errors });
    const blank = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: LFS_FLOW, key: '   ', topic: '   ' }),
      blankCtx,
    );
    expect(blank.total).toBe(7);
    expect(getEnrichment(blankCtx).notice).toBeUndefined();

    // Dot-only key with mismatched arity emits dotOnlyKeyNotice and selects all notes.
    const dotCtx = createMockContext({ errors: oecdGetMethodology.errors });
    const dotRes = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: LFS_FLOW, key: '..' }),
      dotCtx,
    );
    expect(dotRes.total).toBe(7);
    expect(getEnrichment(dotCtx).notice).toBe(
      'The dot-only key has 3 segments; this dataflow has 9 dimensions. Selected all series.',
    );

    // Unknown topic returns empty notes with full post-key topics summary and lists available topic IDs.
    const unknownTopicRes = await runToolContract(oecdGetMethodology, {
      flow_ref: LFS_FLOW,
      key: 'KOR........',
      topic: 'NO_SUCH_TOPIC',
    });
    const unknownTopicData = unknownTopicRes.structuredContent as {
      notes: unknown[];
      topics: Array<{ id: string }>;
      total: number;
      notice?: string;
    };
    expect(unknownTopicData.notes).toEqual([]);
    expect(unknownTopicData.total).toBe(0);
    expect(unknownTopicData.topics.map((t) => t.id)).toEqual([
      'CONTACT',
      'QUALITY_ASSMNT',
      'STAT_CONC_DEF',
    ]);
    expect(unknownTopicData.notice).toContain(
      'Available topics: CONTACT, QUALITY_ASSMNT, STAT_CONC_DEF.',
    );

    // Key matching zero notes produces a clear notice.
    const emptyKeyCtx = createMockContext({ errors: oecdGetMethodology.errors });
    const emptyKey = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: LFS_FLOW, key: '.OTHER.......' }),
      emptyKeyCtx,
    );
    expect(emptyKey.notes).toEqual([]);
    expect(emptyKey.topics).toEqual([]);
    expect(emptyKey.total).toBe(0);
    expect(getEnrichment(emptyKeyCtx).notice).toContain('No methodology notes matched key');
  });

  it('paginates with default limit 20, offset past end, and enforces OECD_CLAMP_LIMITS (cap 200)', async () => {
    const bigDsd = makeDsd('OECD.ECO.MAD', 'DSD_EO@DF_EO', '1.6', ['REF_AREA', 'MEASURE']);
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.ECO.MAD/DSD_EO@DF_EO?references=datastructure`,
        respond: () => cacheableJson(bigDsd),
      },
      {
        match: `${FAKE_BASE}/v2/data/dataflow/OECD.ECO.MAD/DSD_EO%40DF_EO/~/*?attributes=msd&measures=none`,
        respond: () => cacheableJson(makeManyNotesMsd(250)),
      },
    );

    // Default limit 20.
    const defaultCtx = createMockContext({ errors: oecdGetMethodology.errors });
    const firstPage = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: EO_FLOW }),
      defaultCtx,
    );
    expect(firstPage.notes).toHaveLength(20);
    expect(firstPage.total).toBe(250);
    expect(getEnrichment(defaultCtx).totalCount).toBe(250);
    expect(getEnrichment(defaultCtx).notice).toContain('Showing notes 1–20 of 250.');
    expect(getEnrichment(defaultCtx).notice).toContain('Advance offset to 20');

    // Clamp limit 500 -> 200 with clamp notice preserved as leading code span on content[].
    const clampedWire = await runToolContract(oecdGetMethodology, {
      flow_ref: EO_FLOW,
      limit: 500,
    });
    const clampedData = clampedWire.structuredContent as { notes: unknown[]; notice?: string };
    expect(clampedData.notes).toHaveLength(200);
    expect(clampedData.notice).toMatch(
      /^`limit` 500 is above the per-call maximum of 200; served 200\./,
    );
    const clampedText = (clampedWire.content as Array<{ text?: string }>)
      .map((b) => b.text)
      .join('\n');
    expect(clampedText).toContain(
      '> `limit` 500 is above the per-call maximum of 200; served 200.',
    );

    // Last page notice.
    const lastCtx = createMockContext({ errors: oecdGetMethodology.errors });
    const lastPage = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: EO_FLOW, offset: 240, limit: 20 }),
      lastCtx,
    );
    expect(lastPage.notes).toHaveLength(10);
    expect(getEnrichment(lastCtx).notice).toContain(
      'Showing notes 241–250 of 250. This is the last page.',
    );

    // Offset past the end returns empty page + notice.
    const pastCtx = createMockContext({ errors: oecdGetMethodology.errors });
    const pastEnd = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: EO_FLOW, offset: 300 }),
      pastCtx,
    );
    expect(pastEnd.notes).toEqual([]);
    expect(pastEnd.total).toBe(250);
    expect(getEnrichment(pastCtx).notice).toContain('Offset 300 is past the 250 matching notes');

    // Under OECD_CLAMP_LIMITS=false, advertises maximum 200 and rejects 201 before any request.
    getServerConfig().clampLimits = false;
    const limitSchema = z.toJSONSchema(oecdGetMethodology.input).properties?.limit;
    expect(limitSchema).toMatchObject({ type: 'integer', maximum: 200 });
    expect(oecdGetMethodology.input.safeParse({ flow_ref: EO_FLOW, limit: 201 }).success).toBe(
      false,
    );
    expect(oecdGetMethodology.input.safeParse({ flow_ref: EO_FLOW, limit: 200 }).success).toBe(
      true,
    );
  });

  it('surfaces declared error contract reasons on the wire for invalid_flow_ref and upstream failures', async () => {
    // 1. invalid_flow_ref
    const badRef = await toolWireFailure(oecdGetMethodology, { flow_ref: 'NOT_A_FLOW_REF' });
    expect(badRef.error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(badRef.error.data).toMatchObject({
      reason: 'invalid_flow_ref',
      recovery: { hint: declaredRecovery(oecdGetMethodology, 'invalid_flow_ref') },
    });
    expect(http.calls).toHaveLength(0);

    // 2. rate_limited (429 with long Retry-After so retries short-circuit immediately)
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M?references=datastructure`,
        respond: () => cacheableJson(LFS_DSD),
      },
      {
        match: `${FAKE_BASE}/v2/data/dataflow/OECD.SDD.TPS/DSD_LFS%40DF_IALFS_UNE_M/~/*?attributes=msd&measures=none`,
        respond: () =>
          new Response('Too many requests', { status: 429, headers: { 'retry-after': '99999' } }),
      },
    );
    const throttled = await toolWireError(oecdGetMethodology, { flow_ref: LFS_FLOW });
    expect(throttled.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(throttled.data).toMatchObject({
      reason: 'rate_limited',
      retryable: true,
      recovery: { hint: declaredRecovery(oecdGetMethodology, 'rate_limited') },
    });

    // 3. upstream_redirect (302 on v2 MSD)
    http.reset();
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M?references=datastructure`,
        respond: () => cacheableJson(LFS_DSD),
      },
      {
        match: `${FAKE_BASE}/v2/data/dataflow/OECD.SDD.TPS/DSD_LFS%40DF_IALFS_UNE_M/~/*?attributes=msd&measures=none`,
        respond: () =>
          new Response(null, { status: 302, headers: { location: 'https://other.test' } }),
      },
    );
    const redirected = await toolWireError(oecdGetMethodology, { flow_ref: LFS_FLOW });
    expect(redirected.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(redirected.data.reason).toBe('upstream_redirect');

    // 4. upstream_unreadable (HTML proxy page on v2 MSD)
    http.reset();
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M?references=datastructure`,
        respond: () => cacheableJson(LFS_DSD),
      },
      {
        match: `${FAKE_BASE}/v2/data/dataflow/OECD.SDD.TPS/DSD_LFS%40DF_IALFS_UNE_M/~/*?attributes=msd&measures=none`,
        respond: () =>
          new Response(PROXY_PAGE.kind === 'answer' ? PROXY_PAGE.body : '', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      },
    );
    const unreadable = await toolWireError(oecdGetMethodology, { flow_ref: LFS_FLOW });
    expect(unreadable.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(unreadable.data.reason).toBe('upstream_unreadable');

    // 5. upstream_error (HTTP 403 on v2 MSD)
    http.reset();
    http.route(
      {
        match: `${FAKE_BASE}/dataflow/OECD.SDD.TPS/DSD_LFS@DF_IALFS_UNE_M?references=datastructure`,
        respond: () => cacheableJson(LFS_DSD),
      },
      {
        match: `${FAKE_BASE}/v2/data/dataflow/OECD.SDD.TPS/DSD_LFS%40DF_IALFS_UNE_M/~/*?attributes=msd&measures=none`,
        respond: () => new Response('Access denied', { status: 403 }),
      },
    );
    const err403 = await toolWireError(oecdGetMethodology, { flow_ref: LFS_FLOW });
    expect(err403.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err403.data.reason).toBe('upstream_error');
    expect(err403.message).toContain('HTTP 403');

    // 6. Explicit edition routes v2 MSD to /{version}/* and pins edition notice on HTTP 204.
    http.reset();
    const versionedDsd = `${FAKE_BASE}/dataflow/OECD.TAD.ARP/DF_AEI2024_DASHBOARD/1.0?references=datastructure`;
    const versionedMsd = `${FAKE_BASE}/v2/data/dataflow/OECD.TAD.ARP/DF_AEI2024_DASHBOARD/1.0/*?attributes=msd&measures=none`;
    http.route(
      { match: versionedDsd, respond: () => cacheableJson(BARE_DSD) },
      { match: versionedMsd, respond: () => new Response(null, { status: 204 }) },
    );
    const verCtx = createMockContext({ errors: oecdGetMethodology.errors });
    const verRes = await oecdGetMethodology.handler(
      oecdGetMethodology.input.parse({ flow_ref: BARE_FLOW, version: '1.0' }),
      verCtx,
    );
    expect(verRes.version).toBe('1.0');
    expect(getEnrichment(verCtx).notice).toBe(
      `OECD publishes no reference metadata notes for ${BARE_FLOW} edition 1.0.`,
    );
    expect(http.calls.map((c) => c.request.url)).toEqual([versionedDsd, versionedMsd]);

    // 7. Caller AbortSignal cancellation bubbles as RequestCancelled, never degraded success.
    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error('caller cancelled'));
    const abortCtx = createMockContext({
      errors: oecdGetMethodology.errors,
      signal: abortCtrl.signal,
    });
    let abortErr: unknown;
    try {
      await oecdGetMethodology.handler(
        oecdGetMethodology.input.parse({ flow_ref: LFS_FLOW }),
        abortCtx,
      );
    } catch (err) {
      abortErr = err;
    }
    expect((abortErr as { code?: number }).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('round-trips upstream punctuation, links, lists, and edge-underscore codes safely through CommonMark', () => {
    const md = new MarkdownIt({ html: true });
    const punctuation = 'A*B* [C](https://invalid.example) | <tag> &amp; `D` _E_ ~F~';
    const blocks = oecdGetMethodology.format!({
      flow_ref: 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M',
      version: '1.0',
      topics: [{ id: '_TOPIC', name: punctuation, count: 1 }],
      notes: [
        {
          topic: '_TOPIC',
          topic_name: punctuation,
          applies_to: {
            SEX: { code: '_T', label: 'Total' },
            NOTE_DIM: { code: punctuation, label: punctuation },
          },
          text: 'Covers *literal* <script>x</script> — see [OECD guide](https://oecd.org/guide).\n\n- Item one\n- Item two',
        },
      ],
      total: 1,
      source: 'OECD',
    });

    const source = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(source).toContain('`_TOPIC`');
    expect(source).toContain('`SEX`=`_T` (Total)');
    expect(source).not.toContain('\\_T');

    const tokens = md.parse(source, {});
    const hrefs = tokens
      .flatMap((t) => t.children ?? [])
      .filter((t) => t.type === 'link_open')
      .map((t) => t.attrGet('href'));
    expect(hrefs).toEqual(['https://oecd.org/guide']);
    expect(tokens.filter((t) => t.type === 'list_item_open')).toHaveLength(2);
    // Raw <script> must be escaped, never emitted as raw HTML.
    expect(tokens.some((t) => t.type === 'html_inline' || t.type === 'html_block')).toBe(false);
  });

  it('#95: resolves archived OECD flow via /archive/rest v2 MSD (204), emits archived: true, and joins notices cleanly', async () => {
    const archiveRoot = `${FAKE_BASE}/archive/rest`;
    http.route(
      {
        match: `${archiveRoot}/dataflow/OECD/DF_EO83_OUTLOOK83?references=datastructure`,
        respond: () =>
          cacheableJson(
            makeDsd('OECD', 'DF_EO83_OUTLOOK83', '1.0', ['LOCATION', 'VARIABLE', 'FREQUENCY']),
          ),
      },
      {
        match: `${archiveRoot}/v2/data/dataflow/OECD/DF_EO83_OUTLOOK83/~/*?attributes=msd&measures=none`,
        respond: () => new Response(null, { status: 204 }),
      },
    );

    const res = await runToolContract(oecdGetMethodology, {
      flow_ref: 'oecd,DF_EO83_OUTLOOK83',
      limit: 500,
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      flow_ref: 'oecd,DF_EO83_OUTLOOK83',
      archived: true,
      version: '1.0',
      notes: [],
      topics: [],
      total: 0,
    });
    const notice = (res.structuredContent as { notice: string }).notice;
    expect(notice).toMatch(
      /^`limit` 500 is above the per-call maximum of 200; served 200\. This is an archived OECD dataflow that OECD no longer updates\. OECD publishes no reference metadata notes for oecd,DF_EO83_OUTLOOK83\.$/,
    );
    const text = res.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Status: archived (no longer updated by OECD)');
    expect(text).toContain('`limit` 500');
    expect(text).not.toContain('\\`limit\\`');
    expect(text).toContain('This is an archived OECD dataflow that OECD no longer updates.');
    expect(http.calls.map((c) => c.request.url)).toEqual([
      `${archiveRoot}/dataflow/OECD/DF_EO83_OUTLOOK83?references=datastructure`,
      `${archiveRoot}/v2/data/dataflow/OECD/DF_EO83_OUTLOOK83/~/*?attributes=msd&measures=none`,
    ]);
  });
});

describe('oecdGetMethodology upstream timeouts and outages', () => {
  onPinnedClock();

  beforeEach(() => {
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  it('surfaces upstream_timeout when v2 MSD stalls past retries', async () => {
    const fake = installScriptedFetch((url) =>
      url.includes('/v2/') ? STALL : scriptedJson(LFS_DSD),
    );
    try {
      const settled = await onFakeTime(() =>
        toolWireError(oecdGetMethodology, { flow_ref: LFS_FLOW }),
      );
      expect(settled.error).toBeUndefined();
      expect(settled.value?.code).toBe(JsonRpcErrorCode.Timeout);
      expect(settled.value?.data).toMatchObject({
        reason: 'upstream_timeout',
        retryable: true,
        recovery: { hint: declaredRecovery(oecdGetMethodology, 'upstream_timeout') },
      });
    } finally {
      fake.restore();
    }
  });

  it('surfaces upstream_unavailable when v2 MSD returns 503 across retries', async () => {
    const fake = installScriptedFetch((url) =>
      url.includes('/v2/')
        ? { kind: 'answer', status: 503, body: 'Service Unavailable' }
        : scriptedJson(LFS_DSD),
    );
    try {
      const settled = await onFakeTime(() =>
        toolWireError(oecdGetMethodology, { flow_ref: LFS_FLOW }),
      );
      expect(settled.error).toBeUndefined();
      expect(settled.value?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(settled.value?.data).toMatchObject({
        reason: 'upstream_unavailable',
        retryable: true,
        recovery: { hint: declaredRecovery(oecdGetMethodology, 'upstream_unavailable') },
      });
    } finally {
      fake.restore();
    }
  });
});
