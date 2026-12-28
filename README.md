<div align="center">
  <h1>@cyanheads/oecd-mcp-server</h1>
  <p><b>Search, explore, and query 1,500+ OECD statistical datasets (national accounts, employment, trade, education, health) from the OECD SDMX API via MCP. STDIO or Streamable HTTP.</b>
  <div>9 Tools • 1 Resource • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.9.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/oecd-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/oecd-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/oecd-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/oecd-mcp-server/releases/latest/download/oecd-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22oecd-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Foecd-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://oecd.caseyjhand.com/mcp](https://oecd.caseyjhand.com/mcp)

</div>

---

## Overview

OECD statistics across 1,500+ active datasets (plus OECD’s retired archive) covering national accounts, employment, trade, education, health, and more. Search datasets by keyword, OECD topic, or exact ID, inspect dimensions and availability, read SDMX reference metadata notes, query observations, and run SQL over large multi-country time series. No API key required.

### Tools

Six discovery, metadata, and data tools plus three DataCanvas tools for large query results:

| Tool | Description |
|:-----|:------------|
| `oecd_list_agencies` | List active OECD SDMX agencies with their directorate and active dataflow count |
| `oecd_search_datasets` | Search OECD dataflows by keyword, `OECD:OECDCS1` topic, or exact ID, or list active or archived dataflows |
| `oecd_get_dataset_info` | Fetch a dataflow's metadata, dimensions, key order, related dataflows, and optional per-dimension availability |
| `oecd_get_dimension_values` | Fetch valid codes, labels, and hierarchy parents for one dimension (countries, measures, regions) |
| `oecd_get_methodology` | Fetch OECD SDMX reference metadata notes (definitions, sources, series breaks, projection cut-offs, contacts) |
| `oecd_query_dataset` | Fetch observations filtered by dimension key, time range, or latest N per series; spills large results to DataCanvas |
| `oecd_dataframe_describe` | List DataCanvas tables, query provenance, and columns staged by `oecd_query_dataset` |
| `oecd_dataframe_query` | Run a read-only SQL SELECT against DataCanvas tables |
| `oecd_dataframe_drop` | Drop a staged DataCanvas table or view once the analysis is done — opt-in via `OECD_DATAFRAME_DROP_ENABLED=true` |

### Resources

| Resource | Description |
|:---------|:------------|
| `oecd://dataflow/{agency_id}/{flow_id}` | Metadata for the latest edition of a single active or archived OECD dataflow |

All resource data is also reachable via tools. Use `oecd_get_dataset_info` for the same content.

### Skill

| Skill | Description |
|:------|:------------|
| [`oecd-guide`](./skills/oecd-guide/SKILL.md) | Building SDMX keys, checking methodology notes, confirming series coverage, discovering topics and archives, and reading results without mixing breakdowns, units, or country aggregates. Served over MCP at `skill://oecd-guide/SKILL.md` |

## Capability reference

### `oecd_list_agencies` <sub>tool</sub>

- No inputs; returns every active agency ID (e.g. `OECD.SDD.NAD`) with its directorate name and active dataflow count, sorted by count (`ESTAT` and `IAEG-SDGs` carry no directorate)
- Retired archived dataflows are not counted here; search them with `oecd_search_datasets` using `include_archived: true` or `agency_id: "OECD"`
- If an OECD directorate lookup fails, `directorate_lookup_failed_for` names the affected agency IDs while agency counts remain available

---

### `oecd_search_datasets` <sub>tool</sub>

- Optional `query`, `agency_id`, `topic`, and `include_archived` (default `false`); `limit` defaults to 20 (cap 2,000, served at 2,000 with a `notice`) with `offset` pagination and `total_matches`. Passing `agency_id: "OECD"` searches OECD’s retired archive (`/archive/rest`) directly regardless of `include_archived`; archived rows carry `archived: true` and always rank after current dataflows
- Omit `query` (or leave it blank) to list dataflows in catalog order within `agency_id` and/or `topic`; pass a full `flow_ref`, `{dsd_id}@{df_id}`, or `{df_id}` containing `_` (case-insensitive) for exact ID matches with `matched_in` omitted. Keyword queries match each token at word starts in folded names or descriptions (never topic names), ranked name-only (fewest uncovered words), split across name and description, then description-only, with `matched_in` (`name`, `description`, or `both`)
- `topic` filters by `OECD:OECDCS1` dotted path or name (e.g. `HEA`, `HEA.HEA_STA`, `Health status`), recursively including descendant subtopics; each dataflow entry carries its assigned `topics` when available. Unknown topics fail `topic_not_found` listing all top-level topics; `no_match` carries per-word `word_matches` for multi-word queries and best-effort `archived_matches` when retired flows match under `include_archived: false`

