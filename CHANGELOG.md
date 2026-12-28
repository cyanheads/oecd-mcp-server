# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.9.0](changelog/0.9.x/0.9.0.md) — 2026-12-28 · ⚠️ Breaking

Add oecd_get_methodology for SDMX reference metadata, OECDCS1 topic and archived dataflow search, one-call dataset availability, related dataflows, staged query provenance, and tighter DuckDB SQL gating on mcp-ts-core 0.13.29.

## [0.8.2](changelog/0.8.x/0.8.2.md) — 2026-12-25

Discover OECD default selections and data update dates, stage any query result for SQL on request, search by exact dataflow ID with tighter name ranking and Unicode folding, and handle text observations and SDMX edge cases.

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-11-28

Select a published OECD dataflow edition and check which dimension codes have data in the period you plan to query.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-11-25 · ⚠️ Breaking

oecd_query_dataset gains last_n_observations, drops content_table_capped and content_table_rows, and caps a spilled preview at 25 rows; oecd_get_dimension_values returns code parents; oecd_get_dataset_info returns the dataflow description; oecd_search_datasets lists without a query; over-long keys fail up front.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-11-16 · ⚠️ Breaking

oecd_query_dataset rows drop constant columns for a new constant_columns and gain _code columns; oecd_search_datasets matches at word starts and loses non_production; each call spends one upstream budget; structure responses are cached; limits clamp; DuckDB 2 and mcp-ts-core 0.13.22.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-11-02 · 🛡️ Security

oecd_dataframe_query returns 100 rows by default (up to 1,000 per call, within 1 MiB, stopped after 30 seconds) and flags truncated results; oecd_query_dataset checks an explicit canvas_id before the download; failures while reading OECD response bodies keep their reason.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-10-28

Publishes the oecd-guide Agent Skill over MCP at skill://oecd-guide/SKILL.md and moves to mcp-ts-core 0.13.18, which stops per-request HTTP memory growth under Bun.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-10-24 · ⚠️ Breaking

OECD query recovery and DataCanvas lifecycle

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-10-03

Adds the opt-in oecd_dataframe_drop tool for freeing a staged DataCanvas table, and adopts mcp-ts-core 0.13.11 — request ids in error envelopes, framework-filled recovery hints, a private canvas scratch directory, and a Docker image built without running JavaScript under emulation.

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-09-20

Adopts mcp-ts-core 0.13.6 — reason/retryable error text, URL-free error data, argument-time canvas_id and cancellation checks — alongside a dependency refresh and two defect fixes.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-08-25

Adopts mcp-ts-core 0.12.3 and MCP SDK v2 — strict tool inputs, the error output envelope, and client-visible logging — alongside a Docker and TypeScript build refresh.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-08-10 · ⚠️ Breaking

All seven tools and the dataflow resource now declare explicit reasons and recovery hints for OECD upstream failures and unparseable flow references, in place of bare or inconsistent codes

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-08-10 · 🛡️ Security

OECD fetch boundary refuses redirects instead of following them; five tools now report the refusal as a misconfiguration, not a retryable outage

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-08-09

Delegated dataflows resolve end to end; codelists and concept schemes read at the root and version the datastructure references

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-08-09 · ⚠️ Breaking · 🛡️ Security

Dataflow reference resolution, concept-name and directorate metadata, paged codelists, dot-segment identifier fix

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-08-09

UNIT_MULT value scaling correction, full inline rendering, typed upstream-failure classification

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-08-09

oecd_search_datasets description matching + offset paging, agency-not-found and retry fixes, mcp-ts-core ^0.11.1

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-12

mcp-ts-core ^0.10.6 adoption — total-count enrichment on search, system-catalog deny on SQL, error-code contract migration, container healthcheck

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-06

DX fixes: search description cleanup, query echo, dimension notice, canvas_disabled contract

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-05 · 🛡️ Security

Initial public release — 7 tools + 1 resource over the OECD SDMX API with DataCanvas SQL support and SDMX path-traversal hardening
