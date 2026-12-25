<div align="center">
  <h1>@cyanheads/oecd-mcp-server</h1>
  <p><b>Search, explore, and query 1,500+ OECD statistical datasets (national accounts, employment, trade, education, health) from the OECD SDMX API via MCP. STDIO or Streamable HTTP.</b>
  <div>8 Tools • 1 Resource • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.8.2-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/oecd-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/oecd-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/oecd-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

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

OECD statistics across 1,500+ datasets on national accounts, employment, trade, education, and health. Search datasets, inspect their dimensions, query observations, and run SQL over large multi-country time series. No API key required.

### Tools

Five discovery and data tools plus three DataCanvas tools for large query results:

| Tool | Description |
|:-----|:------------|
| `oecd_list_agencies` | List OECD SDMX agencies with their directorate and the number of dataflows each publishes |
| `oecd_search_datasets` | Search 1,500+ OECD dataflows by keyword or theme, or list an agency's or the catalog's dataflows |
| `oecd_get_dataset_info` | Fetch a dataflow's name, full description, linked resources, dimensions, key order, and codelist references |
| `oecd_get_dimension_values` | Fetch valid codes, labels, and hierarchy parents for one dimension (countries, measures, regions) |
| `oecd_query_dataset` | Fetch observations filtered by dimension key, time range, or latest N per series; spills large results to DataCanvas |
| `oecd_dataframe_describe` | List DataCanvas tables and columns staged by `oecd_query_dataset` |
| `oecd_dataframe_query` | Run a read-only SQL SELECT against DataCanvas tables |
| `oecd_dataframe_drop` | Drop a staged DataCanvas table or view once the analysis is done — opt-in via `OECD_DATAFRAME_DROP_ENABLED=true` |

### Resources

| Resource | Description |
|:---------|:------------|
| `oecd://dataflow/{agency_id}/{flow_id}` | Metadata for the latest edition of a single OECD dataflow |

All resource data is also reachable via tools. Use `oecd_get_dataset_info` for the same content.

### Skill

| Skill | Description |
|:------|:------------|
| [`oecd-guide`](./skills/oecd-guide/SKILL.md) | Building SDMX keys, confirming which series a dataflow carries, and reading results without mixing breakdowns, units, or country aggregates. Served over MCP at `skill://oecd-guide/SKILL.md` |

## Capability reference

### `oecd_list_agencies` <sub>tool</sub>

- No inputs; returns every agency ID (e.g. `OECD.SDD.NAD`) with its directorate name and dataflow count, sorted by count
- Publishers outside OECD that ship dataflows through the same catalog (`ESTAT`, `IAEG-SDGs`) carry no directorate
- If an OECD directorate lookup fails, `directorate_lookup_failed_for` names the affected agency IDs. Agency counts remain available.

---

### `oecd_search_datasets` <sub>tool</sub>

- Optional `query` and optional `agency_id`. Omit `query` (or leave it blank) to list every dataflow in catalog order — within `agency_id` when set (e.g. `{ "agency_id": "OECD.ELS.HD" }`). Passing a whole `flow_ref`, `{dsd_id}@{df_id}`, or `{df_id}` containing `_` (case-insensitive) returns exact ID matches in catalog order with `matched_in` omitted
- When `query` is a keyword search, each token must start a word in a dataflow's name or description, ignoring case, accents, apostrophes, dashes, and NBSP (outer quotes are stripped, and an internal hyphen such as `house-prices` matches `-` or a space adjacently): a word starts after any character that is not a letter or digit, or at a lowercase-to-uppercase step (`markers` matches `RioMarkers`). A token that opens on such a character, like `&` or `-oecd`, matches anywhere it occurs, so `&` finds `R&D`. `tiva` finds `(TiVA)` but not `activation`, and `employment` does not reach a flow that only mentions unemployment
- Search results rank in three tiers: name matches first (ordered by fewest uncovered name words, ties in catalog order), then tokens split across name and description, then description-only, in catalog order within each tier
- `limit` defaults to 20 and takes any value up to 2,000; a larger one is served at 2,000 with a `notice`. `offset` pages the result list, and every response carries `total_matches`
- Each result carries its `flow_ref` — the identifier every other tool takes — plus `matched_in` (`name`, `description`, or `both`) when a query ran (omitted when listing without a query)

---

### `oecd_get_dataset_info` <sub>tool</sub>

- Takes a `flow_ref`. Returns the dataflow's `name`, full `description` with paragraphs, lists, tables, and methodology links, `EXT_RESOURCE` `resources` (`{ label, url }[]`), dimensions in key order, a `key_example`, and OECD's `default_selection` when published.
- If a concept scheme lookup fails, `concept_lookup_failed_for` names the affected dimension IDs. Use the returned IDs and positions to build the key.
- Set `version` to select a published edition, for example `"1.1"`. Omit it for the latest edition. The result identifies the resolved `version`, `data_last_updated`, and `published_versions` when available; if the editions or last-updated read fails or times out, a `notice` says so without blocking the structure.
- Fails `invalid_flow_ref` for a string that is not a flow reference and `dataflow_not_found` for one OECD does not publish

