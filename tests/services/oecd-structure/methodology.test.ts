/**
 * @fileoverview Unit tests for OECD SDMX-JSON v2 reference metadata decoding,
 * local key filtering, topic summarization, and cached fetching.
 * @module tests/services/oecd-structure/methodology.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UpstreamBudget } from '@/services/oecd-http/upstream-budget.js';
import {
  decodeMethodology,
  fetchMethodology,
  filterMethodologyNotes,
  METHODOLOGY_ACCEPT,
  summarizeMethodologyTopics,
} from '@/services/oecd-structure/methodology.js';
import { initStructureService } from '@/services/oecd-structure/oecd-structure-service.js';

vi.hoisted(() => {
  process.env.OECD_BASE_URL = 'https://fake.oecd.test';
  process.env.OECD_TIMEOUT_MS = '5000';
});

const FAKE_BASE = 'https://fake.oecd.test';
const LFS_FLOW = 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M';
const LFS_DIMS = [
  'REF_AREA',
  'MEASURE',
  'UNIT_MEASURE',
  'TRANSFORMATION',
  'ADJUSTMENT',
  'SEX',
  'AGE',
  'ACTIVITY',
  'FREQ',
];

/** Realistic SDMX-JSON v2 MSD slice matching OECD's live `DF_IALFS_UNE_M` payload. */
const LFS_MSD_PAYLOAD = {
  data: {
    dataSets: [
      {
        action: 'Information',
        attributes: [],
        dimensionGroupAttributes: {
          // Bound to KOR, UNE_LF_M, PT_LF_SUB — CONTACT + QUALITY_ASSMNT
          '0:0:0:~:~:~:~:~:~:~': [0, 0, null, null, 0],
          // Bound to JPN, UNE_LF_M, PT_LF_SUB — QUALITY_ASSMNT + REC_USE_LIM + trailing annotation idx
          '1:0:0:~:~:~:~:~:~:~': [null, null, 0, 0, 1, 99],
          // Bound to CRI — CONTACT with &iacute;
          '2:0:0:~:~:~:~:~:~:~': [1, null, null, null, null],
          // Open on REF_AREA, bound to MEASURE=UNE_LF_M — STAT_CONC_DEF
          '~:0:~:~:~:~:~:~:~:~': [null, null, null, null, null, 0],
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
                { value: { en: '<p>Statistics Korea</p>', fr: '<p>Statistique Cor&eacute;e</p>' } },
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
              ],
            },
            {
              id: 'DISS_ORG',
              name: 'Dissemination agency',
              values: [{ value: { en: 'Statistics Bureau' } }],
            },
            {
              id: 'REC_USE_LIM',
              name: 'Recommended uses and limitations',
              values: [
                {
                  value: {
                    en: 'The 2011 results for whole Japan excludes three prefectures.',
                  },
                },
              ],
            },
            {
              id: 'DATA_SOURCE',
              name: 'Data source',
              values: [
                { value: { en: '<p>Economically Active Population Survey</p>' } },
                { value: { en: '<p>Labour Force Survey (Japan)</p>' } },
              ],
            },
            {
              id: 'STAT_CONC_DEF',
              name: 'Statistical concepts and definitions',
              values: [
                {
                  value: {
                    en: '<p>The unemployment rate is the ratio of persons unemployed to the labour force.</p>',
                  },
                },
              ],
            },
          ],
          series: [],
          observation: [],
        },
      },
    ],
  },
};

