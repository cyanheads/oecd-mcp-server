/**
 * @fileoverview Real capacity-two canvas lifecycle and spill response contracts.
 * @module tests/tools/query-dataset-canvas.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CanvasRegistry,
  DataCanvas,
  DEFAULT_CANVAS_REGISTRY_OPTIONS,
  DuckdbProvider,
} from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import MarkdownIt from 'markdown-it';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { oecdDataframeDescribe } from '@/mcp-server/tools/definitions/dataframe-describe.tool.js';
import { oecdDataframeQuery } from '@/mcp-server/tools/definitions/dataframe-query.tool.js';
import { oecdQueryDataset } from '@/mcp-server/tools/definitions/query-dataset.tool.js';
import { setCanvas, snapshotCanvasProvenance } from '@/services/canvas-accessor/canvas-accessor.js';
import { initDataService } from '@/services/oecd-data/oecd-data-service.js';
import { initStructureService } from '@/services/oecd-structure/oecd-structure-service.js';
import { declaredRecovery } from '../helpers/error-contract.js';

/**
 * Before the imports run: `tool()` emits the input schema once at definition
 * time, and the `limit` schema of oecd_dataframe_query reads the server config,
 * so importing it parses that config. The base URL has to be in the
 * environment by then.
 */
vi.hoisted(() => {
  process.env.OECD_BASE_URL = 'https://fake.oecd.test';
});

