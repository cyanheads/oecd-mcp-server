/**
 * @fileoverview CommonMark round trips for upstream strings in tool output.
 * @module tests/tools/markdown-formatting.test
 */

import MarkdownIt from 'markdown-it';
import { describe, expect, it } from 'vitest';
import { oecdDataframeDescribe } from '@/mcp-server/tools/definitions/dataframe-describe.tool.js';
import { oecdDataframeDrop } from '@/mcp-server/tools/definitions/dataframe-drop.tool.js';
import { oecdDataframeQuery } from '@/mcp-server/tools/definitions/dataframe-query.tool.js';
import { oecdGetDatasetInfo } from '@/mcp-server/tools/definitions/get-dataset-info.tool.js';
import { oecdGetDimensionValues } from '@/mcp-server/tools/definitions/get-dimension-values.tool.js';
import { oecdGetMethodology } from '@/mcp-server/tools/definitions/get-methodology.tool.js';
import { oecdListAgencies } from '@/mcp-server/tools/definitions/list-agencies.tool.js';
import { oecdQueryDataset } from '@/mcp-server/tools/definitions/query-dataset.tool.js';
import { oecdSearchDatasets } from '@/mcp-server/tools/definitions/search-datasets.tool.js';
import { formatRecordTable, formatTable } from '@/utils/format-table.js';

const markdown = new MarkdownIt({ html: true });
const punctuation = 'A*B* [C](https://invalid.example) | <tag> &amp; `D` _E_ ~F~';
const multiline = `${punctuation}\n- next line\n`;

