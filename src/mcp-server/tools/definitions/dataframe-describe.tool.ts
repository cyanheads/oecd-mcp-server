/**
 * @fileoverview oecd_dataframe_describe — list DataCanvas tables and columns from a prior oecd_query_dataset spill.
 * @module mcp-server/tools/definitions/dataframe-describe.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import type { CanvasInstance } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getCanvas, trimmedCanvasIdSchema } from '@/services/canvas-accessor/canvas-accessor.js';

export const oecdDataframeDescribe = tool('oecd_dataframe_describe', {
  description:
    'List tables and columns staged on a DataCanvas by oecd_query_dataset (when a result spills or stage: true is set). ' +
    'Call this before oecd_dataframe_query to discover exact table and column names for SQL. ' +
    'Unavailable when the server runs with DataCanvas disabled.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  input: z.object({
    canvas_id: trimmedCanvasIdSchema.describe(
      'Canvas ID returned by oecd_query_dataset — exactly 10 characters of letters, digits, ' +
        'hyphens, and underscores. Identifies the DataCanvas session holding the staged ' +
        'observation tables.',
    ),
  }),
  output: z.object({
    canvas_id: z.string().describe('The canvas ID whose tables are listed.'),
    tables: z
      .array(
        z
          .object({
            name: z.string().describe('Table name — use in SQL FROM clauses.'),
            kind: z.string().describe('Object kind: "table" or "view".'),
            row_count: z.number().describe('Number of rows in the table.'),
            columns: z
              .array(
                z
                  .object({
                    name: z.string().describe('Column name.'),
                    type: z.string().describe('DuckDB column type — e.g. VARCHAR, DOUBLE, BIGINT.'),
                  })
                  .describe('A column in the table with its DuckDB type.'),
              )
              .describe('Columns in the table.'),
          })
          .describe('A canvas table or view with row count and column schema.'),
      )
      .describe('Tables and views staged on this canvas.'),
    table_count: z.number().describe('Total number of tables and views.'),
  }),
  errors: [
    {
      reason: 'canvas_disabled',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'DataCanvas is not configured — CANVAS_PROVIDER_TYPE=none.',
      recovery: 'Set CANVAS_PROVIDER_TYPE=duckdb to enable DataCanvas, then retry.',
    },
    {
      reason: 'canvas_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The canvas_id has expired or was never created.',
      recovery:
        'The canvas and its tables are gone. Re-run the oecd_query_dataset calls that staged them — a result that spills, or one called with stage: true, comes back with a fresh canvas_id — then pass that canvas_id here.',
    },
  ],

  async handler(input, ctx) {
    const canvas = getCanvas();
    if (!canvas) {
      throw ctx.fail(
        'canvas_disabled',
        'DataCanvas is not enabled. Set CANVAS_PROVIDER_TYPE=duckdb to use oecd_dataframe_describe.',
      );
    }

    ctx.log.info('Describing DataCanvas', { canvasId: input.canvas_id });

    let instance: CanvasInstance;
    try {
      instance = await canvas.acquire(input.canvas_id, ctx);
    } catch (err) {
      throw ctx.fail(
        'canvas_not_found',
        `Canvas "${input.canvas_id}" not found or expired`,
        undefined,
        { cause: err as Error },
      );
    }

    const tableInfos = await instance.describe({ signal: ctx.signal });

    return {
      canvas_id: instance.canvasId,
      tables: tableInfos.map((t) => ({
        name: t.name,
        kind: t.kind,
        row_count: t.rowCount,
        columns: t.columns.map((c) => ({ name: c.name, type: c.type })),
      })),
      table_count: tableInfos.length,
    };
  },

  format: (result) => {
    const sections = result.tables.map((t) => {
      const colList = t.columns
        .map((c) => `  - ${escapeMarkdownInline(c.name)}: ${escapeMarkdownInline(c.type)}`)
        .join('\n');
      return `**${escapeMarkdownInline(t.name)}** (${escapeMarkdownInline(t.kind)}, ${t.row_count} rows)\n${colList}`;
    });

    const lines = [
      `**DataCanvas ${escapeMarkdownInline(result.canvas_id)}** — ${result.table_count} table(s)`,
      '',
      ...(sections.length > 0 ? sections : ['_(no tables staged)_']),
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
