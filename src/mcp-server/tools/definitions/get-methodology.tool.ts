/**
 * @fileoverview oecd_get_methodology — fetch OECD SDMX reference metadata
 * (definitions, data sources, series breaks, projection cut-offs, and contacts)
 * for a dataflow, filtered locally by dimension key and topic.
 * @module mcp-server/tools/definitions/get-methodology.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { upstreamRefusal } from '@/services/oecd-http/oecd-http.js';
import { UpstreamBudget } from '@/services/oecd-http/upstream-budget.js';
import { dotOnlyKeyNotice, normalizeDimensionKey } from '@/services/oecd-structure/availability.js';
import { dataflowVersionInput } from '@/services/oecd-structure/dataflow-version.js';
import {
  fetchMethodology,
  filterMethodologyNotes,
  type OecdMethodologyData,
  summarizeMethodologyTopics,
} from '@/services/oecd-structure/methodology.js';
import {
  ARCHIVED_DATAFLOW_NOTICE,
  formatFlowRef,
  getStructureService,
  isDataflowNotFound,
  type OecdStructureService,
  parseFlowRef,
} from '@/services/oecd-structure/oecd-structure-service.js';
import {
  codeSpan,
  literalOptions,
  renderNoticeBlockquote,
  SDMX_KEY_SAFE,
} from '@/utils/code-span.js';
import { applyCountLimit, type CountLimit, countLimitSchema } from '@/utils/count-limit.js';
import { formatDataflowDescription } from '@/utils/format-dataflow-description.js';
import { formatTable } from '@/utils/format-table.js';

/** Default 20 notes per page; cap 200 (clamped under `OECD_CLAMP_LIMITS`). */
const LIMIT: CountLimit = { cap: 200, defaultValue: 20, tool: 'oecd_get_methodology' };