/** Read text nodes as a client does, rather than asserting encoded Markdown bytes. */
function textOf(blocks: readonly { type: string; text?: string }[]): string {
  const source = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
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

/** JSON blocks preserve multiline table cells without turning a line into a new row. */
function jsonTable(blocks: readonly { type: string; text?: string }[]): unknown {
  const source = blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  const fence = markdown.parse(source, {}).find((token) => token.type === 'fence');
  expect(fence?.info).toBe('json');
  return JSON.parse(fence?.content ?? 'null');
}

describe('upstream text rendering', () => {
  it('preserves all inline table cells through a Markdown parse', () => {
    const cells = markdown
      .parse(formatTable([punctuation], [[punctuation], ['last']]), {})
      .filter((token) => token.type === 'inline')
      .map((token) => token.children?.map((child) => child.content).join(''));
    expect(cells).toEqual([punctuation, punctuation, 'last']);
  });

  it('preserves every multiline cell and header in a JSON table', () => {
    expect(
      jsonTable([{ type: 'text', text: formatTable([multiline], [[multiline], ['last']]) }]),
    ).toEqual({
      columns: [multiline],
      rows: [[multiline], ['last']],
    });
  });

  it('renders every returned agency and directorate literally', () => {
    const blocks = oecdListAgencies.format!({
      agencies: [{ agency_id: punctuation, directorate: multiline, dataflow_count: 4 }],
      total_agencies: 1,
      total_dataflows: 4,
      source: 'OECD',
    });
    expect(jsonTable(blocks)).toEqual({
      columns: ['Agency', 'Directorate', 'Dataflows'],
      rows: [[punctuation, multiline, '4']],
    });
  });

  it('renders search identifiers, names, and descriptions literally, with or without matched_in', () => {
    const blocks = oecdSearchDatasets.format!({
      dataflows: [
        {
          flow_ref: punctuation,
          agency_id: punctuation,
          name: punctuation,
          description: multiline,
          matched_in: 'both',
        },
        {
          flow_ref: 'OECD.ELS.HD,DSD_HEALTH@DF_HEALTH',
          agency_id: 'OECD.ELS.HD',
          name: 'Health indicators',
        },
      ],
      result_count: 2,
      total_matches: 2,
      offset: 0,
      source: 'OECD',
    });
    const text = textOf(blocks);
    expect(text.split(punctuation)).toHaveLength(5);
    expect(text).toContain(multiline);
    expect(text).toContain('OECD.ELS.HD,DSD_HEALTH@DF_HEALTH');
    expect(text.match(/matched_in:/g)).toHaveLength(1);
  });

  it('renders all dataset dimensions, time dimension, name, description links, and resources', () => {
    const blocks = oecdGetDatasetInfo.format!({
      flow_ref: punctuation,
      name: punctuation,
      description:
        'Covers A*B* | <tag> &amp; `D` _E_ ~F~ [bad](javascript:alert(1)) — see [User guide](https://example.org/guide) and [stats@oecd.org](mailto:stats@oecd.org).',
      resources: [{ label: punctuation, url: 'https://example.org/notes.pdf' }],
      dimensions: [{ id: 'D', name: multiline, position: 1, codelist_ref: punctuation }],
      time_dimension: { id: 'T', name: punctuation, position: 2 },
      key_example: punctuation,
      source: 'OECD',
    });
    expect(jsonTable(blocks)).toEqual({
      columns: ['Pos', 'Dimension ID', 'Name', 'Codelist'],
      rows: [
        ['1', 'D', multiline, punctuation],
        ['2', 'T (time)', punctuation, '—'],
      ],
    });
    const text = textOf(blocks);
    expect(text).toContain(`Dataflow: ${punctuation}`);
    expect(text).toContain(`Name: ${punctuation}`);
    expect(text).toContain('Covers A*B* | <tag> &amp; `D` _E_ ~F~ [bad](javascript:alert(1))');
    expect(text).toContain('User guide');
    expect(text).toContain('stats@oecd.org');
    expect(text).toContain(`Key example (all wildcards): ${punctuation}`);
    expect(text).toContain(`Resources:${punctuation}`);
    const source = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    const hrefs = markdown
      .parse(source, {})
      .flatMap((token) => token.children ?? [])
      .filter((token) => token.type === 'link_open')
      .map((token) => token.attrGet('href'));
    expect(hrefs).toEqual([
      'https://example.org/guide',
      'mailto:stats@oecd.org',
      'https://example.org/notes.pdf',
    ]);
  });

  it('renders every returned dimension code, label, and optional parent', () => {
    const blocks = oecdGetDimensionValues.format!({
      flow_ref: punctuation,
      dimension_id: punctuation,
      codes: [
        { id: punctuation, name: multiline, parent: punctuation },
        { id: 'ROOT', name: 'Top level' },
      ],
      code_count: 2,
      available_only: true,
      time_range: { start: '1995-01-01', end: '2024-12-31' },
      observation_count: 453_657_180,
      source: 'OECD',
    });
    expect(jsonTable(blocks)).toEqual({
      columns: ['Code', 'Name', 'Parent'],
      rows: [
        [punctuation, multiline, punctuation],
        ['ROOT', 'Top level', '—'],
      ],
    });
    expect(textOf(blocks)).toContain(`Dimension: ${punctuation}`);
    expect(textOf(blocks)).toContain('available_only: true');
    expect(textOf(blocks)).toContain('Time range: 1995-01-01 to 2024-12-31');
    expect(textOf(blocks)).toContain('Observations: 453657180');
  });

  it('renders every query observation and constant with literal metadata including last_n_observations', () => {
    const blocks = oecdQueryDataset.format!({
      rows: [
        { label: multiline, value: 2 },
        { label: 'last', value: 3 },
      ],
      row_count: 2,
      constant_columns: { [punctuation]: { code: punctuation, label: punctuation } },
      query_flow_ref: punctuation,
      query_key: punctuation,
      query_start_period: punctuation,
      query_end_period: punctuation,
      query_last_n_observations: 2,
      source: 'OECD',
    });
    expect(jsonTable(blocks)).toEqual({
      columns: ['label', 'value'],
      rows: [
        [multiline, '2'],
        ['last', '3'],
      ],
    });
    const text = textOf(blocks);
    // Four in the query echo, three in the constants table's one row.
    expect(text.split(punctuation)).toHaveLength(8);
    expect(text).toContain('Last N: 2');
  });

  it('renders each returned dataframe value without changing table selection', () => {
    const blocks = oecdDataframeQuery.format!({
      rows: [{ label: multiline }, { label: 'last' }],
      row_count: 2,
      column_names: ['label'],
    });
    expect(jsonTable(blocks)).toEqual({ columns: ['label'], rows: [[multiline], ['last']] });
  });

  it('renders the complete dataframe description literally', () => {
    const blocks = oecdDataframeDescribe.format!({
      canvas_id: punctuation,
      tables: [
        {
          name: punctuation,
          kind: 'table',
          row_count: 2,
          query: {
            flow_ref: punctuation,
            version: punctuation,
            key: punctuation,
            start_period: punctuation,
            end_period: punctuation,
            last_n_observations: 5,
          },
          columns: [{ name: punctuation, type: 'VARCHAR' }],
        },
      ],
      table_count: 1,
    });
    const text = textOf(blocks);
    expect(text.split(punctuation)).toHaveLength(9);
    expect(text).toContain('last_n_observations=5');
  });

  it('renders the dropped name and every remaining name literally', () => {
    const blocks = oecdDataframeDrop.format!({
      canvas_id: punctuation,
      table_name: punctuation,
      kind: 'table',
      remaining_tables: [punctuation, 'last'],
    });
    expect(textOf(blocks).split(punctuation)).toHaveLength(4);
    expect(textOf(blocks)).toContain('last');
  });

  it('#91: wraps edge-underscore SDMX codes/headers/IDs as code spans without backslash escapes while leaving plain values unquoted', () => {
    const table = formatTable(
      ['_col', 'Code', 'Label'],
      [
        ['_T', '_Z', 'Total'],
        ['A__B', 'FOO_', 'Y_GE15'],
        ['KOR', '2026-11', '4'],
        ['', 'United States', '—'],
      ],
    );
    expect(table).toContain('| `_col` | Code | Label |');
    expect(table).toContain('| `_T` | `_Z` | Total |');
    expect(table).toContain('| `A__B` | `FOO_` | Y_GE15 |');
    expect(table).toContain('| KOR | 2026-11 | 4 |');
    expect(table).toContain('|  | United States | — |');
    expect(table).not.toContain('\\_');

    const recTable = formatRecordTable(
      ['_col', 'SEX_code', 'label'],
      [{ _col: '_T', SEX_code: '_Z', label: 'Total' }],
    );
    expect(recTable).toContain('| `_col` | SEX_code | label |');
    expect(recTable).toContain('| `_T` | `_Z` | Total |');
    expect(recTable).not.toContain('\\_');

    const infoText = (
      oecdGetDatasetInfo.format!({
        flow_ref: 'OECD.ELS.HD,DSD_SHA@DF_SHA',
        dimensions: [{ id: 'SEX', name: 'Sex', position: 1 }],
        key_example: '...........',
        default_selection: {
          key: '..EXP_HEALTH.PT_B1GQ._T.._T.._T...',
          start_period: '2015',
        },
        source: 'OECD',
      })[0] as { text: string }
    ).text;
    expect(infoText).toContain('key=`..EXP_HEALTH.PT_B1GQ._T.._T.._T...`');
    expect(infoText).toContain('**Key example (all wildcards):** `...........`');
    expect(infoText).not.toContain('\\_');

    const queryText = (
      oecdQueryDataset.format!({
        rows: [{ SEX: 'Total', SEX_code: '_T', value: 4, value_scale: 1 }],
        row_count: 100,
        constant_columns: { ACTIVITY: { code: '_Z', label: 'Not applicable' } },
        query_flow_ref: 'OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M',
        query_key: 'USA.UNE_LF_M._Z._T..M',
        canvas_id: 'kyGizjwz4_',
        table_name: '_tbl',
        truncated: true,
        source: 'OECD',
      })[0] as { text: string }
    ).text;
    expect(queryText).toContain('key=`USA.UNE_LF_M._Z._T..M`');
    expect(queryText).toContain('canvas_id: `kyGizjwz4_`');
    expect(queryText).toContain('table: `_tbl`');
    expect(queryText).toContain('| ACTIVITY | `_Z` | Not applicable |');
    expect(queryText).toContain('| Total | `_T` | 4 | 1 |');
    expect(queryText).not.toContain('\\_');

    const emptyKeyQueryText = (
      oecdQueryDataset.format!({
        rows: [],
        row_count: 0,
        constant_columns: {},
        query_flow_ref: 'OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I',
        query_key: '',
        source: 'OECD',
      })[0] as { text: string }
    ).text;
    expect(emptyKeyQueryText).toContain('Query: OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I key=\n');
    expect(emptyKeyQueryText).not.toContain('``');

    const dfEmptyText = (
      oecdDataframeQuery.format!({
        rows: [],
        row_count: 0,
        column_names: ['_col', 'A__B', 'KOR'],
      })[0] as { text: string }
    ).text;
    expect(dfEmptyText).toContain('Columns: `_col`, `A__B`, KOR');
    expect(dfEmptyText).not.toContain('\\_');

    for (const id of ['kyGizjwz4_', 'a_-bcdefgh', 'a__bcdefgh']) {
      const descText = (
        oecdDataframeDescribe.format!({
          canvas_id: id,
          tables: [
            {
              name: '_tbl',
              kind: 'table',
              row_count: 2,
              columns: [{ name: '_col', type: 'VARCHAR' }],
            },
          ],
          table_count: 1,
        })[0] as { text: string }
      ).text;
      expect(descText).toContain(`\`${id}\``);
      expect(descText).toContain('`_tbl`');
      expect(descText).toContain('`_col`');
      expect(descText).not.toContain('\\_');

      const dropText = (
        oecdDataframeDrop.format!({
          canvas_id: id,
          table_name: '_tbl',
          kind: 'table',
          remaining_tables: ['_rem', 'spilled_1'],
        })[0] as { text: string }
      ).text;
      expect(dropText).toContain(`\`${id}\``);
      expect(dropText).toContain('`_tbl`');
      expect(dropText).toContain('`_rem`');
      expect(dropText).not.toContain('\\_');
    }
  });

  it('#95: renders archived status across search and all flow_ref tool format() outputs while omitting it on current rows', () => {
    const searchBlocks = oecdSearchDatasets.format!({
      dataflows: [
        {
          flow_ref: 'OECD.SDD.NAD,DSD_FIN_DASH@DF_7II_INDIC',
          agency_id: 'OECD.SDD.NAD',
          name: 'Institutional investors indicators',
        },
        {
          flow_ref: 'OECD,DF_7II_INDIC',
          agency_id: 'OECD',
          archived: true,
          name: 'Institutional investors indicators - archived',
        },
      ],
      result_count: 2,
      total_matches: 2,
      offset: 0,
      source: 'OECD',
    });
    const searchText = textOf(searchBlocks);
    expect(searchText).toContain('OECD,DF_7II_INDIC [archived]');
    expect(searchText).not.toContain(
      'DF_7II_INDIC [archived]\n  Institutional investors indicators\n  Agency: OECD.SDD.NAD',
    );

    const infoBlocks = oecdGetDatasetInfo.format!({
      flow_ref: 'OECD,DF_EO83_OUTLOOK83',
      archived: true,
      dimensions: [{ id: 'LOCATION', name: 'Country', position: 1 }],
      key_example: '',
      source: 'OECD',
    });
    expect(textOf(infoBlocks)).toContain('Status: archived (no longer updated by OECD)');

    const dimBlocks = oecdGetDimensionValues.format!({
      flow_ref: 'OECD,DF_EO83_OUTLOOK83',
      archived: true,
      dimension_id: 'LOCATION',
      codes: [{ id: 'USA', name: 'United States' }],
      code_count: 1,
      available_only: false,
      source: 'OECD',
    });
    expect(textOf(dimBlocks)).toContain('Status: archived (no longer updated by OECD)');

    const queryBlocks = oecdQueryDataset.format!({
      rows: [{ LOCATION: 'United States', LOCATION_code: 'USA', value: 6.1, value_scale: 1 }],
      row_count: 1,
      constant_columns: {},
      query_flow_ref: 'OECD,DF_EO83_OUTLOOK83',
      archived: true,
      query_key: 'USA.UNR.A',
      source: 'OECD',
    });
    expect(textOf(queryBlocks)).toContain('Status: archived (no longer updated by OECD)');

    const methodBlocks = oecdGetMethodology.format!({
      flow_ref: 'OECD,DF_EO83_OUTLOOK83',
      archived: true,
      notes: [],
      topics: [],
      total: 0,
      source: 'OECD',
    });
    expect(textOf(methodBlocks)).toContain('Status: archived (no longer updated by OECD)');
  });
});