describe('decodeMethodology', () => {
  it('returns noContent: true with empty notes for HTTP 204 (undefined payload)', () => {
    expect(decodeMethodology(undefined, LFS_FLOW)).toEqual({
      noContent: true,
      notes: [],
    });
  });

  it('decodes dimensionGroupAttributes broadest-first, decodes &iacute;, ignores trailing annotation indices, and extracts version', () => {
    const decoded = decodeMethodology(LFS_MSD_PAYLOAD, LFS_FLOW);

    expect(decoded.noContent).toBe(false);
    expect(decoded.version).toBe('1.0');
    expect(decoded.notes).toHaveLength(8);

    // Broadest scope first: 1-bound-dim STAT_CONC_DEF precedes all 3-bound-dim notes.
    expect(decoded.notes[0]).toEqual({
      topic: 'STAT_CONC_DEF',
      topicName: 'Statistical concepts and definitions',
      appliesTo: { MEASURE: { code: 'UNE_LF_M', label: 'Monthly unemployment rate' } },
      text: 'The unemployment rate is the ratio of persons unemployed to the labour force.',
    });

    // Costa Rica CONTACT decodes &iacute; -> í and sorts before KOR under CONTACT (CRI < KOR).
    const contacts = decoded.notes.filter((n) => n.topic === 'CONTACT');
    expect(contacts.map((n) => n.appliesTo.REF_AREA?.code)).toEqual(['CRI', 'KOR']);
    expect(contacts[0]?.text).toBe('Instituto Nacional de Estadística y Censos (INEC)');

    // Trailing annotation index (99) past dimensionGroup.length is ignored cleanly.
    const jpnTopics = decoded.notes
      .filter((n) => n.appliesTo.REF_AREA?.code === 'JPN')
      .map((n) => n.topic);
    expect(jpnTopics).toEqual(['DATA_SOURCE', 'DISS_ORG', 'REC_USE_LIM']);
  });

  it('decodes all-tilde dimensionGroupAttributes and dataSets[0].attributes as dataset-wide {}', () => {
    const payload = {
      data: {
        dataSets: [
          {
            attributes: [0, null],
            dimensionGroupAttributes: {
              '~:~:~': [0, 0],
              '0:~:~': [1, null],
            },
          },
        ],
        structures: [
          {
            dimensions: {
              series: [
                { id: 'REF_AREA', keyPosition: 0, values: [{ id: 'ARG', name: 'Argentina' }] },
                { id: 'MEASURE', keyPosition: 1 },
              ],
              observation: [{ id: 'TIME_PERIOD', keyPosition: 2 }],
            },
            attributes: {
              dataSet: [
                {
                  id: 'DATE_LAST_UPDATE',
                  name: 'Date last updated',
                  values: [{ value: '30 March 2026' }],
                },
                { id: 'EMPTY_DS', name: 'Empty', values: [{ value: { en: '   ' } }] },
              ],
              dimensionGroup: [
                {
                  id: 'STAT_CONC_DEF',
                  name: 'Statistical concepts and definitions',
                  values: [
                    { value: { en: '<p>Dataset-wide concept note.</p>' } },
                    { value: { en: '<p>Argentina country note.</p>' } },
                  ],
                },
                {
                  id: 'CONTACT',
                  name: 'Contact',
                  values: [
                    {
                      value: {
                        en: '<p>Write to <a href="mailto:RDSurvey@oecd.org">RDSurvey@oecd.org</a>.</p>',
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

    const decoded = decodeMethodology(payload, 'OECD.STI.STP,DSD_MSTI@DF_MSTI');

    expect(decoded.notes).toEqual([
      {
        topic: 'CONTACT',
        topicName: 'Contact',
        appliesTo: {},
        text: 'Write to [RDSurvey@oecd.org](mailto:RDSurvey@oecd.org).',
      },
      {
        topic: 'DATE_LAST_UPDATE',
        topicName: 'Date last updated',
        appliesTo: {},
        text: '30 March 2026',
      },
      {
        topic: 'STAT_CONC_DEF',
        topicName: 'Statistical concepts and definitions',
        appliesTo: {},
        text: 'Dataset-wide concept note.',
      },
      {
        topic: 'STAT_CONC_DEF',
        topicName: 'Statistical concepts and definitions',
        appliesTo: { REF_AREA: { code: 'ARG', label: 'Argentina' } },
        text: 'Argentina country note.',
      },
    ]);
  });

  it('falls back to non-English locale when en is empty markup (<br/>) and skips wholly blank notes', () => {
    const payload = {
      data: {
        dataSets: [
          {
            dimensionGroupAttributes: {
              '0:~': [0, 0, 0],
            },
          },
        ],
        structures: [
          {
            dimensions: {
              series: [
                { id: 'REF_AREA', keyPosition: 0, values: [{ id: 'SWE', name: 'Sweden' }] },
                { id: 'MEASURE', keyPosition: 1 },
              ],
            },
            attributes: {
              dimensionGroup: [
                {
                  id: 'DATA_SOURCE',
                  name: 'Data source',
                  values: [
                    {
                      value: {
                        en: '<br/>',
                        fr: 'Thomson Reuters, datastream<br/>',
                      },
                    },
                  ],
                },
                {
                  id: 'COMMENT',
                  name: 'Comment',
                  values: [{ value: { en: '<br/>', fr: '   ' } }],
                },
                {
                  id: 'DISS_ORG',
                  name: 'Dissemination agency',
                  values: [{ value: 'Plain unlocalized string' }],
                },
              ],
            },
          },
        ],
      },
    };

    const decoded = decodeMethodology(payload, 'OECD.ECO.MAD,DSD_EO@DF_EO');
    expect(decoded.notes).toEqual([
      {
        topic: 'DATA_SOURCE',
        topicName: 'Data source',
        appliesTo: { REF_AREA: { code: 'SWE', label: 'Sweden' } },
        text: 'Thomson Reuters, datastream',
      },
      {
        topic: 'DISS_ORG',
        topicName: 'Dissemination agency',
        appliesTo: { REF_AREA: { code: 'SWE', label: 'Sweden' } },
        text: 'Plain unlocalized string',
      },
    ]);
  });

  it('handles sparse upstream payloads with missing names and empty dataSets cleanly', () => {
    const sparse = {
      data: {
        dataSets: [{ dimensionGroupAttributes: { '0': [0] } }],
        structures: [
          {
            dimensions: {
              series: [{ id: 'REF_AREA', values: [{ id: 'USA' }] }],
            },
            attributes: {
              dimensionGroup: [{ id: 'NOTE', values: [{ fr: 'Texte seul' }] }],
            },
          },
        ],
      },
    };

    expect(decodeMethodology(sparse, 'OECD,DF').notes).toEqual([
      {
        topic: 'NOTE',
        topicName: 'NOTE',
        appliesTo: { REF_AREA: { code: 'USA', label: 'USA' } },
        text: 'Texte seul',
      },
    ]);

    expect(decodeMethodology({ data: { dataSets: [], structures: [] } }, 'OECD,DF')).toEqual({
      noContent: false,
      notes: [],
    });
  });

  it('throws TypeError on edition mismatch, malformed shapes, or unresolvable bound coordinates', () => {
    expect(() => decodeMethodology(LFS_MSD_PAYLOAD, LFS_FLOW, '2.0')).toThrow(TypeError);
    expect(() => decodeMethodology({ data: {} }, LFS_FLOW)).toThrow(TypeError);
    expect(() =>
      decodeMethodology(
        {
          data: {
            dataSets: [{ dimensionGroupAttributes: { '99:~': [0] } }],
            structures: [
              {
                dimensions: {
                  series: [{ id: 'REF_AREA', keyPosition: 0, values: [{ id: 'KOR' }] }],
                },
                attributes: {
                  dimensionGroup: [{ id: 'CONTACT', values: [{ value: { en: 'Real note' } }] }],
                },
              },
            ],
          },
        },
        LFS_FLOW,
      ),
    ).toThrow(TypeError);
  });
});

describe('filterMethodologyNotes and summarizeMethodologyTopics', () => {
  it('filters locally by pinned segments case-insensitively while keeping open dimensions and dataset-wide notes', () => {
    const { notes } = decodeMethodology(LFS_MSD_PAYLOAD, LFS_FLOW);

    const kor = filterMethodologyNotes(notes, 'KOR........', LFS_DIMS);
    expect(kor.map((n) => n.topic)).toEqual([
      'STAT_CONC_DEF',
      'CONTACT',
      'DATA_SOURCE',
      'QUALITY_ASSMNT',
    ]);

    const korLower = filterMethodologyNotes(notes, 'kor........', LFS_DIMS);
    expect(korLower).toEqual(kor);

    const korJpn = filterMethodologyNotes(notes, 'KOR+JPN........', LFS_DIMS);
    expect(korJpn).toHaveLength(7);
    expect(korJpn[0]?.topic).toBe('STAT_CONC_DEF');

    const topics = summarizeMethodologyTopics(korJpn);
    expect(topics).toEqual([
      { id: 'DATA_SOURCE', name: 'Data source', count: 2 },
      { id: 'CONTACT', name: 'Contact', count: 1 },
      { id: 'DISS_ORG', name: 'Dissemination agency', count: 1 },
      { id: 'QUALITY_ASSMNT', name: 'Quality management - quality assessment', count: 1 },
      { id: 'REC_USE_LIM', name: 'Recommended uses and limitations', count: 1 },
      { id: 'STAT_CONC_DEF', name: 'Statistical concepts and definitions', count: 1 },
    ]);

    // Wildcard keys and omitted key return every note.
    expect(filterMethodologyNotes(notes, undefined, LFS_DIMS)).toHaveLength(notes.length);
    expect(filterMethodologyNotes(notes, 'all', LFS_DIMS)).toHaveLength(notes.length);
    expect(filterMethodologyNotes(notes, '........', LFS_DIMS)).toHaveLength(notes.length);
  });

  it('decodes percent-encoded key codes and rejects unmatched pinned values', () => {
    const { notes } = decodeMethodology(LFS_MSD_PAYLOAD, LFS_FLOW);

    // %4B%4F%52 decodes to KOR.
    const encoded = filterMethodologyNotes(notes, '%4B%4F%52........', LFS_DIMS);
    expect(encoded.map((n) => n.topic)).toEqual([
      'STAT_CONC_DEF',
      'CONTACT',
      'DATA_SOURCE',
      'QUALITY_ASSMNT',
    ]);

    // USA has no country-specific notes here; only the open-country STAT_CONC_DEF remains.
    const usa = filterMethodologyNotes(notes, 'USA........', LFS_DIMS);
    expect(usa.map((n) => n.topic)).toEqual(['STAT_CONC_DEF']);

    // Pinning MEASURE to an unknown code excludes STAT_CONC_DEF (which binds MEASURE=UNE_LF_M).
    const none = filterMethodologyNotes(notes, '.OTHER.......', LFS_DIMS);
    expect(none).toEqual([]);
  });
});

describe('fetchMethodology', () => {
  const http = createFetchMock();

  beforeEach(() => {
    http.reset();
    http.install();
    process.env.OECD_BASE_URL = FAKE_BASE;
    process.env.OECD_TIMEOUT_MS = '5000';
    initStructureService();
  });

  it('sends the SDMX-JSON v2 Accept header, encodes @ as %40, and caches both 200 and 204 responses', async () => {
    const v2Url = `${FAKE_BASE}/v2/data/dataflow/OECD.SDD.TPS/DSD_LFS%40DF_IALFS_UNE_M/~/*?attributes=msd&measures=none`;
    const bare204Url = `${FAKE_BASE}/v2/data/dataflow/OECD.TAD.ARP/DF_AEI2024_DASHBOARD/~/*?attributes=msd&measures=none`;

    http.route(
      {
        match: v2Url,
        respond: () =>
          Response.json(LFS_MSD_PAYLOAD, {
            headers: { 'cache-control': 'public,max-age=7200' },
          }),
      },
      {
        match: bare204Url,
        respond: () =>
          new Response(null, {
            status: 204,
            headers: { 'cache-control': 'public,max-age=7200' },
          }),
      },
    );

    try {
      const budget = new UpstreamBudget();
      const first = await fetchMethodology(budget, LFS_FLOW, FAKE_BASE);
      const second = await fetchMethodology(budget, LFS_FLOW, FAKE_BASE);

      expect(first.notes).toHaveLength(8);
      expect(second).toBe(first);
      expect(http.calls).toHaveLength(1);
      expect(http.calls[0]?.request.headers.get('accept')).toBe(METHODOLOGY_ACCEPT);

      const emptyFirst = await fetchMethodology(
        budget,
        'OECD.TAD.ARP,DF_AEI2024_DASHBOARD',
        FAKE_BASE,
      );
      const emptySecond = await fetchMethodology(
        budget,
        'OECD.TAD.ARP,DF_AEI2024_DASHBOARD',
        FAKE_BASE,
      );
      expect(emptyFirst).toEqual({ noContent: true, notes: [] });
      expect(emptySecond).toBe(emptyFirst);
      expect(http.calls).toHaveLength(2);
    } finally {
      http.restore();
    }
  });

  it('classifies malformed v2 JSON as SerializationError', async () => {
    const v2Url = `${FAKE_BASE}/v2/data/dataflow/OECD.SDD.TPS/DSD_LFS%40DF_IALFS_UNE_M/1.0/*?attributes=msd&measures=none`;
    http.route({
      match: v2Url,
      respond: () => Response.json({ data: { unexpected: true } }),
    });

    try {
      const err = await fetchMethodology(new UpstreamBudget(), LFS_FLOW, FAKE_BASE, '1.0').catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.SerializationError);
    } finally {
      http.restore();
    }
  });

  it('canonicalizes lowercase archived agency "oecd" in the v2 MSD URL so cache entries are shared', async () => {
    const archiveRoot = 'https://sdmx.oecd.org/archive/rest';
    const canonicalUrl = `${archiveRoot}/v2/data/dataflow/OECD/DF_EO83_OUTLOOK83/~/*?attributes=msd&measures=none`;
    http.route({
      match: canonicalUrl,
      respond: () =>
        new Response(null, {
          status: 204,
          headers: { 'cache-control': 'public,max-age=7200' },
        }),
    });

    try {
      const budget = new UpstreamBudget();
      const first = await fetchMethodology(budget, 'oecd,DF_EO83_OUTLOOK83', archiveRoot);
      const second = await fetchMethodology(budget, 'OECD,DF_EO83_OUTLOOK83', archiveRoot);
      expect(first).toEqual({ noContent: true, notes: [] });
      expect(second).toBe(first);
      expect(http.calls).toHaveLength(1);
    } finally {
      http.restore();
    }
  });
});