export const oecdGetMethodology = tool('oecd_get_methodology', {
  description:
    'Fetch OECD SDMX reference metadata notes (statistical definitions, data sources, series breaks, projection cut-off dates, coverage, and contacts) published for a dataflow. Filter locally by an oecd_query_dataset dimension key (matching notes whose bound dimensions include the pinned codes or leave them open, including dataset-wide notes) and optionally by topic ID. Results are cached per dataflow so follow-up filters and pages cost zero extra upstream requests, ordered broadest scope first and paged with offset and limit.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    flow_ref: z
      .string()
      .trim()
      .describe(
        'Full flow reference — e.g. "OECD.SDD.TPS,DSD_LFS@DF_IALFS_UNE_M", or the bare "OECD.TAD.ARP,DF_AEI2024_DASHBOARD" form for a dataflow published without a datastructure prefix. Obtain from oecd_search_datasets and pass unchanged.',
      ),
    version: dataflowVersionInput,
    key: z
      .string()
      .optional()
      .describe(
        'Optional dot-delimited dimension key in the oecd_query_dataset grammar, one segment per dimension in the order oecd_get_dataset_info gives — empty for a wildcard, "+" between codes, or "all". Keeps notes whose bound dimensions match the pinned codes or leave those dimensions open (including dataset-wide notes). Blank or whitespace-only is treated as omitted.',
      ),
    topic: z
      .string()
      .trim()
      .optional()
      .describe(
        'Optional reference-metadata attribute ID to filter by — e.g. "QUALITY_ASSMNT", "STAT_CONC_DEF", "DATA_SOURCE", "COMMENT", "CONTACT", or "REC_USE_LIM". Matched case-insensitively after key filtering; blank is treated as omitted. Check the returned topics array to see every topic ID available for this dataflow and key.',
      ),
    limit: countLimitSchema(LIMIT, 'Maximum methodology notes to return.'),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based index of the first methodology note to return after key and topic filtering and broadest-scope-first sorting, applied before limit. Advance it to page; an offset at or past total returns an empty list.',
      ),
  }),
  output: z.object({
    flow_ref: z.string().describe('Canonical flow reference for this dataflow.'),
    archived: z
      .boolean()
      .optional()
      .describe(
        'True when this dataflow is served from OECD’s archive service (/archive/rest) and is no longer updated by OECD; omitted (never false) on active dataflows.',
      ),
    version: z.string().optional().describe('Resolved dataflow edition, when known.'),
    notes: z
      .array(
        z
          .object({
            topic: z
              .string()
              .describe(
                'Reference-metadata attribute identifier — e.g. "QUALITY_ASSMNT", "STAT_CONC_DEF", "DATA_SOURCE", or "COMMENT".',
              ),
            topic_name: z
              .string()
              .describe('Human-readable label for the reference-metadata attribute.'),
            applies_to: z
              .record(
                z.string(),
                z
                  .object({
                    code: z.string().describe('Bound SDMX dimension code.'),
                    label: z.string().describe('Human-readable label for the bound code.'),
                  })
                  .describe('Dimension coordinate bound by this methodology note.'),
              )
              .describe(
                'Dimensions this note is attached to, keyed by dimension ID in key order. Empty object {} for dataset-wide notes that apply across all dimensions.',
              ),
            text: z
              .string()
              .describe(
                'Methodology note body converted from OECD HTML to Markdown, preserving links, paragraphs, lists, and tables.',
              ),
          })
          .describe('One OECD SDMX reference-metadata note with its scope and topic.'),
      )
      .describe(
        'Paged methodology notes matching key and topic, ordered broadest scope first (dataset-wide notes first, then fewest bound dimensions), then by topic and bound codes.',
      ),
    topics: z
      .array(
        z
          .object({
            id: z.string().describe('Reference-metadata attribute ID usable as the topic filter.'),
            name: z.string().describe('Human-readable attribute name.'),
            count: z.number().describe('Number of notes under this topic after key filtering.'),
          })
          .describe('Topic count summary computed after key filtering and before topic filtering.'),
      )
      .describe(
        'Available methodology topics and note counts after key filtering and before topic filtering, ordered by count descending then id ascending.',
      ),
    total: z
      .number()
      .describe(
        'Total methodology notes matching after key and topic filtering, before offset and limit.',
      ),
    source: z.literal('OECD').describe('Data source attribution — always "OECD".'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when a requested limit was clamped, the dataflow is archived (no longer updated by OECD), a dot-only key did not match the dimension count, OECD publishes no reference metadata for this dataflow, key or topic matched nothing, or notes remain beyond the returned page.',
      ),
    totalCount: z
      .number()
      .optional()
      .describe(
        'Total matching methodology notes after key and topic filtering, disclosed when notes remain beyond the returned page.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: renderNoticeBlockquote },
  },
  errors: [
    {
      reason: 'invalid_flow_ref',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The flow_ref parameter matches neither the {agencyID},{dsd_id}@{df_id} nor the {agencyID},{df_id} format.',
      recovery:
        'Obtain valid flow_ref values from oecd_search_datasets — search by the dataflow ID if you only lack the agency — and pass one unchanged, e.g. "OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I".',
    },
    {
      reason: 'dataflow_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'OECD publishes no dataflow under the provided flow_ref or edition, or the dataflow resolves to no datastructure.',
      recovery: 'Verify the flow_ref using oecd_search_datasets before calling this tool.',
    },
    {
      reason: 'invalid_key',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The key holds a character outside the SDMX key set, fewer dot-delimited segments than the dataflow has dimensions, or a non-empty segment past the dimension count.',
      recovery:
        'Use oecd_get_dataset_info to check dimension order and count, then rebuild the key with one segment per dimension — empty for a wildcard, "+" between codes — or pass "all".',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      retryable: true,
      when: "OECD throttled the request rate and was still refusing after the retries, or asked for a wait longer than the call's upstream budget had left.",
      recovery:
        'Wait several seconds before calling again, and space out consecutive queries rather than issuing them back to back.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      retryable: true,
      when: "An OECD request ran past OECD_TIMEOUT_MS, or the call's requests and retries together ran past its upstream budget — 50 seconds, or OECD_TIMEOUT_MS when that is longer.",
      recovery:
        'Retry once — a reference-metadata response can run close to a megabyte and is occasionally slow — and raise OECD_TIMEOUT_MS if it keeps timing out; a value past 50 seconds also needs a client that waits that long for a tool result.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: true,
      when: 'OECD returned a server fault or was unreachable once the retries ran out.',
      recovery:
        'Retry after a short pause; if it keeps failing, check OECD API availability before issuing further queries.',
    },
    {
      reason: 'upstream_redirect',
      code: JsonRpcErrorCode.Forbidden,
      retryable: false,
      when: 'The configured OECD host answered with a redirect, which this server never follows.',
      recovery:
        'Stop retrying and report the server configuration — OECD_BASE_URL must name the https origin that answers directly, and no wait clears a redirect.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'OECD refused the request with a status this server does not model — an authorization challenge, a rejection from something sitting in front of the API, a request read as malformed or unprocessable (HTTP 400 or 422), or a method it does not implement (HTTP 501).',
      recovery:
        'Retry once; a repeat is not transient, so report the HTTP status and OECD text this error carries and check that OECD_BASE_URL names the public SDMX API rather than a proxy in front of it.',
    },
    {
      reason: 'upstream_unreadable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: false,
      when: 'OECD answered with a body this server could not read — not JSON, or JSON whose fields do not have the shape SDMX gives them.',
      recovery:
        'Report the response this error describes and check that OECD_BASE_URL names the public SDMX API rather than a proxy in front of it; the same request returns the same body, so a retry will not help.',
    },
  ],

  async handler(input, ctx) {
    const parts = parseFlowRef(input.flow_ref);
    if (!parts) {
      throw ctx.fail(
        'invalid_flow_ref',
        `flow_ref "${input.flow_ref}" is not in the expected {agencyID},{dsd_id}@{df_id} or {agencyID},{df_id} format`,
      );
    }
    const flowRef = formatFlowRef(parts);

    const trimmedKey = input.key?.trim();
    const key = trimmedKey === '' ? undefined : trimmedKey;
    if (key !== undefined && !SDMX_KEY_SAFE.test(key)) {
      throw ctx.fail(
        'invalid_key',
        `Key "${key}" holds a character outside the SDMX key set — letters, digits, ".", "+", "_", "-", and "%"`,
        undefined,
        literalOptions([key]),
      );
    }

    const topicFilter = input.topic?.trim() || undefined;
    const budget = new UpstreamBudget(ctx.signal);

    const asUpstreamFailure = (err: unknown): unknown => {
      const refusal = upstreamRefusal(err);
      return refusal
        ? ctx.fail(refusal.reason, refusal.message, undefined, { cause: err as Error })
        : err;
    };

    // Resolve the flow before calling v2 MSD: v2 returns an ambiguous HTTP 204
    // for nonexistent flows and requires the delegated dataRoot when present.
    let structure: Awaited<ReturnType<OecdStructureService['fetchQueryStructure']>>;
    try {
      structure = await getStructureService().fetchQueryStructure(budget, flowRef, input.version);
    } catch (err) {
      if (err instanceof Error && isDataflowNotFound(err)) {
        throw ctx.fail(
          'dataflow_not_found',
          input.version === undefined ? `Dataflow not found: ${flowRef}` : err.message,
          undefined,
          { cause: err },
        );
      }
      throw asUpstreamFailure(err);
    }

    let normalizedKey = key;
    if (key !== undefined) {
      const checked = normalizeDimensionKey(key, structure.dimensionCount);
      if (!checked.ok) {
        throw ctx.fail(
          'invalid_key',
          checked.reason === 'too_short'
            ? `Key "${key}" has ${checked.segmentCount} ${checked.segmentCount === 1 ? 'segment' : 'segments'}, but ${flowRef} has ${checked.dimensionCount} dimensions — one segment each, empty for a wildcard`
            : `Key "${key}" has ${checked.segmentCount} segments, but ${flowRef} has ${checked.dimensionCount} dimensions — time is not a key segment; omit it from the key`,
          undefined,
          literalOptions([key]),
        );
      }
      normalizedKey = checked.key;
    }

    const limit = applyCountLimit(input.limit, LIMIT, ctx);

    ctx.log.info('Fetching OECD methodology notes', {
      flowRef,
      version: input.version,
      key: normalizedKey,
      topic: topicFilter,
      limit: limit.applied,
      offset: input.offset,
    });

    let msd: OecdMethodologyData;
    try {
      msd = await fetchMethodology(
        budget,
        structure.canonicalFlowRef ?? flowRef,
        structure.dataRoot,
        input.version,
      );
    } catch (err) {
      throw asUpstreamFailure(err);
    }

    const keyMatched = filterMethodologyNotes(msd.notes, normalizedKey, structure.dimensionIds);
    const topics = summarizeMethodologyTopics(keyMatched);
    const topicLower = topicFilter?.toLowerCase();
    const matched =
      topicLower === undefined
        ? keyMatched
        : keyMatched.filter((note) => note.topic.toLowerCase() === topicLower);
    const page = matched.slice(input.offset, input.offset + limit.applied);

    const notes: string[] = [];
    if (limit.notice) notes.push(limit.notice);
    if (structure.archived) notes.push(ARCHIVED_DATAFLOW_NOTICE);
    if (key !== undefined) {
      const keyNotice = dotOnlyKeyNotice(key, structure.dimensionCount);
      if (keyNotice) notes.push(keyNotice);
    }
    if (msd.noContent || msd.notes.length === 0) {
      notes.push(
        `OECD publishes no reference metadata notes for ${flowRef}${input.version ? ` edition ${input.version}` : ''}.`,
      );
    } else if (key !== undefined && keyMatched.length === 0) {
      notes.push(
        `No methodology notes matched key "${normalizedKey}". Omit key to inspect all ${msd.notes.length} ${msd.notes.length === 1 ? 'note' : 'notes'} for this dataflow.`,
      );
    } else if (topicFilter !== undefined && matched.length === 0) {
      notes.push(
        `No methodology notes matched topic "${topicFilter}". Available topics: ${topics.map((t) => t.id).join(', ')}.`,
      );
    } else if (page.length < matched.length) {
      const shown = input.offset + page.length;
      const more = shown < matched.length;
      ctx.enrich.total(matched.length);
      notes.push(
        page.length === 0
          ? `Offset ${input.offset} is past the ${matched.length} matching ${matched.length === 1 ? 'note' : 'notes'} — lower offset to page back into the list.`
          : `Showing notes ${input.offset + 1}–${shown} of ${matched.length}. ${
              more
                ? `Advance offset to ${shown} for the next page${topicFilter ? '' : ', or pass topic or key to narrow the list'}.`
                : 'This is the last page.'
            }`,
      );
    }
    if (notes.length > 0) ctx.enrich.notice(notes.join(' '));

    const resolvedVersion = msd.version ?? structure.version;
    ctx.log.info('Methodology notes fetched', {
      flowRef,
      version: resolvedVersion,
      totalAll: msd.notes.length,
      totalMatched: matched.length,
      returned: page.length,
    });

    return {
      flow_ref: flowRef,
      ...(structure.archived ? { archived: true as const } : {}),
      ...(resolvedVersion === undefined ? {} : { version: resolvedVersion }),
      notes: page.map((note) => ({
        topic: note.topic,
        topic_name: note.topicName,
        applies_to: note.appliesTo,
        text: note.text,
      })),
      topics,
      total: matched.length,
      source: 'OECD' as const,
    };
  },

  format: (result) => {
    const lines: string[] = [
      `**Methodology: ${escapeMarkdownInline(result.flow_ref)}**`,
      ...(result.archived ? ['Status: archived (no longer updated by OECD)'] : []),
      ...(result.version ? [`Edition: ${escapeMarkdownInline(result.version)}`] : []),
      `Matching notes: ${result.total} (${result.notes.length} shown)`,
    ];

    if (result.topics.length > 0) {
      lines.push(
        '',
        formatTable(
          ['Topic ID', 'Topic', 'Notes'],
          result.topics.map((t) => [t.id, t.name, String(t.count)]),
        ),
      );
    }

    for (const note of result.notes) {
      const scopeEntries = Object.entries(note.applies_to);
      const scope =
        scopeEntries.length === 0
          ? 'Dataset-wide (all dimensions)'
          : scopeEntries
              .map(
                ([dim, coord]) =>
                  `${codeSpan(dim)}=${codeSpan(coord.code)} (${escapeMarkdownInline(coord.label)})`,
              )
              .join(', ');
      lines.push(
        '',
        `### ${escapeMarkdownInline(note.topic_name)} (${codeSpan(note.topic)})`,
        `**Applies to:** ${scope}`,
        '',
        formatDataflowDescription(note.text),
      );
    }

    lines.push('', `Source: ${result.source}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