---

### `oecd_get_dimension_values` <sub>tool</sub>

- Takes a `flow_ref` and `dimension_id` (case-insensitive); returns `codes` (`{ id, name, parent? }`) where hierarchical codelists carry each code's `parent` ID (rendered as a `Parent` column when any code on the page has one). `query` matches code or label ignoring case, accents, apostrophes, dashes, and NBSP, and resolves common country names (`South Korea`, `North Korea`, `Turkey`, `Czech Republic`, `UK`, `Great Britain`, `US`, `America`, `Holland`) with a notice
- Optional `parent` filters to codes whose `parent` equals that code (exact match, e.g. `parent: "FRA"` for France's TL2 regions), applied after `available_only` / `key` and before substring `query`, `offset`, and `limit`
- A shared codelist can include codes a flow has no data for. Set `available_only: true`, pass a `key`, or supply `start_period` or `end_period` to read OECD availability before filtering and paging. The result gives OECD's `time_range` and `observation_count`; a requested window is echoed separately as `query_start_period` and `query_end_period` when applied. A malformed period OECD cannot parse fails `invalid_period`; any other failed read falls back to the whole codelist with `available_only: false` and a notice.
- Key and period validation follows `oecd_query_dataset`.
- Optional `version` selects the edition used for the dimension, its codelist reference, and availability. If OECD no longer serves the referenced codelist revision, an explicit edition returns `codelist_not_found`.
- Availability costs one structure request, sent alongside the codelist read, and no data download. A delegated dataflow's availability is read on the root its data lives on, the one its catalog entry points to. A cold call sends 3 requests without the flag (dataflow reference, concept scheme, codelist) and 4 with it, or 5 for a delegated dataflow whose datastructure `/public/rest` also holds, which adds the datastructure route; a repeat call is served from the structure cache with no request
- `limit` (default 50) and `offset` page the matches, with the full match count when more remain; a `limit` above 10,000 is served at 10,000 with a `notice`

---

### `oecd_query_dataset` <sub>tool</sub>

- `flow_ref` plus a dot-delimited `key` (`+` for multiple values, empty segments as wildcards), optional `start_period` / `end_period`, and optional `last_n_observations` for the latest N observations per series. OECD applies N before the period bounds. A value above 100,000 uses 100,000 and reports it in `query_last_n_observations` and the notice.
- Key length is checked before the download. Extra trailing empty segments are trimmed. A key containing codes fails `invalid_key` if it has too few segments or extra non-empty segments. A dots-only key selects all series and reports a mismatch between its segment count and the dataflow's dimension count.
- Blank period bounds are omitted. An impossible calendar date or a start after the end fails `invalid_period` before any upstream request.
- Optional `version` selects a dataflow edition. Use the same value when inspecting its metadata, checking availability, and querying observations. A missing edition fails `dataflow_not_found` and names alternatives when OECD's edition catalog is available.
- One row per observation, sorted by dimension code in key order and then by `TIME_PERIOD`. A row carries `value` (pre-multiplied by `value_scale`), `value_text` when the observation is a string (verbatim, never scaled by `UNIT_MULT` or hoisted), and each component that varies across the result; a coded component appears twice, as its label and as `<ID>_code`
- Components holding one value across the whole result come back once, in `constant_columns` (`{ code, label }` per component; `{}` when nothing is constant), and leave the rows. Attributes are read at dataset, dimension-group, and observation level, and `UNIT_MULT` scales numeric values from whichever level carries it
- A query that matches nothing fails `no_results`, naming the pinned code that has no data, a code matching only by letter case, a period outside the key's range, or `last_n_observations` applied before `end_period`. Producing that costs one availability request once the dataflow's datastructure and concept scheme are cached, and no data download; if the read fails or takes longer than 10 seconds, the plain message stands
- A successful result's notice names requested dimension codes missing from the full result, including when only the first rows are shown. Known delegated data roots from key validation are used for the download.
- `download_limit` can mean the hourly download quota or an oversized request. Wait for the quota to clear or narrow an oversized key or period. If OECD sends `Retry-After`, the error carries its value as `retryAfter`.
- Large results (>100,000 characters inline) spill to DataCanvas, and `stage: true` stages smaller results on request, returning `canvas_id`, `table_name`, a preview head of at most 25 rows, and `truncated: true` when rows are omitted; with DataCanvas off (`CANVAS_PROVIDER_TYPE=none`), every observation comes back in both `structuredContent.rows` and `content[]` (with a notice when `stage: true` was requested)
- A staged result includes a `notice` naming the canvas and table: inspect columns with `oecd_dataframe_describe`, then use `oecd_dataframe_query` for SQL over the full result. The staged table holds every column, constants, `value_text` (when present), and `_code` columns included (omitting the server's constant `source` column only when the dataflow publishes its own `SOURCE` component), so SQL can filter on codes. Fitting results without `stage: true` allocate no new canvas; an explicit `canvas_id` is checked before the download, so a stale one fails as `canvas_not_found` without spending an OECD request.
- Observation and SQL text output use a JSON block when empty strings appear alongside nulls or absent values.

---

### `oecd_dataframe_describe` <sub>tool</sub>

- Takes the `canvas_id` `oecd_query_dataset` returned; lists each staged table and view with its row count and column names and types

---

### `oecd_dataframe_query` <sub>tool</sub>

- `canvas_id` plus one read-only SQL `SELECT`; writes, DDL, and system-catalog access are rejected
- `limit` (default 100) returns up to 1,000 rows per call; a larger `limit` is served at 1,000 with a notice
- `truncated: true` marks a result with more rows than it returned, and its `notice` names how to reach the rest; `row_count` counts the rows returned
- A query still running after 30 seconds is stopped with `query_timeout`

---

### `oecd_dataframe_drop` <sub>tool</sub>

- `canvas_id` plus a `table_name` as `oecd_dataframe_describe` lists it; returns the dropped object's `kind` and the `remaining_tables`
- Opt-in: listed but not callable unless `OECD_DATAFRAME_DROP_ENABLED=true`

---

### `oecd://dataflow/{agency_id}/{flow_id}` <sub>resource</sub>

- Latest dataflow metadata as `application/json`, including the resolved `version`, `data_last_updated`, `default_selection`, full description, source links, dimensions, any failed concept lookup IDs, and an optional `notice` if the last-updated read failed
- `{flow_id}` is `{dsd_id}@{df_id}` with `@` encoded as `%40` (e.g. `oecd://dataflow/OECD.SDD.NAD/DSD_NAAG%40DF_NAAG_I`), or the bare `{df_id}`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

OECD-specific:

- Keyless access — no API key required; OECD SDMX 2.1 REST API is fully public
- Covers 1,500+ dataflows across 20+ OECD statistical departments (national accounts, employment, inflation, trade, education, health, environment, taxation, inequality)
- Delegated dataflows and codelist revisions resolved end to end — a dataflow OECD catalogues on one service root but defines on another follows the catalog's own link for structure, codes, and observations, and codes come from the revision the datastructure names rather than the endpoint's current latest
- Structure responses (the dataflow catalog, datastructures, codelists, concept schemes, availability) are cached in process for the lifetime OECD grants each, bounded at 64 MiB, so repeating a lookup inside that window sends no OECD request. The bound and lifetime are not configurable; observations are never cached
- `AllDimensions` observation mode — one-pass SDMX-JSON decoding into flat row objects, no nested series key reconstruction
- `oecd_query_dataset` materializes large observation sets (multi-country time-series) on a DuckDB DataCanvas for in-conversation SQL analytics; the `oecd_dataframe_*` tools work on it; DataCanvas is on by default and `CANVAS_PROVIDER_TYPE=none` disables it

Agent-friendly output:

- Workflow-aware tool surface — `flow_ref` from search flows directly into info, values, and query tools without reconstruction
- Spill signaling — `truncated: true` + `canvas_id` tells the agent to switch to SQL instead of parsing a truncated inline list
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
| `OECD_CLAMP_LIMITS` | Serve count inputs at their cap and report the reduction. Caps are 2,000 search results, 10,000 dimension codes, 1,000 SQL rows, and 100,000 latest observations per series. `false` rejects larger inputs and advertises the cap as the schema `maximum`. | `true` |
| `CANVAS_PROVIDER_TYPE` | Canvas engine. With `duckdb`, a large `oecd_query_dataset` result spills to a queryable table with a short preview head (≤25 rows); with `none`, every row comes back inline in both `structuredContent` and `content[]`. | `duckdb` |
| `OECD_DATAFRAME_DROP_ENABLED` | Set to `true` to register `oecd_dataframe_drop`. Off, the tool is listed as disabled and clients cannot call it. | `false` |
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

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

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
| `src/mcp-server/tools/definitions/` | Tool definitions (`*.tool.ts`) — eight tools for OECD data discovery, retrieval, and DataCanvas analysis. |
| `src/mcp-server/resources/definitions/` | Resource definitions (`*.resource.ts`) — the `oecd://dataflow` resource. |
| `src/services/oecd-http/` | Shared OECD fetch boundary — timeout and retry-classification corrections used by both services below, the response-body reader both share, the per-call upstream budget, the origin check every delegated service root passes before it is addressed, the refusal of any redirect off the configured host, and the classification that gives an upstream refusal the same declared reason on every tool and resource. |
| `src/services/oecd-structure/` | OECD SDMX structure service — dataflows, data structures, codelists, availability — and the in-process cache in front of its reads. |
| `src/services/oecd-data/` | OECD SDMX data service — observations and SDMX-JSON decoding. |
| `src/services/canvas-accessor/` | DataCanvas accessor — registers and exposes the framework canvas instance to tools. |
| `src/utils/` | Shared helpers — table formatting, `limit` clamping, word-start text matching. |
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