---

### `oecd_get_dataset_info` <sub>tool</sub>

- Takes `flow_ref`, optional `version` (omitted = latest), and optional `key` (or `"all"`). Returns `name`, full Markdown `description`, `EXT_RESOURCE` `resources`, `related_dataflows`, dimensions in key order, `key_example`, `default_selection`, `data_last_updated`, `published_versions`, and `archived: true` for archived flows (with a non-updated notice)
- Passing `key` fetches per-dimension `available_count`, `available_codes` (inlined up to 20 codes per dimension; dimensions above 20 direct callers to `oecd_get_dimension_values` with the same `key`), `time_range`, and `observation_count` in one extra structure request; a failed availability read degrades gracefully with a notice
- Failed concept-name lookups report `concept_lookup_failed_for`; failed edition, last-updated, or related-dataflow reads add a `notice` without blocking the structure. Fails `invalid_flow_ref`, `invalid_key`, or `dataflow_not_found`

---

### `oecd_get_dimension_values` <sub>tool</sub>

- Takes `flow_ref`, `dimension_id` (case-insensitive), and optional `version`, `parent` (exact parent code filter for hierarchical codelists), `query`, `available_only` (default `false`), `key`, `start_period`, `end_period`, `limit` (default 50, cap 10,000), and `offset`. Returns `codes` (`{ id, name, parent? }`), `available_only`, and `archived: true` for archived flows
- `query` matches code or label ignoring case, accents, apostrophes, dashes, and NBSP, treats hyphens and whitespace runs as equivalent on labels (`out of pocket` matches `Out-of-pocket`), resolves 38 common country-name aliases (`South Korea`, `Slovakia`, `Taiwan`, `Vietnam`, `Turkey`, `UK`, `US`, `Czech Republic`, `Holland`, `Ivory Coast`, etc.), and rewrites `Eurozone` / `Euro-zone` / `Euro zone` to `euro area` with a notice
- Setting `available_only: true`, `key`, `start_period`, or `end_period` reads OECD availability before `parent`, `query`, and paging, returning `time_range`, `observation_count`, and echoed `query_start_period` / `query_end_period`. Malformed periods fail `invalid_period`; other availability failures fall back to the whole codelist (`available_only: false`) with a notice. An explicit `version` whose referenced codelist revision is missing fails `codelist_not_found`

---

### `oecd_get_methodology` <sub>tool</sub>

- Takes `flow_ref`, optional `version`, optional `key` (in `oecd_query_dataset` grammar), optional `topic` (case-insensitive MSD attribute ID such as `STAT_CONC_DEF`, `QUALITY_ASSMNT`, `DATA_SOURCE`, `COMMENT`, `CONTACT`, `REC_USE_LIM`), `limit` (default 20, cap 200), and `offset`. Cached per dataflow so follow-up filters and pages send zero extra OECD requests
- Returns `notes` (`{ topic, topic_name, applies_to, text }`) ordered broadest scope first (dataset-wide `{}` first, then fewest bound dimensions), `topics` (`{ id, name, count }`, computed after `key` filtering and before `topic` filtering), `total`, and `archived: true` for archived flows
- Emits a `notice` when OECD publishes no reference metadata for the flow, `key` or `topic` matches nothing (listing available topic IDs), `limit` is clamped, the flow is archived, or notes remain beyond the page. Fails `invalid_flow_ref`, `dataflow_not_found`, or `invalid_key`

---

### `oecd_query_dataset` <sub>tool</sub>