const input = { flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I', key: 'A.USA..' };
const ctx = createMockContext({ tenantId: 'default', errors: oecdQueryDataset.errors });
const http = createFetchMock();
const markdown = new MarkdownIt({ html: true });
let canvas: DataCanvas;
let provider: DuckdbProvider;
let scratch: string;
let now: number;

const DSD_PAYLOAD = {
  data: {
    dataStructures: [
      {
        id: 'DSD_NAAG',
        dataStructureComponents: {
          dimensionList: {
            dimensions: ['FREQ', 'REF_AREA', 'MEASURE', 'UNIT_MEASURE'].map((id, position) => ({
              id,
              position,
            })),
            timeDimensions: [{ id: 'TIME_PERIOD' }],
          },
        },
      },
    ],
  },
};

function dsdResponse(): Response {
  return new Response(JSON.stringify(DSD_PAYLOAD), {
    headers: { 'cache-control': 'public,max-age=86400', 'content-type': 'application/json' },
  });
}

/** Three observations; a large label forces overflow and a partial layout omits pinned dimensions. */
function respond(large = false, layout: 'full' | 'partial' = 'full'): void {
  const full = layout === 'full';
  const prefix = full ? '0:0:0:0:' : '0:';
  const payload = {
    data: {
      dataSets: [
        { observations: { [`${prefix}0`]: [7], [`${prefix}1`]: [8], [`${prefix}2`]: [9] } },
      ],
      structures: [
        {
          dimensions: {
            observation: [
              ...(full ? [{ id: 'FREQ', values: [{ id: 'A', name: 'Annual' }] }] : []),
              {
                id: 'REF_AREA',
                values: [{ id: 'USA', name: large ? 'x'.repeat(110_000) : 'United States' }],
              },
              ...(full
                ? [
                    { id: 'MEASURE', values: [{ id: 'GDP' }] },
                    { id: 'UNIT_MEASURE', values: [{ id: 'USD' }] },
                  ]
                : []),
              { id: 'TIME_PERIOD', values: [{ id: '2020' }, { id: '2021' }, { id: '2022' }] },
            ],
          },
        },
      ],
    },
  };
  http.reset();
  http.route(
    { match: /^https:\/\/fake.oecd.test\/dataflow\//, respond: dsdResponse },
    { match: /^https:\/\/fake.oecd.test\/data\//, respond: () => Response.json(payload) },
    // Matches everything else, so `http.calls` counts every request issued, not only data ones.
    { match: () => true, respond: () => Promise.reject(new Error('unmocked fetch')) },
  );
}

function textOf(output: Awaited<ReturnType<typeof runToolContract>>): string {
  const source = output.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
  return markdown
    .parse(source, {})
    .flatMap((token) => token.children ?? [token])
    .map((token) => {
      if (token.type === 'hardbreak' || token.type === 'softbreak') return '\n';
      return token.type === 'text' || token.type === 'code_inline' ? token.content : '';
    })
    .join('');
}

beforeEach(async () => {
  process.env.OECD_BASE_URL = 'https://fake.oecd.test';
  initDataService();
  initStructureService();
  scratch = await mkdtemp(join(tmpdir(), 'oecd-canvas-test-'));
  provider = new DuckdbProvider({
    memoryLimitMb: 128,
    exportRootPath: scratch,
    tempRootPath: scratch,
    defaultRowLimit: 1000,
    schemaSniffRows: 100,
  });
  now = Date.now();
  const registry = new CanvasRegistry(
    provider,
    { ...DEFAULT_CANVAS_REGISTRY_OPTIONS, maxCanvasesPerTenant: 2, sweeperIntervalMs: 0 },
    () => now,
  );
  canvas = new DataCanvas(provider, registry);
  setCanvas(canvas);
  http.install();
  respond();
});

afterEach(async () => {
  vi.restoreAllMocks();
  http.restore();
  setCanvas(undefined);
  await canvas.shutdown(ctx);
  await rm(scratch, { recursive: true });
});

describe('query dataset real canvas lifecycle', () => {
  it('uses the DSD order when observation metadata omits the pinned first dimension', async () => {
    respond(false, 'partial');

    const result = await runToolContract(oecdQueryDataset, input);

    expect(result.structuredContent).toMatchObject({
      row_count: 3,
      constant_columns: { REF_AREA: { code: 'USA' } },
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(textOf(result)).not.toContain('No observations returned');
  });

  it('preserves caller tables when an explicit canvas holds an inline result', async () => {
    const existing = await canvas.acquire(undefined, ctx);
    await existing.registerTable('keep', [{ value: 17 }], {
      schema: [{ name: 'value', type: 'DOUBLE' }],
    });
    const output = await runToolContract(oecdQueryDataset, {
      ...input,
      canvas_id: existing.canvasId,
    });
    expect(output.isError).toBeUndefined();
    expect(output.structuredContent).toMatchObject({ row_count: 3 });
    expect(output.structuredContent).not.toHaveProperty('canvas_id');
    expect(output.structuredContent).not.toHaveProperty('notice');
    expect((await existing.query('SELECT value FROM keep')).rows).toEqual([{ value: 17 }]);
    expect(canvas.countForTenant(ctx)).toBe(1);
  });

  it('uses no slots for repeated inline calls, even with the pool full', async () => {
    for (let call = 0; call < 3; call++) {
      const output = await runToolContract(oecdQueryDataset, input);
      expect(output.isError).toBeUndefined();
      expect(output.structuredContent).toMatchObject({ row_count: 3 });
      expect(output.structuredContent).not.toHaveProperty('canvas_id');
      expect(output.structuredContent).not.toHaveProperty('notice');
      expect(canvas.countForTenant(ctx)).toBe(0);
    }
    await canvas.acquire(undefined, ctx);
    await canvas.acquire(undefined, ctx);
    const output = await runToolContract(oecdQueryDataset, input);
    expect(output.isError).toBeUndefined();
    expect(canvas.countForTenant(ctx)).toBe(2);
  });

  it('rejects a malformed canvas_id at argument validation, before any OECD request', async () => {
    const malformed = await runToolContract(oecdQueryDataset, { ...input, canvas_id: 'x' });
    expect(malformed.isError).toBe(true);
    expect(malformed.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
    });
    expect(textOf(malformed)).toContain('canvas_id');
    expect(http.calls).toHaveLength(0);
  });

  it.each(['unknown', 'expired'] as const)(
    'fails an %s canvas_id as canvas_not_found before any OECD request, with its own recovery',
    async (kind) => {
      let canvasId = 'unknown001';
      if (kind === 'expired') {
        canvasId = (await canvas.acquire(undefined, ctx)).canvasId;
        now += DEFAULT_CANVAS_REGISTRY_OPTIONS.ttlMs + 1;
      }
      const output = await runToolContract(oecdQueryDataset, { ...input, canvas_id: canvasId });
      expect(http.calls).toHaveLength(0);
      expect(output.isError).toBe(true);
      const hint = declaredRecovery(oecdQueryDataset, 'canvas_not_found');
      expect(output.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message: expect.stringContaining(canvasId),
          data: { reason: 'canvas_not_found', recovery: { hint } },
        },
      });
      const text = textOf(output);
      expect(text).toContain(canvasId);
      expect(text).toContain(hint);
    },
  );

  it('ignores an explicit canvas_id when DataCanvas is disabled and returns the result inline', async () => {
    setCanvas(undefined);
    const output = await runToolContract(oecdQueryDataset, { ...input, canvas_id: 'unknown001' });
    expect(output.isError).toBeUndefined();
    expect(output.structuredContent).toMatchObject({ row_count: 3 });
    expect(output.structuredContent).not.toHaveProperty('canvas_id');
    expect(
      http.calls.filter((c) => new URL(c.request.url).pathname.startsWith('/data/')),
    ).toHaveLength(1);
  });

  it('stages a spill on an explicit canvas beside its tables, even with the pool full', async () => {
    const existing = await canvas.acquire(undefined, ctx);
    await existing.registerTable('keep', [{ value: 17 }], {
      schema: [{ name: 'value', type: 'DOUBLE' }],
    });
    await canvas.acquire(undefined, ctx);
    respond(true);
    const output = await runToolContract(oecdQueryDataset, {
      ...input,
      canvas_id: existing.canvasId,
    });
    expect(output.isError).toBeUndefined();
    const result = output.structuredContent as { table_name: string };
    expect(result).toMatchObject({ canvas_id: existing.canvasId, row_count: 3, truncated: true });
    expect(canvas.countForTenant(ctx)).toBe(2);
    expect((await existing.describe()).map((table) => table.name).sort()).toEqual(
      ['keep', result.table_name].sort(),
    );
    expect(
      http.calls.filter((c) => new URL(c.request.url).pathname.startsWith('/data/')),
    ).toHaveLength(1);
  });

  /**
   * A one-row result hoists every component, so the label is charged inside
   * `constant_columns` — `{"REF_AREA":{"code":"USA","label":"…"},"TIME_PERIOD":{"code":"2020","label":"2020"}}`
   * beside the row `{"value":7,"value_scale":1}` — and the two together come
   * to exactly 100,000 characters at a 99,890-character label.
   */
  it.each([
    [99_890, false],
    [99_891, true],
  ] as const)(
    'applies the exact preview boundary to a label of %i characters',
    async (labelChars, spills) => {
      http.reset();
      http.route(
        { match: /^https:\/\/fake.oecd.test\/dataflow\//, respond: dsdResponse },
        {
          match: /^https:\/\/fake.oecd.test\/data\//,
          respond: () =>
            Response.json({
              data: {
                dataSets: [{ observations: { '0:0': [7] } }],
                structures: [
                  {
                    dimensions: {
                      observation: [
                        { id: 'REF_AREA', values: [{ id: 'USA', name: 'x'.repeat(labelChars) }] },
                        { id: 'TIME_PERIOD', values: [{ id: '2020' }] },
                      ],
                    },
                  },
                ],
              },
            }),
        },
      );
      const output = await runToolContract(oecdQueryDataset, input);
      expect(output.isError).toBeUndefined();
      expect(output.structuredContent).toMatchObject({
        row_count: 1,
        rows: spills ? [] : [expect.objectContaining({ value: 7 })],
      });
      if (spills) expect(output.structuredContent).toHaveProperty('truncated', true);
      else expect(output.structuredContent).not.toHaveProperty('truncated');
      expect(canvas.countForTenant(ctx)).toBe(spills ? 1 : 0);
    },
  );

  it('retains a successful spill and gives one describe-before-query notice on both surfaces', async () => {
    respond(true);
    const output = await runToolContract(oecdQueryDataset, input);
    expect(output.isError).toBeUndefined();
    const result = output.structuredContent as {
      canvas_id: string;
      table_name: string;
      notice: string;
      rows: unknown[];
    };
    expect(result.rows).toEqual([]);
    expect(canvas.countForTenant(ctx)).toBe(1);
    const steps =
      'Call oecd_dataframe_describe with this canvas_id to inspect columns, then oecd_dataframe_query with this canvas_id and SQL to query the full table.';
    expect(result.notice).toBe(
      `The full result is in table \`${result.table_name}\` on canvas \`${result.canvas_id}\`. ${steps}`,
    );
    // content[] reads back through a CommonMark parse with both identifiers verbatim.
    const text = textOf(output);
    const rendered = `The full result is in table ${result.table_name} on canvas ${result.canvas_id}. ${steps}`;
    expect(text.split(rendered), text).toHaveLength(2);
    expect(text.match(/oecd_dataframe_describe/g)).toHaveLength(1);
    expect(text.match(/oecd_dataframe_query/g)).toHaveLength(1);
    expect(text).toContain('Truncated — showing the first 0 of 3 rows');
    const described = await runToolContract(oecdDataframeDescribe, { canvas_id: result.canvas_id });
    expect(described.structuredContent).toMatchObject({
      table_count: 1,
      tables: [{ name: result.table_name, row_count: 3 }],
    });
    expect(textOf(described)).toContain('TIME_PERIOD');
    const queried = await runToolContract(oecdDataframeQuery, {
      canvas_id: result.canvas_id,
      sql: `SELECT value FROM "${result.table_name}" ORDER BY value`,
    });
    expect(queried.structuredContent).toMatchObject({
      rows: [{ value: 7 }, { value: 8 }, { value: 9 }],
      row_count: 3,
    });
    expect(textOf(queried)).toContain('3 rows');
    const page = await runToolContract(oecdDataframeQuery, {
      canvas_id: result.canvas_id,
      sql: `SELECT value FROM "${result.table_name}" ORDER BY value LIMIT 2 OFFSET 1`,
    });
    expect(page.structuredContent).toMatchObject({
      rows: [{ value: 8 }, { value: 9 }],
      row_count: 2,
    });
    const pastEnd = await runToolContract(oecdDataframeQuery, {
      canvas_id: result.canvas_id,
      sql: `SELECT value FROM "${result.table_name}" LIMIT 2 OFFSET 3`,
    });
    expect(pastEnd.structuredContent).toMatchObject({ rows: [], row_count: 0 });
  });

  it.each([false, true])('cleans failed staging with caller ownership %s', async (owned) => {
    const existing = owned ? await canvas.acquire(undefined, ctx) : undefined;
    if (existing)
      await existing.registerTable('keep', [{ value: 17 }], {
        schema: [{ name: 'value', type: 'DOUBLE' }],
      });
    const original = provider.registerTable.bind(provider);
    const failure = new Error('Deliberate failure mid-registration');
    // The source fails after the first row reaches the table, inside the registration.
    vi.spyOn(provider, 'registerTable').mockImplementation(
      async (canvasId, name, rows, context, options) => {
        async function* failMidway() {
          for await (const row of rows) {
            yield row;
            throw failure;
          }
        }
        return await original(canvasId, name, failMidway(), context, options);
      },
    );
    respond(true);
    await expect(
      oecdQueryDataset.handler(
        oecdQueryDataset.input.parse({ ...input, canvas_id: existing?.canvasId }),
        ctx,
      ),
    ).rejects.toBe(failure);
    expect(canvas.countForTenant(ctx)).toBe(owned ? 1 : 0);
    if (existing) {
      expect((await existing.query('SELECT value FROM keep')).rows).toEqual([{ value: 17 }]);
      expect((await existing.describe()).map((table) => table.name)).toEqual(['keep']);
    }
  });

  it('preserves the staging error if releasing the newly minted canvas fails', async () => {
    const failure = new Error('Deliberate staging failure');
    vi.spyOn(provider, 'registerTable').mockRejectedValue(failure);
    vi.spyOn(canvas, 'drop').mockRejectedValue(new Error('Deliberate cleanup failure'));
    respond(true);
    await expect(oecdQueryDataset.handler(oecdQueryDataset.input.parse(input), ctx)).rejects.toBe(
      failure,
    );
  });

  it('spills a >25-row overflow to a 25-row preview head on both surfaces while staging every row in DuckDB', async () => {
    const totalRows = 60;
    const observations: Record<string, Array<number>> = {};
    const areas = Array.from({ length: totalRows }, (_, i) => ({
      id: `C${String(i).padStart(3, '0')}`,
      name: `Country ${String(i).padStart(3, '0')} ${'a'.repeat(2_000)}`,
    }));
    for (let i = 0; i < totalRows; i++) {
      observations[`${i}:0`] = [i + 1];
    }
    const payload = {
      data: {
        dataSets: [{ observations }],
        structures: [
          {
            dimensions: {
              observation: [
                { id: 'REF_AREA', values: areas },
                { id: 'TIME_PERIOD', values: [{ id: '2024' }] },
              ],
            },
          },
        ],
      },
    };
    http.reset();
    http.route(
      { match: /^https:\/\/fake.oecd.test\/data\//, respond: () => Response.json(payload) },
      { match: () => true, respond: () => Promise.reject(new Error('unmocked fetch')) },
    );

    const output = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'all',
    });
    expect(output.isError).toBeUndefined();
    const result = output.structuredContent as {
      canvas_id: string;
      row_count: number;
      rows: Record<string, unknown>[];
      table_name: string;
      truncated: boolean;
    };
    expect(result.truncated).toBe(true);
    expect(result.row_count).toBe(totalRows);
    expect(result.rows).toHaveLength(25);
    expect(result.rows[0]?.value).toBe(1);
    expect(result.rows[24]?.value).toBe(25);

    const text = textOf(output);
    expect(text).toContain(`Truncated — showing the first 25 of ${totalRows} rows`);
    const rawText = output.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    const dataTableLines = rawText
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('| ') &&
          !line.startsWith('| ---') &&
          !line.startsWith('| component |') &&
          !line.startsWith('| TIME_PERIOD |'),
      );
    // Header + 25 preview rows
    expect(dataTableLines).toHaveLength(26);

    const counted = await runToolContract(oecdDataframeQuery, {
      canvas_id: result.canvas_id,
      sql: `SELECT CAST(COUNT(*) AS INTEGER) AS n, MAX(value) AS max_val FROM "${result.table_name}"`,
    });
    expect(counted.structuredContent).toMatchObject({
      rows: [{ n: totalRows, max_val: totalRows }],
      row_count: 1,
    });
  });

  it('#77: stages text observations as VARCHAR value_text alongside DOUBLE value in DuckDB', async () => {
    const payload = {
      data: {
        dataSets: [
          {
            observations: {
              '0:0': ['Yes'],
              '0:1': ['No'],
              '0:2': ['3'],
              '0:3': [null],
            },
          },
        ],
        structures: [
          {
            dimensions: {
              observation: [
                { id: 'REF_AREA', values: [{ id: 'AUS', name: 'Australia' }] },
                {
                  id: 'MEASURE',
                  values: [
                    { id: 'M1', name: 'Q1' },
                    { id: 'M2', name: 'Q2' },
                    { id: 'M3', name: 'Q3' },
                    { id: 'M4', name: 'Q4' },
                  ],
                },
              ],
            },
          },
        ],
      },
    };
    http.reset();
    http.route(
      { match: /^https:\/\/fake.oecd.test\/data\//, respond: () => Response.json(payload) },
      { match: () => true, respond: () => Promise.reject(new Error('unmocked fetch')) },
    );

    const output = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'all',
      stage: true,
    });
    expect(output.isError).toBeUndefined();
    const result = output.structuredContent as { canvas_id: string; table_name: string };

    const described = await runToolContract(oecdDataframeDescribe, { canvas_id: result.canvas_id });
    const cols = (
      described.structuredContent as {
        tables: Array<{ columns: Array<{ name: string; type: string }> }>;
      }
    ).tables[0]?.columns;
    expect(cols).toEqual(
      expect.arrayContaining([
        { name: 'value', type: 'DOUBLE' },
        { name: 'value_text', type: 'VARCHAR' },
      ]),
    );

    const queried = await runToolContract(oecdDataframeQuery, {
      canvas_id: result.canvas_id,
      sql: `SELECT CAST(COUNT(*) AS INTEGER) AS n, CAST(COUNT(value) AS INTEGER) AS with_value, CAST(COUNT(value_text) AS INTEGER) AS with_text FROM "${result.table_name}"`,
    });
    expect(queried.structuredContent).toMatchObject({
      rows: [{ n: 4, with_value: 0, with_text: 3 }],
      row_count: 1,
    });
  });

  it.each([
    ['attribute', 'varying'],
    ['attribute', 'constant'],
    ['dimension', 'varying'],
    ['dimension', 'constant'],
  ] as const)(
    '#78: stages a dataflow with a %s SOURCE (%s) in DuckDB without column collision',
    async (kind, mode) => {
      const varying = mode === 'varying';
      const payload =
        kind === 'attribute'
          ? {
              data: {
                dataSets: [{ observations: { '0:0': [260, 0], '1:0': [0.2, varying ? 1 : 0] } }],
                structures: [
                  {
                    dimensions: {
                      observation: [
                        {
                          id: 'REF_AREA',
                          values: [
                            { id: 'AUS', name: 'Australia' },
                            { id: 'FRA', name: 'France' },
                          ],
                        },
                        { id: 'TIME_PERIOD', values: [{ id: '2022' }] },
                      ],
                    },
                    attributes: {
                      observation: [
                        {
                          id: 'SOURCE',
                          values: [
                            { id: 'UNSD', name: 'UNSD' },
                            { id: 'OECD', name: 'OECD' },
                          ],
                        },
                      ],
                    },
                  },
                ],
              },
            }
          : {
              data: {
                dataSets: [
                  { observations: { '0:0:0': [12], [varying ? '1:1:0' : '1:0:0']: [34] } },
                ],
                structures: [
                  {
                    dimensions: {
                      observation: [
                        {
                          id: 'REF_AREA',
                          values: [
                            { id: 'AUS', name: 'Australia' },
                            { id: 'FRA', name: 'France' },
                          ],
                        },
                        {
                          id: 'SOURCE',
                          values: [
                            { id: 'UNSD', name: 'UNSD' },
                            { id: 'OECD', name: 'OECD' },
                          ],
                        },
                        { id: 'TIME_PERIOD', values: [{ id: '2022' }] },
                      ],
                    },
                  },
                ],
              },
            };

      http.reset();
      http.route(
        { match: /^https:\/\/fake.oecd.test\/data\//, respond: () => Response.json(payload) },
        { match: () => true, respond: () => Promise.reject(new Error('unmocked fetch')) },
      );

      const output = await runToolContract(oecdQueryDataset, {
        flow_ref: input.flow_ref,
        key: 'all',
        stage: true,
      });
      expect(output.isError).toBeUndefined();
      const result = output.structuredContent as {
        canvas_id: string;
        constant_columns: Record<string, unknown>;
        source: string;
        table_name: string;
      };
      expect(result.source).toBe('OECD');
      if (varying) expect(result.constant_columns).not.toHaveProperty('SOURCE');
      else
        expect(result.constant_columns).toHaveProperty('SOURCE', { code: 'UNSD', label: 'UNSD' });

      const described = await runToolContract(oecdDataframeDescribe, {
        canvas_id: result.canvas_id,
      });
      const colNames = (
        described.structuredContent as { tables: Array<{ columns: Array<{ name: string }> }> }
      ).tables[0]?.columns.map((c) => c.name);
      expect(colNames).toContain('SOURCE');
      expect(colNames).toContain('SOURCE_code');
      expect(colNames).not.toContain('source');

      const queried = await runToolContract(oecdDataframeQuery, {
        canvas_id: result.canvas_id,
        sql: `SELECT "REF_AREA_code", "SOURCE", "SOURCE_code" FROM "${result.table_name}" ORDER BY "REF_AREA_code"`,
      });
      expect(queried.structuredContent).toMatchObject({
        row_count: 2,
        rows: [
          { REF_AREA_code: 'AUS', SOURCE: 'UNSD', SOURCE_code: 'UNSD' },
          {
            REF_AREA_code: 'FRA',
            SOURCE: varying ? 'OECD' : 'UNSD',
            SOURCE_code: varying ? 'OECD' : 'UNSD',
          },
        ],
      });
    },
  );

  it('#86: stage: true on <=25 inline rows stages all rows, omits truncated, and renders handle once on both surfaces', async () => {
    const output = await runToolContract(oecdQueryDataset, { ...input, stage: true });
    expect(output.isError).toBeUndefined();
    const result = output.structuredContent as {
      canvas_id: string;
      notice: string;
      row_count: number;
      rows: unknown[];
      table_name: string;
      truncated?: boolean;
    };

    expect(result.row_count).toBe(3);
    expect(result.rows).toHaveLength(3);
    expect(result.truncated).toBeUndefined();
    expect(result).not.toHaveProperty('truncated');
    expect(result.canvas_id).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(result.table_name).toMatch(/^spilled_[0-9a-f]{8}$/);
    expect(canvas.countForTenant(ctx)).toBe(1);

    const text = textOf(output);
    expect(text).toContain('Not truncated — all 3 rows');
    expect(text).toContain(result.canvas_id);
    expect(text).toContain(result.table_name);
    expect(text.match(/oecd_dataframe_describe/g)).toHaveLength(1);
    expect(text.match(/oecd_dataframe_query/g)).toHaveLength(1);

    const queried = await runToolContract(oecdDataframeQuery, {
      canvas_id: result.canvas_id,
      sql: `SELECT CAST(COUNT(*) AS INTEGER) AS n FROM "${result.table_name}"`,
    });
    expect(queried.structuredContent).toMatchObject({ rows: [{ n: 3 }], row_count: 1 });
  });

  it('#86: stage: true on >25 inline rows (under 100k chars) stages all rows and returns 25 preview rows with truncated: true', async () => {
    const totalRows = 30;
    const observations: Record<string, Array<number>> = {};
    const periods = Array.from({ length: totalRows }, (_, i) => ({ id: String(1995 + i) }));
    for (let i = 0; i < totalRows; i++) observations[`0:${i}`] = [i + 1];
    const payload = {
      data: {
        dataSets: [{ observations }],
        structures: [
          {
            dimensions: {
              observation: [
                { id: 'REF_AREA', values: [{ id: 'USA', name: 'United States' }] },
                { id: 'TIME_PERIOD', values: periods },
              ],
            },
          },
        ],
      },
    };
    http.reset();
    http.route(
      { match: /^https:\/\/fake.oecd.test\/data\//, respond: () => Response.json(payload) },
      { match: () => true, respond: () => Promise.reject(new Error('unmocked fetch')) },
    );

    // Without stage: true, 30 rows stay inline and mint no canvas.
    const inlineOut = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'all',
    });
    expect(inlineOut.structuredContent).toMatchObject({ row_count: totalRows });
    expect((inlineOut.structuredContent as { rows: unknown[] }).rows).toHaveLength(totalRows);
    expect(inlineOut.structuredContent).not.toHaveProperty('canvas_id');
    expect(inlineOut.structuredContent).not.toHaveProperty('truncated');
    expect(canvas.countForTenant(ctx)).toBe(0);

    // With stage: true, all 30 rows stage and 25 preview rows return with truncated: true.
    const stagedOut = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'all',
      stage: true,
    });
    const result = stagedOut.structuredContent as {
      canvas_id: string;
      row_count: number;
      rows: unknown[];
      table_name: string;
      truncated: boolean;
    };
    expect(result.row_count).toBe(totalRows);
    expect(result.rows).toHaveLength(25);
    expect(result.truncated).toBe(true);
    expect(textOf(stagedOut)).toContain(`Truncated — showing the first 25 of ${totalRows} rows`);

    const counted = await runToolContract(oecdDataframeQuery, {
      canvas_id: result.canvas_id,
      sql: `SELECT CAST(COUNT(*) AS INTEGER) AS n FROM "${result.table_name}"`,
    });
    expect(counted.structuredContent).toMatchObject({ rows: [{ n: totalRows }], row_count: 1 });
  });

  it('#86: stage: true with an existing canvas_id (trimmed per #83) stages alongside prior tables even with pool full', async () => {
    const existing = await canvas.acquire(undefined, ctx);
    await existing.registerTable('keep', [{ yr: '2020', weight: 10 }], {
      schema: [
        { name: 'yr', type: 'VARCHAR' },
        { name: 'weight', type: 'DOUBLE' },
      ],
    });
    await canvas.acquire(undefined, ctx);

    const output = await runToolContract(oecdQueryDataset, {
      ...input,
      canvas_id: ` ${existing.canvasId} `,
      stage: true,
    });
    expect(output.isError).toBeUndefined();
    const result = output.structuredContent as { canvas_id: string; table_name: string };
    expect(result.canvas_id).toBe(existing.canvasId);
    expect(result).not.toHaveProperty('truncated');
    expect(canvas.countForTenant(ctx)).toBe(2);

    const joined = await runToolContract(oecdDataframeQuery, {
      canvas_id: existing.canvasId,
      sql: `SELECT k.weight, t.value FROM keep k JOIN "${result.table_name}" t ON t."TIME_PERIOD" = k.yr`,
    });
    expect(joined.structuredContent).toMatchObject({
      rows: [{ weight: 10, value: 7 }],
      row_count: 1,
    });
  });

  it('#86: stage: true with expired canvas_id fails canvas_not_found with zero OECD requests', async () => {
    const expiredId = (await canvas.acquire(undefined, ctx)).canvasId;
    now += DEFAULT_CANVAS_REGISTRY_OPTIONS.ttlMs + 1;

    const output = await runToolContract(oecdQueryDataset, {
      ...input,
      canvas_id: expiredId,
      stage: true,
    });
    expect(http.calls).toHaveLength(0);
    expect(output.isError).toBe(true);
    expect(output.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'canvas_not_found' } },
    });
  });

  it('#86: stage: true on no_results throws no_results without minting a canvas', async () => {
    http.reset();
    http.route(
      { match: /^https:\/\/fake.oecd.test\/dataflow\//, respond: dsdResponse },
      {
        match: /^https:\/\/fake.oecd.test\/data\//,
        respond: () => new Response('NoResultsFound', { status: 404 }),
      },
      {
        match: /^https:\/\/fake.oecd.test\/availableconstraint\//,
        respond: () => new Response('NoResultsFound', { status: 404 }),
      },
    );

    const output = await runToolContract(oecdQueryDataset, { ...input, stage: true });
    expect(output.isError).toBe(true);
    expect(output.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_results' } },
    });
    expect(canvas.countForTenant(ctx)).toBe(0);
  });

  it('#78: spilling a >100k SOURCE attribute payload without stage succeeds in DuckDB', async () => {
    const payload = {
      data: {
        dataSets: [{ observations: { '0:0': [260, 0], '1:0': [0.2, 1] } }],
        structures: [
          {
            dimensions: {
              observation: [
                {
                  id: 'REF_AREA',
                  values: [
                    { id: 'AUS', name: `Australia ${'x'.repeat(60_000)}` },
                    { id: 'FRA', name: `France ${'y'.repeat(60_000)}` },
                  ],
                },
                { id: 'TIME_PERIOD', values: [{ id: '2022' }] },
              ],
            },
            attributes: {
              observation: [
                {
                  id: 'SOURCE',
                  values: [
                    { id: 'UNSD', name: 'UNSD' },
                    { id: 'OECD', name: 'OECD' },
                  ],
                },
              ],
            },
          },
        ],
      },
    };
    http.reset();
    http.route(
      { match: /^https:\/\/fake.oecd.test\/data\//, respond: () => Response.json(payload) },
      { match: () => true, respond: () => Promise.reject(new Error('unmocked fetch')) },
    );

    const output = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'all',
    });
    expect(output.isError).toBeUndefined();
    const result = output.structuredContent as { canvas_id: string; table_name: string };
    const queried = await runToolContract(oecdDataframeQuery, {
      canvas_id: result.canvas_id,
      sql: `SELECT "SOURCE" FROM "${result.table_name}" ORDER BY "REF_AREA_code"`,
    });
    expect(queried.structuredContent).toMatchObject({
      rows: [{ SOURCE: 'UNSD' }, { SOURCE: 'OECD' }],
      row_count: 2,
    });
  });

  it('#86: stage: true at exact 25-row boundary omits truncated; stage: true on a spill sets truncated: true', async () => {
    const observations: Record<string, Array<number>> = {};
    const periods = Array.from({ length: 25 }, (_, i) => ({ id: String(2000 + i) }));
    for (let i = 0; i < 25; i++) observations[`0:${i}`] = [i + 1];
    http.reset();
    http.route(
      {
        match: /^https:\/\/fake.oecd.test\/data\//,
        once: true,
        respond: () =>
          Response.json({
            data: {
              dataSets: [{ observations }],
              structures: [
                {
                  dimensions: {
                    observation: [
                      { id: 'REF_AREA', values: [{ id: 'USA', name: 'United States' }] },
                      { id: 'TIME_PERIOD', values: periods },
                    ],
                  },
                },
              ],
            },
          }),
      },
      { match: () => true, respond: () => Promise.reject(new Error('unmocked fetch')) },
    );

    const exact25 = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'all',
      stage: true,
    });
    expect(exact25.isError).toBeUndefined();
    expect(exact25.structuredContent).toMatchObject({ row_count: 25 });
    expect((exact25.structuredContent as { rows: unknown[] }).rows).toHaveLength(25);
    expect(exact25.structuredContent).not.toHaveProperty('truncated');

    // Spill with stage: true returns <=25 preview rows (0 when a single row exceeds 100k) and truncated: true.
    respond(true);
    const spilled = await runToolContract(oecdQueryDataset, { ...input, stage: true });
    expect(spilled.isError).toBeUndefined();
    expect(spilled.structuredContent).toMatchObject({
      row_count: 3,
      rows: [],
      truncated: true,
    });

    // Explicit stage: false on an inline result does not stage.
    respond(false);
    const unstaged = await runToolContract(oecdQueryDataset, { ...input, stage: false });
    expect(unstaged.isError).toBeUndefined();
    expect(unstaged.structuredContent).not.toHaveProperty('canvas_id');
    expect(unstaged.structuredContent).not.toHaveProperty('truncated');
  });

  it('#78: stages a lowercase source component in DuckDB without dropping OECD values', async () => {
    const payload = {
      data: {
        dataSets: [{ observations: { '0:0': [5, 0], '0:1': [6, 1] } }],
        structures: [
          {
            dimensions: {
              observation: [
                { id: 'REF_AREA', values: [{ id: 'USA', name: 'United States' }] },
                { id: 'TIME_PERIOD', values: [{ id: '2021' }, { id: '2022' }] },
              ],
            },
            attributes: {
              observation: [
                {
                  id: 'source',
                  values: [
                    { id: 'UNSD', name: 'UNSD' },
                    { id: 'IMF', name: 'IMF' },
                  ],
                },
              ],
            },
          },
        ],
      },
    };
    http.reset();
    http.route(
      { match: /^https:\/\/fake.oecd.test\/data\//, respond: () => Response.json(payload) },
      { match: () => true, respond: () => Promise.reject(new Error('unmocked fetch')) },
    );

    const output = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'all',
      stage: true,
    });
    expect(output.isError).toBeUndefined();
    const result = output.structuredContent as {
      canvas_id: string;
      rows: Record<string, unknown>[];
      table_name: string;
    };
    expect(result.rows.map((r) => r.source)).toEqual(['UNSD', 'IMF']);

    const queried = await runToolContract(oecdDataframeQuery, {
      canvas_id: result.canvas_id,
      sql: `SELECT "TIME_PERIOD", "source", "source_code" FROM "${result.table_name}" ORDER BY "TIME_PERIOD"`,
    });
    expect(queried.structuredContent).toMatchObject({
      rows: [
        { TIME_PERIOD: '2021', source: 'UNSD', source_code: 'UNSD' },
        { TIME_PERIOD: '2022', source: 'IMF', source_code: 'IMF' },
      ],
      row_count: 2,
    });
  });

  it('#77: renders HTML and Markdown punctuation in value_text literally through CommonMark', async () => {
    const html = '<ul><li><a href=https://example.org target=_blank>Act</a></li></ul>';
    const bullet = '*Acute inpatient care*';
    const payload = {
      data: {
        dataSets: [{ observations: { '0:0': [html], '0:1': [bullet] } }],
        structures: [
          {
            dimensions: {
              observation: [
                { id: 'REF_AREA', values: [{ id: 'AUS', name: 'Australia' }] },
                {
                  id: 'MEASURE',
                  values: [
                    { id: 'M1', name: 'HTML' },
                    { id: 'M2', name: 'Star' },
                  ],
                },
              ],
            },
          },
        ],
      },
    };
    http.reset();
    http.route(
      { match: /^https:\/\/fake.oecd.test\/data\//, respond: () => Response.json(payload) },
      { match: () => true, respond: () => Promise.reject(new Error('unmocked fetch')) },
    );

    const output = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'all',
    });
    expect(output.isError).toBeUndefined();
    const text = textOf(output);
    expect(text).toContain(html);
    expect(text).toContain(bullet);
  });

  it('treats blank optional canvas_id and version as unset on the read-only query tool', async () => {
    const output = await runToolContract(oecdQueryDataset, {
      ...input,
      canvas_id: '',
      version: '',
    });
    expect(output.isError).toBeUndefined();
    expect(output.structuredContent).toMatchObject({ row_count: 3 });
    expect(output.structuredContent).not.toHaveProperty('canvas_id');
    expect(canvas.countForTenant(ctx)).toBe(0);
  });

  it('#100: staging two queries on one canvas surfaces each table query provenance in oecd_dataframe_describe on both surfaces', async () => {
    const first = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'A.USA..',
      start_period: '2020',
      last_n_observations: 3,
      stage: true,
    });
    expect(first.isError).toBeUndefined();
    const firstOut = first.structuredContent as { canvas_id: string; table_name: string };

    const second = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'A.USA..',
      end_period: '2022',
      canvas_id: firstOut.canvas_id,
      stage: true,
    });
    expect(second.isError).toBeUndefined();
    const secondOut = second.structuredContent as { canvas_id: string; table_name: string };
    expect(secondOut.canvas_id).toBe(firstOut.canvas_id);

    // Also add an unstaged view so we verify views omit query provenance.
    const inst = await canvas.acquire(firstOut.canvas_id, ctx);
    await inst.registerView('custom_view', `SELECT * FROM "${firstOut.table_name}"`);

    const described = await runToolContract(oecdDataframeDescribe, {
      canvas_id: firstOut.canvas_id,
    });
    expect(described.isError).toBeUndefined();
    const tables = (
      described.structuredContent as {
        tables: Array<{
          name: string;
          kind: string;
          query?: {
            flow_ref: string;
            key: string;
            start_period?: string;
            end_period?: string;
            last_n_observations?: number;
          };
        }>;
      }
    ).tables;

    const t1 = tables.find((t) => t.name === firstOut.table_name);
    const t2 = tables.find((t) => t.name === secondOut.table_name);
    const v1 = tables.find((t) => t.name === 'custom_view');
    expect(t1?.query).toEqual({
      flow_ref: input.flow_ref,
      key: 'A.USA..',
      start_period: '2020',
      last_n_observations: 3,
    });
    expect(t2?.query).toEqual({
      flow_ref: input.flow_ref,
      key: 'A.USA..',
      end_period: '2022',
    });
    expect(v1).toBeDefined();
    expect(v1).not.toHaveProperty('query');

    const rawText = described.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(rawText).toContain(input.flow_ref);
    expect(rawText).toContain('key=`A.USA..`');
    expect(rawText).toContain('start_period=2020');
    expect(rawText).toContain('last_n_observations=3');
    expect(rawText).toContain('end_period=2022');
  });

  it('#100: failed registerTable writes no provenance; reclaimIdleMs eviction with LRU touch releases evicted provenance', async () => {
    // 1. Failed registerTable writes no provenance.
    const existing = await canvas.acquire(undefined, ctx);
    vi.spyOn(existing, 'registerTable').mockRejectedValueOnce(new Error('disk full'));
    vi.spyOn(canvas, 'acquire').mockResolvedValueOnce(existing);
    const failed = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'A.USA..',
      canvas_id: existing.canvasId,
      stage: true,
    });
    expect(failed.isError).toBe(true);
    expect(snapshotCanvasProvenance(existing, ctx).size).toBe(0);
    vi.restoreAllMocks();

    // 2. reclaimIdleMs eviction with LRU touch via oecd_dataframe_query.
    await canvas.shutdown(ctx);
    let reclaimNow = Date.now();
    const reclaimRegistry = new CanvasRegistry(
      provider,
      {
        ...DEFAULT_CANVAS_REGISTRY_OPTIONS,
        maxCanvasesPerTenant: 2,
        reclaimIdleMs: 1_000,
        sweeperIntervalMs: 0,
      },
      () => reclaimNow,
    );
    canvas = new DataCanvas(provider, reclaimRegistry);
    setCanvas(canvas);

    const a = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'A.USA..',
      start_period: '2020',
      stage: true,
    });
    const aOut = a.structuredContent as { canvas_id: string; table_name: string };
    reclaimNow += 200;

    const b = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'A.USA..',
      start_period: '2021',
      stage: true,
    });
    const bOut = b.structuredContent as { canvas_id: string; table_name: string };
    reclaimNow += 200;

    // Touch A via oecd_dataframe_query so B becomes LRU.
    const touched = await runToolContract(oecdDataframeQuery, {
      canvas_id: aOut.canvas_id,
      sql: `SELECT COUNT(*) AS n FROM "${aOut.table_name}"`,
    });
    expect(touched.isError).toBeUndefined();

    // Advance past reclaimIdleMs so minting C evicts LRU canvas B.
    reclaimNow += 2_000;
    const c = await runToolContract(oecdQueryDataset, {
      flow_ref: input.flow_ref,
      key: 'A.USA..',
      start_period: '2022',
      stage: true,
    });
    expect(c.isError).toBeUndefined();
    const cOut = c.structuredContent as { canvas_id: string; table_name: string };

    // Canvas B was evicted from both CanvasRegistry and provenance; A and C retain provenance!
    expect(
      snapshotCanvasProvenance({ canvasId: bOut.canvas_id, tenantId: 'default' }, ctx).size,
    ).toBe(0);
    expect(
      snapshotCanvasProvenance({ canvasId: aOut.canvas_id, tenantId: 'default' }, ctx).size,
    ).toBe(1);
    expect(
      snapshotCanvasProvenance({ canvasId: cOut.canvas_id, tenantId: 'default' }, ctx).size,
    ).toBe(1);

    const descA = await runToolContract(oecdDataframeDescribe, { canvas_id: aOut.canvas_id });
    expect(descA.isError).toBeUndefined();
    expect(
      (descA.structuredContent as { tables: Array<{ query?: { start_period?: string } }> })
        .tables[0]?.query?.start_period,
    ).toBe('2020');

    const descB = await runToolContract(oecdDataframeDescribe, { canvas_id: bOut.canvas_id });
    expect(descB.isError).toBe(true);
  });
});
