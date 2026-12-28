#!/usr/bin/env node
/**
 * @fileoverview oecd-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { normalizeEnv } from '@cyanheads/mcp-ts-core/config';
import { getServerConfig } from './config/server-config.js';
import { allPromptDefinitions } from './mcp-server/prompts/index.js';
import { allResourceDefinitions } from './mcp-server/resources/index.js';
import { allToolDefinitions } from './mcp-server/tools/index.js';
import { setCanvas } from './services/canvas-accessor/canvas-accessor.js';
import { initDataService } from './services/oecd-data/oecd-data-service.js';
import { initStructureService } from './services/oecd-structure/oecd-structure-service.js';

// DataCanvas defaults on; set CANVAS_PROVIDER_TYPE=none to disable it.
process.env.CANVAS_PROVIDER_TYPE = normalizeEnv(process.env).CANVAS_PROVIDER_TYPE ?? 'duckdb';

await createApp({
  name: 'oecd-mcp-server',
  title: 'oecd-mcp-server',
  /**
   * No tool here calls `ctx.requestInput`, and a DataCanvas handle is keyed by
   * `canvas_id` rather than by session, so nothing needs a session store.
   * Declared in source so a deployment that never sets `MCP_SESSION_MODE` —
   * and the schema default `auto`, which resolves to stateful — cannot diverge
   * from what the Dockerfile and `.env.example` already set.
   */
  sessionMode: 'stateless',
  tools: allToolDefinitions,
  resources: allResourceDefinitions,
  prompts: allPromptDefinitions,
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  instructions:
    'OECD Statistics MCP server — keyless access to 1,500+ OECD dataflows via SDMX 2.1/v2.\n' +
    'Workflow: oecd_list_agencies → oecd_search_datasets → oecd_get_dataset_info ' +
    '→ oecd_get_dimension_values (use available_only for codes with data, or pass period bounds for a historical window) → oecd_query_dataset.\n' +
    'Use oecd_get_methodology to read OECD reference metadata (definitions, data sources, series breaks, and projection cut-offs) for a dataflow or key.\n' +
    'Each coded component carries <ID>_code beside its label; components that hold one value across a result arrive once in constant_columns.\n' +
    'Large results (multi-country time-series) spill to DataCanvas, or pass stage: true on oecd_query_dataset to stage any result for SQL; ' +
    'use oecd_dataframe_describe + oecd_dataframe_query for SQL analytics.\n' +
    (getServerConfig().dataframeDropEnabled
      ? 'oecd_dataframe_drop removes a staged table once the analysis no longer needs it.\n'
      : '') +
    'The oecd-guide skill (skill://oecd-guide/SKILL.md) covers key construction, confirming which series a dataflow carries, and reading results without mixing breakdowns or aggregates.\n' +
    'All data is attributed to OECD per their terms of use.',
  setup(core) {
    getServerConfig();
    setCanvas(core.canvas);
    initStructureService();
    initDataService();
  },
});