- Takes `flow_ref`, dot-delimited `key` (`+` for OR, empty segments as wildcards; extra trailing empty segments trimmed), optional `version`, `start_period` / `end_period` (validated before fetching), `last_n_observations` (cap 100,000; applied by OECD before period bounds), `canvas_id`, and `stage` (default `false`)
- Returns decoded rows sorted by dimension code then `TIME_PERIOD`, with `value` pre-multiplied by `value_scale`, string observations verbatim in `value_text`, `<ID>_code` beside each coded label, single-value components hoisted into `constant_columns`, `archived: true` on archived flows (including wildcard `all` keys), and a notice naming any requested dimension codes missing from the full result (matched case-insensitively)
- Large results (>100,000 characters inline) spill to DataCanvas (and `stage: true` stages any size), returning `canvas_id`, `table_name`, up to 25 preview rows, and `truncated: true` when rows are omitted; with `CANVAS_PROVIDER_TYPE=none`, every row comes back inline. Fails `invalid_flow_ref`, `no_results` (with availability diagnosis), `invalid_key`, `invalid_period`, `dataflow_not_found`, `download_limit` (carrying `retryAfter` when sent), or `canvas_not_found` (checked before download)

---

### `oecd_dataframe_describe` <sub>tool</sub>

- Takes the `canvas_id` returned by `oecd_query_dataset`; lists each staged table and view with its `kind`, `row_count`, column names and DuckDB types, and `query` provenance (`flow_ref`, `version`, `key`, `start_period`, `end_period`, `last_n_observations`) for tables staged by `oecd_query_dataset`
- Fails `canvas_disabled` when `CANVAS_PROVIDER_TYPE=none` or `canvas_not_found` when the canvas expired or does not exist

---

### `oecd_dataframe_query` <sub>tool</sub>

- `canvas_id` plus one read-only SQL `SELECT`; writes, DDL, file-reading functions, and system-catalog access are rejected (`invalid_sql` or `sql_execution_error`)
- `limit` (default 100, cap 1,000) returns up to 1,000 rows per call; `truncated: true` marks larger results with paging guidance in `notice`, `row_count` counts returned rows, and queries running past 30 seconds fail `query_timeout`

---

### `oecd_dataframe_drop` <sub>tool</sub>

- `canvas_id` plus a `table_name` as `oecd_dataframe_describe` lists it; returns the dropped object's `kind` and `remaining_tables`
- Opt-in: registered disabled unless `OECD_DATAFRAME_DROP_ENABLED=true`; fails `canvas_disabled`, `canvas_not_found`, or `table_not_found`

---

### `oecd://dataflow/{agency_id}/{flow_id}` <sub>resource</sub>

- Latest dataflow metadata as `application/json`: `flow_ref`, `archived` (when archived), `version`, `data_last_updated`, `name`, full Markdown `description`, `dimensions`, `time_dimension`, `key_example`, `default_selection`, `resources`, `related_dataflows`, `concept_lookup_failed_for`, and optional `notice`
- `{flow_id}` is `{dsd_id}@{df_id}` with `@` percent-encoded as `%40` (e.g. `oecd://dataflow/OECD.SDD.NAD/DSD_NAAG%40DF_NAAG_I`), or a bare `{df_id}` including archived flows under `OECD` (e.g. `oecd://dataflow/OECD/DF_EO83_OUTLOOK83`)

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

OECD-specific:

- Keyless access — no API key required; OECD SDMX 2.1/v2 REST APIs are fully public
- Covers 1,500+ active dataflows across 50+ publishing agencies (`OECD:OECDCS1` topic filtering included) plus OECD’s retired archive (`/archive/rest`)
- Delegated dataflows, archive routes, and codelist revisions resolved end to end — catalog pointers follow the owning service root for structure, codes, availability, reference metadata, and observations, and codes come from the revision the datastructure names
- Structure responses (dataflow catalogs, topics, datastructures, codelists, concept schemes, availability, reference metadata) are cached in process for the lifetime OECD grants each, bounded at 64 MiB; observations are never cached
- `AllDimensions` observation mode — one-pass SDMX-JSON decoding into flat row objects with `UNIT_MULT` scaling, `value_text` preservation, and `constant_columns` hoisting
- `oecd_query_dataset` materializes large observation sets (or any result with `stage: true`) on a DuckDB DataCanvas for in-conversation SQL analytics with query provenance in `oecd_dataframe_describe`; DataCanvas is on by default (`CANVAS_PROVIDER_TYPE=none` disables it)

Agent-friendly output:

- Workflow-aware tool surface — `flow_ref` from search flows directly into info, values, methodology, and query tools without reconstruction
- Spill signaling — `truncated: true` + `canvas_id` + `table_name` tells the agent to switch to SQL instead of parsing a truncated inline list, while `oecd_dataframe_describe` echoes the query provenance for each staged table
- Full SDMX decoding server-side — agents see `{ REF_AREA: "United States", REF_AREA_code: "USA", MEASURE: "Gross domestic product", MEASURE_code: "B1GQ", value: 26054614000000, value_scale: 1000000000 }`, with components that never vary hoisted into `constant_columns`, not raw index arrays

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http oecd-mcp-server https://oecd.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add oecd-mcp-server -- npx -y @cyanheads/oecd-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "oecd-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/oecd-mcp-server"]
    }
  }
}
```

No API key is needed — OECD SDMX is a free, public API. DataCanvas SQL analytics over large query results is on by default; set `CANVAS_PROVIDER_TYPE=none` to return every observation inline instead. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

All configuration is validated at startup via Zod schemas in `src/config/server-config.ts`. Key environment variables:

| Variable | Description | Default |
|:---------|:------------|:--------|
| `OECD_BASE_URL` | OECD SDMX REST API base URL. Must be an https origin that answers directly — no redirect is followed, so a plaintext `http://` origin fails instead of being upgraded to https. | `https://sdmx.oecd.org/public/rest` |
| `OECD_TIMEOUT_MS` | Per-request timeout in milliseconds. Each tool or resource call also spends one upstream budget of max(50 s, this value) across all its requests and retries, so a value past 50 s needs a client that waits that long for a result. | `30000` |
| `OECD_CLAMP_LIMITS` | Serve count inputs at their cap and report the reduction. Caps are 2,000 search results, 10,000 dimension codes, 200 methodology notes, 1,000 SQL rows, and 100,000 latest observations per series. `false` rejects larger inputs and advertises the cap as the schema `maximum`. | `true` |
| `CANVAS_PROVIDER_TYPE` | Canvas engine. With `duckdb`, a large `oecd_query_dataset` result spills to a queryable table with a short preview head (≤25 rows); with `none`, every row comes back inline in both `structuredContent` and `content[]`. | `duckdb` |
| `OECD_DATAFRAME_DROP_ENABLED` | Set to `true` to register `oecd_dataframe_drop`. Off, the tool is hidden from `tools/list` (listed as disabled on the HTTP landing page) and clients cannot call it. | `false` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_SESSION_MODE` | HTTP session posture: `stateful`, `stateless`, or `auto`. The server declares `stateless` in source — it keeps no per-session state, and a DataCanvas handle is keyed by `canvas_id` — so set this only to override that. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<project-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/oecd-mcp-server.git
  cd oecd-mcp-server && bun install
  cp .env.example .env   # optional — every variable has a default
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/oecd-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/oecd-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/oecd-mcp-server:latest"]`. To build locally, `docker build -t oecd-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools/resources and initializes services. |
| `src/config/` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools/definitions/` | Tool definitions (`*.tool.ts`) — nine tools for OECD discovery, methodology, retrieval, and DataCanvas analysis. |
| `src/mcp-server/resources/definitions/` | Resource definitions (`*.resource.ts`) — the `oecd://dataflow` resource. |
| `src/services/oecd-http/` | Shared OECD fetch boundary — timeout and retry-classification corrections, body reading, per-call upstream budget, delegated origin check and archive root derivation, redirect refusal, and shared upstream error classification. |
| `src/services/oecd-structure/` | OECD SDMX structure service — dataflows, topics, datastructures, codelists, availability, reference metadata (`methodology.ts`), and the in-process `ResponseCache`. |
| `src/services/oecd-data/` | OECD SDMX data service — observations and SDMX-JSON decoding. |
| `src/services/canvas-accessor/` | DataCanvas accessor — registers the framework canvas instance and tracks bounded tenant-scoped staged-table query provenance. |
| `src/utils/` | Shared helpers — inline code-span rendering, table and description formatting, `limit` clamping, Unicode folding, and word-start text matching. |
| `skills/` | Published agent skill (`oecd-guide`), served over MCP and shipped in the npm package and Docker image. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources via the barrels in `src/mcp-server/*/index.ts`
- Wrap external API calls: validate raw SDMX-JSON → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome — see [CONTRIBUTING.md](./.github/CONTRIBUTING.md) for what makes one actionable, and [CODE_OF_CONDUCT.md](./.github/CODE_OF_CONDUCT.md) for how we work together. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
