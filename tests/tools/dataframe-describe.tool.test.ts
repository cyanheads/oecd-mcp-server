/**
 * @fileoverview Tests for oecd_dataframe_describe tool.
 * @module tests/tools/dataframe-describe.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { oecdDataframeDescribe } from '@/mcp-server/tools/definitions/dataframe-describe.tool.js';
import {
  clearCanvasProvenance,
  recordStagedTableQuery,
  setCanvas,
  snapshotCanvasProvenance,
} from '@/services/canvas-accessor/canvas-accessor.js';
import { toolWireFailure } from '../helpers/error-contract.js';

function buildMockInstance(canvasId: string, tables: unknown[]) {
  return {
    canvasId,
    describe: vi.fn().mockResolvedValue(tables),
    query: vi.fn(),
    registerTable: vi.fn(),
    export: vi.fn(),
    registerView: vi.fn(),
    importFrom: vi.fn(),
    drop: vi.fn(),
  };
}

describe('oecdDataframeDescribe', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setCanvas(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('throws ctx.fail(canvas_disabled) when canvas is not configured', async () => {
    setCanvas(undefined);
    const ctx = createMockContext({ errors: oecdDataframeDescribe.errors });
    const input = oecdDataframeDescribe.input.parse({ canvas_id: 'canvas-001' });
    await expect(oecdDataframeDescribe.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'canvas_disabled' },
    });
  });

  it('returns table list for a valid canvas_id', async () => {
    const mockTableInfos = [
      {
        name: 'spilled_abc123',
        kind: 'table',
        rowCount: 380,
        columns: [
          { name: 'FREQ', type: 'VARCHAR', engineType: 'VARCHAR' },
          { name: 'REF_AREA', type: 'VARCHAR', engineType: 'VARCHAR' },
          { name: 'value', type: 'DOUBLE', engineType: 'DOUBLE' },
        ],
      },
    ];
    const mockInstance = buildMockInstance('canvas-001', mockTableInfos);
    const mockCanvas = {
      acquire: vi.fn().mockResolvedValue(mockInstance),
    };
    setCanvas(mockCanvas as never);

    const ctx = createMockContext({ errors: oecdDataframeDescribe.errors });
    const input = oecdDataframeDescribe.input.parse({ canvas_id: 'canvas-001' });
    const result = await oecdDataframeDescribe.handler(input, ctx);

    expect(result.canvas_id).toBe('canvas-001');
    expect(result.table_count).toBe(1);
    expect(result.tables[0]).toMatchObject({
      name: 'spilled_abc123',
      kind: 'table',
      row_count: 380,
    });
    expect(result.tables[0]?.columns).toHaveLength(3);
    expect(result.tables[0]?.columns[0]).toEqual({ name: 'FREQ', type: 'VARCHAR' });
  });

  it('hands the caller’s signal to describe, so a cancelled call stops reading the canvas', async () => {
    const mockInstance = buildMockInstance('canvas-001', []);
    setCanvas({ acquire: vi.fn().mockResolvedValue(mockInstance) } as never);

    const ctx = createMockContext({ errors: oecdDataframeDescribe.errors });
    const input = oecdDataframeDescribe.input.parse({ canvas_id: 'canvas-001' });
    await oecdDataframeDescribe.handler(input, ctx);

    expect(mockInstance.describe).toHaveBeenCalledWith({ signal: ctx.signal });
  });

  it('throws ctx.fail(canvas_not_found) when acquire throws', async () => {
    const mockCanvas = {
      acquire: vi.fn().mockRejectedValue(new Error('canvas expired or not found')),
    };
    setCanvas(mockCanvas as never);

    const ctx = createMockContext({ errors: oecdDataframeDescribe.errors });
    // Well-formed but unknown — the only way to reach the registry at all now
    // that an impossible id is rejected at argument validation.
    const input = oecdDataframeDescribe.input.parse({ canvas_id: 'expired001' });
    await expect(oecdDataframeDescribe.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'canvas_not_found' },
    });
  });

  it('formats output listing tables and columns', () => {
    const output = {
      canvas_id: 'canvas-001',
      tables: [
        {
          name: 'spilled_abc',
          kind: 'table',
          row_count: 380,
          columns: [
            { name: 'FREQ', type: 'VARCHAR' },
            { name: 'value', type: 'DOUBLE' },
          ],
        },
      ],
      table_count: 1,
    };
    const blocks = oecdDataframeDescribe.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('canvas-001');
    expect(text).toContain('spilled_abc');
    expect(text).toContain('FREQ');
    expect(text).toContain('value');
    expect(text).toContain('380');
  });

  it('formats output with no-tables message when empty', () => {
    const output = {
      canvas_id: 'canvas-empty',
      tables: [],
      table_count: 0,
    };
    const blocks = oecdDataframeDescribe.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('no tables staged');
  });

  it('trims surrounding whitespace on canvas_id and rejects whitespace-only (#83)', async () => {
    const mockInstance = buildMockInstance('canvas-001', []);
    const acquire = vi.fn().mockResolvedValue(mockInstance);
    setCanvas({ acquire } as never);

    const ctx = createMockContext({ errors: oecdDataframeDescribe.errors });
    const input = oecdDataframeDescribe.input.parse({ canvas_id: '  canvas-001  ' });
    expect(input.canvas_id).toBe('canvas-001');
    const result = await oecdDataframeDescribe.handler(input, ctx);
    expect(acquire).toHaveBeenCalledWith('canvas-001', ctx);
    expect(result.canvas_id).toBe('canvas-001');

    expect(oecdDataframeDescribe.input.safeParse({ canvas_id: '          ' }).success).toBe(false);
    expect(oecdDataframeDescribe.input.safeParse({ canvas_id: 'canv s-001' }).success).toBe(false);
  });

  it('#91: renders edge-underscore canvas_id as a code span in canvas_not_found errors', async () => {
    setCanvas({ acquire: vi.fn().mockRejectedValue(new Error('expired')) } as never);

    for (const id of ['kyGizjwz4_', 'a_-bcdefgh', 'a__bcdefgh']) {
      const { error, text } = await toolWireFailure(oecdDataframeDescribe, { canvas_id: id });
      expect(error.data).toMatchObject({ reason: 'canvas_not_found' });
      expect(text).toContain(`"\`${id}\`"`);
      expect(text).not.toContain('\\_');
    }
  });

  it('#100: passes format-parity and renders query provenance without escaping key underscores', () => {
    const report = validateDefinitions({ tools: [oecdDataframeDescribe] });
    const parityIssues = [...report.errors, ...report.warnings].filter((d) =>
      d.rule.startsWith('format-parity'),
    );
    expect(parityIssues).toEqual([]);

    const blocks = oecdDataframeDescribe.format!({
      canvas_id: 'kyGizjwz4_',
      tables: [
        {
          name: 'spilled_054fd579',
          kind: 'table',
          row_count: 2111,
          query: {
            flow_ref: 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M',
            version: '1.0',
            key: '.UNE_LF_M.PT_LF_SUB._Z.Y._T.Y_GE15..Q',
            start_period: '2015',
            end_period: '2024',
            last_n_observations: 12,
          },
          columns: [{ name: '_col', type: 'VARCHAR' }],
        },
      ],
      table_count: 1,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**DataCanvas `kyGizjwz4_`**');
    expect(text).toContain('OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M');
    expect(text).toContain('version=1.0');
    expect(text).toContain('key=`.UNE_LF_M.PT_LF_SUB._Z.Y._T.Y_GE15..Q`');
    expect(text).toContain('start_period=2015');
    expect(text).toContain('end_period=2024');
    expect(text).toContain('last_n_observations=12');
    expect(text).not.toContain('\\_');
  });

  it('#100: preserves a table committed mid-describe while pruning stale pre-describe keys', async () => {
    const ctx = createMockContext({ tenantId: 'default', errors: oecdDataframeDescribe.errors });
    const canvasId = 'canvas-100';
    recordStagedTableQuery(
      { canvasId, tenantId: 'default' },
      'spilled_live',
      { flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I', key: 'A.USA..' },
      ctx,
    );
    recordStagedTableQuery(
      { canvasId, tenantId: 'default' },
      'spilled_stale',
      { flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I', key: 'A.DEU..' },
      ctx,
    );

    const instance = {
      canvasId,
      tenantId: 'default',
      describe: vi.fn().mockImplementation(async () => {
        // Simulate a concurrent oecd_query_dataset finishing registerTable while describe() is in flight.
        recordStagedTableQuery(
          { canvasId, tenantId: 'default' },
          'spilled_concurrent',
          { flow_ref: 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M', key: 'USA.._T' },
          ctx,
        );
        return [
          {
            name: 'spilled_live',
            kind: 'table',
            rowCount: 10,
            columns: [{ name: 'value', type: 'DOUBLE' }],
          },
        ];
      }),
    };
    setCanvas({ acquire: vi.fn().mockResolvedValue(instance) } as never);
    // Re-seed after setCanvas cleared provenance.
    recordStagedTableQuery(
      { canvasId, tenantId: 'default' },
      'spilled_live',
      { flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I', key: 'A.USA..' },
      ctx,
    );
    recordStagedTableQuery(
      { canvasId, tenantId: 'default' },
      'spilled_stale',
      { flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I', key: 'A.DEU..' },
      ctx,
    );

    const result = await oecdDataframeDescribe.handler(
      oecdDataframeDescribe.input.parse({ canvas_id: canvasId }),
      ctx,
    );
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0]?.query).toEqual({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      key: 'A.USA..',
    });

    // Stale pre-describe key was pruned; concurrently committed table survived!
    const after = snapshotCanvasProvenance({ canvasId, tenantId: 'default' }, ctx);
    expect([...after.keys()].sort()).toEqual(['spilled_concurrent', 'spilled_live']);
  });

  it('#100: scopes provenance by (tenantId, canvasId), prunes TTL-expired entries on write, and resets on setCanvas()', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    const ctxA = createMockContext({ tenantId: 'tenant-a', errors: oecdDataframeDescribe.errors });
    const ctxB = createMockContext({ tenantId: 'tenant-b', errors: oecdDataframeDescribe.errors });
    const sharedId = 'shared100_';

    const mockInstanceA = {
      canvasId: sharedId,
      tenantId: 'tenant-a',
      expiresAt: new Date(1_700_000_060_000).toISOString(),
      describe: vi.fn().mockResolvedValue([
        {
          name: 'spilled_a',
          kind: 'table',
          rowCount: 5,
          columns: [{ name: 'v', type: 'DOUBLE' }],
        },
      ]),
    };
    const mockInstanceB = {
      canvasId: sharedId,
      tenantId: 'tenant-b',
      expiresAt: new Date(1_700_000_060_000).toISOString(),
      describe: vi.fn().mockResolvedValue([
        {
          name: 'spilled_a',
          kind: 'table',
          rowCount: 5,
          columns: [{ name: 'v', type: 'DOUBLE' }],
        },
      ]),
    };
    setCanvas({
      acquire: vi
        .fn()
        .mockImplementation(async (_id: string, ctx: { tenantId?: string }) =>
          ctx.tenantId === 'tenant-a' ? mockInstanceA : mockInstanceB,
        ),
    } as never);

    recordStagedTableQuery(
      mockInstanceA,
      'spilled_a',
      { flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I', key: 'A.USA..' },
      ctxA,
    );

    // Tenant B cannot see or clear Tenant A's provenance for the same canvas_id.
    const descB = await oecdDataframeDescribe.handler({ canvas_id: sharedId }, ctxB);
    expect(descB.tables[0]).not.toHaveProperty('query');
    clearCanvasProvenance('tenant-b', sharedId);
    const descA = await oecdDataframeDescribe.handler({ canvas_id: sharedId }, ctxA);
    expect(descA.tables[0]?.query).toEqual({
      flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
      key: 'A.USA..',
    });

    // Advance past Tenant A's expiresAt and write under Tenant B -> Tenant A's expired entry is pruned.
    vi.setSystemTime(1_700_000_120_000);
    recordStagedTableQuery(
      {
        canvasId: 'fresh00001',
        tenantId: 'tenant-b',
        expiresAt: new Date(1_700_000_240_000).toISOString(),
      },
      'spilled_b',
      { flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I', key: 'A.DEU..' },
      ctxB,
    );
    expect(snapshotCanvasProvenance(mockInstanceA, ctxA).size).toBe(0);
    expect(
      snapshotCanvasProvenance({ canvasId: 'fresh00001', tenantId: 'tenant-b' }, ctxB).size,
    ).toBe(1);

    // setCanvas() clears all stored provenance.
    setCanvas(undefined);
    expect(
      snapshotCanvasProvenance({ canvasId: 'fresh00001', tenantId: 'tenant-b' }, ctxB).size,
    ).toBe(0);

    // Verify runToolContract also wires cleanly without errors.
    setCanvas({ acquire: vi.fn().mockResolvedValue(mockInstanceB) } as never);
    const contractRes = await runToolContract(oecdDataframeDescribe, { canvas_id: sharedId });
    expect(contractRes.isError).toBeUndefined();
  });
});
