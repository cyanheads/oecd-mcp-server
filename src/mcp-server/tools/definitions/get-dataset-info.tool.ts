/**
 * @fileoverview oecd_get_dataset_info — fetch dimensions and key construction info for a dataflow.
 * @module mcp-server/tools/definitions/get-dataset-info.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { upstreamRefusal } from '@/services/oecd-http/oecd-http.js';
import { UpstreamBudget } from '@/services/oecd-http/upstream-budget.js';
import {
  type AvailabilityWithCodelistsOutcome,
  availabilityKey,
  describeFindings,
  diagnoseKey,
  dotOnlyKeyNotice,
  normalizeDimensionKey,
  type OecdAvailability,
  readAvailabilityWithCodelists,
  resolveDimensionAvailableCodes,
} from '@/services/oecd-structure/availability.js';
import { dataflowVersionInput } from '@/services/oecd-structure/dataflow-version.js';
import {
  ARCHIVED_DATAFLOW_NOTICE,
  type DataflowVersionsOutcome,
  type DataLastUpdatedOutcome,
  formatFlowRef,
  getStructureService,
  isDataflowNotFound,
  parseFlowRef,
  type RelatedDataflowsOutcome,
} from '@/services/oecd-structure/oecd-structure-service.js';
import type { OecdDataStructure } from '@/services/oecd-structure/types.js';
import {
  codeSpan,
  literalOptions,
  renderNoticeBlockquote,
  SDMX_KEY_SAFE,
} from '@/utils/code-span.js';
import { formatDataflowDescription } from '@/utils/format-dataflow-description.js';
import { formatTable } from '@/utils/format-table.js';

/** Maximum available codes inlined per dimension when `key` is supplied. */
const AVAILABLE_CODES_INLINE_LIMIT = 20;

/** What the availability record says about the supplied key, as notice sentences. */
function availabilityKeyNotes(
  availability: OecdAvailability,
  dsd: OecdDataStructure,
  key: string,
): string[] {
  const clauses = describeFindings(diagnoseKey(availability, dsd.dimensions, key));
  if (availability.observationCount === 0) {
    if (availabilityKey(key) === 'all') return ['OECD records no observations for this dataflow.'];
    return [
      `The key matches no series: ${clauses.length > 0 ? clauses.join('; ') : 'its pinned segments match no series together'}.`,
    ];
  }
  return clauses.length > 0 ? [`In the key, ${clauses.join('; ')}.`] : [];
}

export const oecdGetDatasetInfo = tool('oecd_get_dataset_info', {
  description:
    'Fetch a dataflow\'s metadata (name, full description, linked resources, related dataflows), dimensions, their order, and how to construct a query key. Returns per-dimension names, codelist references, and position in the dot-delimited key. Pass an optional key (or "all") to also retrieve available codes and labels for every dimension (inlined up to 20 codes per dimension), time_range, and observation_count in one extra structure request. Required before calling oecd_query_dataset to understand key structure.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    flow_ref: z
      .string()
      .describe(
        'Full flow reference, either {agencyID},{dsd_id}@{df_id} — e.g. "OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I" — or the bare {agencyID},{df_id} form OECD uses for the few dataflows published without a datastructure prefix. Obtain from oecd_search_datasets.',
      ),
    version: dataflowVersionInput,
    key: z
      .string()
      .optional()
      .describe(
        'Optional dot-delimited key in the oecd_query_dataset form, one segment per dimension in position order — empty for a wildcard, "+" between codes, or "all". When set, fetches available_count and available_codes (inlined when <= 20 codes) for every dimension plus time_range and observation_count in one extra structure request. Blank or whitespace-only is treated as omitted.',
      ),
  }),
  output: z.object({
    flow_ref: z.string().describe('The resolved flow reference.'),
    archived: z
      .boolean()
      .optional()
      .describe(
        'True when this dataflow is served from OECD’s archive service (/archive/rest) and is no longer updated by OECD; omitted (never false) on active dataflows.',
      ),
    version: z.string().optional().describe('Resolved dataflow edition.'),
    data_last_updated: z
      .string()
      .optional()
      .describe(
        'ISO-8601 UTC timestamp of when OECD last updated observations for this edition, from its content constraint (validFrom). Omitted when unavailable.',
      ),
    published_versions: z
      .array(z.string().describe('Published dataflow edition.'))
      .optional()
      .describe('Published editions when the OECD edition catalog could be read.'),
    name: z
      .string()
      .optional()
      .describe(
        'Human-readable dataflow name. Omitted when the upstream response carries no dataflow entry.',
      ),
    description: z
      .string()
      .optional()
      .describe(
        'Full dataflow abstract with valid HTTP, HTTPS, and mailto links preserved as Markdown [label](url). Omitted when OECD publishes no description.',
      ),
    dimensions: z
      .array(
        z
          .object({
            id: z.string().describe('Dimension identifier — e.g. REF_AREA.'),
            name: z
              .string()
              .describe(
                'Concept name for the dimension — e.g. "Reference area" for REF_AREA. Repeats the id when no concept name was resolved.',
              ),
            position: z
              .number()
              .describe(
                '1-based position in the dot-delimited key. Segment at this position corresponds to this dimension.',
              ),
            codelist_ref: z
              .string()
              .optional()
              .describe(
                'Codelist reference in the form {agencyID},{codelistID} — use with oecd_get_dimension_values.',
              ),
            available_count: z
              .number()
              .optional()
              .describe(
                'Count of codes with data for this dimension under the supplied key (0 when absent from cubeRegions). Present only when key was provided and availability succeeded.',
              ),
            available_codes: z
              .array(
                z
                  .object({
                    id: z
                      .string()
                      .describe(
                        'SDMX code with data — use in the dimension key for oecd_query_dataset.',
                      ),
                    name: z
                      .string()
                      .describe(
                        'Human-readable label for the code — repeats id when the dimension has no codelist or the code is absent from the codelist.',
                      ),
                  })
                  .describe('An available SDMX code and its label for this dimension.'),
              )
              .optional()
              .describe(
                'Available codes and labels in codelist order when key was provided and available_count <= 20 (including [] when 0). Omitted when available_count > 20 — call oecd_get_dimension_values with the same key for those dimensions.',
              ),
          })
          .describe(
            'A dataflow dimension with its key position, codelist reference, and optional availability.',
          ),
      )
      .describe('Dimensions in ascending position order.'),
    time_dimension: z
      .object({
        id: z.string().describe('Time dimension identifier — typically TIME_PERIOD.'),
        name: z
          .string()
          .describe(
            'Concept name for the time dimension, repeating the id when no name was resolved.',
          ),
        position: z.number().describe('Position after all regular dimensions.'),
      })
      .optional()
      .describe(
        'Time dimension — used for start_period/end_period filtering in oecd_query_dataset.',
      ),
    time_range: z
      .object({
        start: z.string().describe('First day of OECD’s reported coverage, YYYY-MM-DD, inclusive.'),
        end: z.string().describe('Last day of OECD’s reported coverage, YYYY-MM-DD, inclusive.'),
      })
      .optional()
      .describe(
        'Inclusive time range with data under the supplied key. Present when key was provided, availability succeeded, and at least one series matches.',
      ),
    observation_count: z
      .number()
      .optional()
      .describe(
        'Observations matching the supplied key, as OECD counts them. Present when key was provided, availability succeeded, and OECD reported a count.',
      ),
    concept_lookup_failed_for: z
      .array(z.string().describe('Dimension ID whose concept scheme could not be read.'))
      .optional()
      .describe(
        'Dimensions affected by a failed concept-name lookup, including time when affected.',
      ),
    key_example: z
      .string()
      .describe(
        'Example dot-delimited key with wildcards — each dot corresponds to one dimension in position order. Empty segments are wildcards. Replace with actual codes from oecd_get_dimension_values.',
      ),
    default_selection: z
      .object({
        key: z
          .string()
          .optional()
          .describe(
            'Dot-delimited key from the OECD Data Explorer default view. Omitted when the default sets only time or count keywords. Published defaults can name retired or empty codes — verify with oecd_get_dimension_values passing this key.',
          ),
        start_period: z
          .string()
          .optional()
          .describe(
            'Default lower period bound (TIME_PERIOD_START) as published, usable as start_period in oecd_query_dataset.',
          ),
        end_period: z
          .string()
          .optional()
          .describe(
            'Default upper period bound (TIME_PERIOD_END) as published, usable as end_period in oecd_query_dataset.',
          ),
        last_n_observations: z
          .number()
          .optional()
          .describe(
            'Default trailing observation count per series (LASTNOBSERVATIONS), usable as last_n_observations in oecd_query_dataset. Suppressed when end_period is present because OECD applies last-N before end_period.',
          ),
        last_n_periods: z
          .number()
          .optional()
          .describe(
            'Default trailing period count across the dataflow (LASTNPERIODS) from the Data Explorer view; informational only (not a query parameter).',
          ),
      })
      .optional()
      .describe(
        'Default Data Explorer selection published in the dataflow DEFAULT annotation. Published defaults can name retired or empty codes — pass key to oecd_get_dimension_values to verify available codes. Omitted when absent or malformed.',
      ),
    resources: z
      .array(
        z
          .object({
            label: z.string().describe('Human-readable resource label.'),
            url: z.string().describe('Target http or https URL for the linked resource.'),
          })
          .describe(
            'An external resource published on the dataflow (methodology document, boundary file, or bulk download).',
          ),
      )
      .optional()
      .describe(
        'External resources from the dataflow EXT_RESOURCE annotations. Omitted when none are present.',
      ),
    related_dataflows: z
      .array(
        z
          .object({
            flow_ref: z
              .string()
              .describe(
                'Full flow reference of the companion dataflow, e.g. "OECD.CTP.TPS,DSD_REF_OECD@DF_REFSERIES_OECD".',
              ),
            name: z
              .string()
              .optional()
              .describe(
                'Human-readable name of the companion dataflow. Omitted only when the best-effort name lookup failed for an explicit-agency link.',
              ),
          })
          .describe('A companion dataflow linked via OECD RELATED_DATA metadata.'),
      )
      .optional()
      .describe(
        'Companion dataflows linked by OECD RELATED_DATA annotations, in annotation order. Omitted when none exist.',
      ),
    source: z.literal('OECD').describe('Data source attribution — always "OECD".'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the dataflow is archived (no longer updated by OECD), when a best-effort enrichment (published editions, data last-updated date, related dataflows, or key availability) could not be read, when the key matches no series or pins a case-only code, or when dimensions exceed 20 available codes.',
      ),
  },
  enrichmentTrailer: {
    // The notice is stored as written — it carries the caller's key and OECD's
    // codes — and formatted only where content[] renders it as Markdown.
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
      reason: 'invalid_key',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The key holds a character outside the SDMX key set, fewer dot-delimited segments than the dataflow has dimensions, or a non-empty segment past the dimension count.',
      recovery:
        'Use oecd_get_dataset_info to check dimension order and count, then rebuild the key with one segment per dimension — empty for a wildcard, "+" between codes — or pass "all".',
    },
    {
      reason: 'dataflow_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'OECD publishes no dataflow under the provided flow_ref, or the dataflow resolves to no datastructure.',
      recovery:
        'Verify the flow_ref with oecd_search_datasets. ' +
        'The dataflow may have been renamed or removed.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      retryable: true,
      when: "OECD throttled the request rate and was still refusing after the retries, or asked for a wait longer than the call's upstream budget had left.",
      recovery:
        'Wait several seconds before calling again, and space out consecutive queries ' +
        'rather than issuing them back to back.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      retryable: true,
      when: "An OECD request ran past OECD_TIMEOUT_MS, or the call's requests and retries together ran past its upstream budget — 50 seconds, or OECD_TIMEOUT_MS when that is longer.",
      recovery:
        'Retry once — a structure response runs to megabytes and is occasionally slow — and raise OECD_TIMEOUT_MS if it keeps timing out; a value past 50 seconds also needs a client that waits that long for a tool result.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: true,
      when: 'OECD returned a server fault or was unreachable once the retries ran out.',
      recovery:
        'Retry after a short pause; if it keeps failing, check OECD API availability ' +
        'before issuing further queries.',
    },
    {
      reason: 'upstream_redirect',
      code: JsonRpcErrorCode.Forbidden,
      retryable: false,
      when: 'The configured OECD host answered with a redirect, which this server never follows.',
      recovery:
        'Stop retrying and report the server configuration — OECD_BASE_URL must name the https ' +
        'origin that answers directly, and no wait clears a redirect.',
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

    ctx.log.info('Fetching OECD datastructure', { flowRef, ...(key !== undefined ? { key } : {}) });

    const budget = new UpstreamBudget(ctx.signal);
    const asUpstreamFailure = (err: unknown): unknown => {
      const refusal = upstreamRefusal(err);
      return refusal
        ? ctx.fail(refusal.reason, refusal.message, undefined, { cause: err as Error })
        : err;
    };
    const service = getStructureService();
    let dsd: OecdDataStructure;
    try {
      dsd = await service.fetchDataStructure(budget, flowRef, input.version);
    } catch (err) {
      if (err instanceof Error && isDataflowNotFound(err)) {
        throw ctx.fail(
          'dataflow_not_found',
          input.version === undefined ? `Dataflow not found: ${flowRef}` : err.message,
        );
      }
      throw asUpstreamFailure(err);
    }

    if (!dsd.dimensions.length) {
      throw ctx.fail('dataflow_not_found', `Dataflow ${flowRef} returned no dimensions`);
    }

    let normalizedKey = key;
    if (key !== undefined) {
      const checked = normalizeDimensionKey(key, dsd.dimensions.length);
      if (!checked.ok) {
        throw ctx.fail(
          'invalid_key',
          checked.reason === 'too_short'
            ? `Key "${key}" has ${checked.segmentCount} ${checked.segmentCount === 1 ? 'segment' : 'segments'}, but ${flowRef} has ${checked.dimensionCount} dimensions — one segment each, empty for a wildcard`
            : `Key "${key}" has ${checked.segmentCount} segments, but ${flowRef} has ${checked.dimensionCount} dimensions — time is not a key segment; pass time filters via start_period / end_period`,
          undefined,
          literalOptions([key]),
        );
      }
      normalizedKey = checked.key;
    }

    // Best-effort enrichments (editions, last-updated, related dataflows) share
    // one 1.5 s cap; caller-requested key availability runs concurrently on the
    // call's full UpstreamBudget so a slow availability read is not cut at 1.5 s.
    const lookupFlowRef = dsd.canonicalFlowRef ?? flowRef;
    const needsBestEffort =
      dsd.version !== undefined || (dsd.relatedData !== undefined && dsd.relatedData.length > 0);
    const enrichmentBudget = needsBestEffort ? budget.within(1500) : undefined;

    const [editionsOutcome, lastUpdatedOutcome, relatedOutcome, availabilityOutcome]: [
      DataflowVersionsOutcome | undefined,
      DataLastUpdatedOutcome | undefined,
      RelatedDataflowsOutcome | undefined,
      AvailabilityWithCodelistsOutcome | undefined,
    ] = await Promise.all([
      dsd.version !== undefined && enrichmentBudget
        ? service.fetchDataflowVersions(enrichmentBudget, lookupFlowRef, dsd.dataRoot)
        : undefined,
      dsd.version !== undefined && enrichmentBudget
        ? service.fetchDataLastUpdated(enrichmentBudget, lookupFlowRef, dsd.version, dsd.dataRoot)
        : undefined,
      dsd.relatedData !== undefined && dsd.relatedData.length > 0 && enrichmentBudget
        ? service.resolveRelatedDataflows(enrichmentBudget, lookupFlowRef, dsd.relatedData)
        : undefined,
      normalizedKey !== undefined
        ? readAvailabilityWithCodelists(
            budget,
            dsd,
            normalizedKey,
            dsd.dataRoot,
            input.version,
          ).catch((err: unknown) => {
            throw asUpstreamFailure(err);
          })
        : undefined,
    ]);

    const availability =
      availabilityOutcome?.kind === 'read' ? availabilityOutcome.availability : undefined;

    const overflowDimensions: Array<{ count: number; id: string }> = [];
    const dimensions = dsd.dimensions.map((d) => {
      if (!availability) {
        return {
          id: d.id,
          name: d.name,
          position: d.position,
          codelist_ref: d.codelistRef,
        };
      }
      const available = resolveDimensionAvailableCodes(availability, d);
      if (available.length > AVAILABLE_CODES_INLINE_LIMIT) {
        overflowDimensions.push({ id: d.id, count: available.length });
      }
      return {
        id: d.id,
        name: d.name,
        position: d.position,
        codelist_ref: d.codelistRef,
        available_count: available.length,
        ...(available.length <= AVAILABLE_CODES_INLINE_LIMIT
          ? { available_codes: available.map((c) => ({ id: c.id, name: c.name })) }
          : {}),
      };
    });

    const notes: string[] = [];
    if (dsd.archived) notes.push(ARCHIVED_DATAFLOW_NOTICE);
    if (editionsOutcome?.kind === 'failed') {
      notes.push(
        'Published editions could not be read, so earlier editions may exist. Call again to list them.',
      );
    }
    if (lastUpdatedOutcome?.kind === 'failed') {
      notes.push('The data last-updated date could not be read. Call again to check it.');
    }
    if (relatedOutcome?.kind === 'degraded') {
      notes.push('Related dataflow details could not be read. Call again to load them.');
    }
    if (availabilityOutcome?.kind === 'failed') {
      notes.push(
        `Availability could not be read (${availabilityOutcome.failure}), so available_count, available_codes, time_range, and observation_count are omitted.`,
      );
    }
    if (availability && key !== undefined && normalizedKey !== undefined) {
      const dotNotice = dotOnlyKeyNotice(key, dsd.dimensions.length);
      if (dotNotice) notes.push(dotNotice);
      notes.push(...availabilityKeyNotes(availability, dsd, normalizedKey));
      if (overflowDimensions.length > 0) {
        const listed = overflowDimensions.map((d) => `${d.id}: ${d.count}`).join(', ');
        const displayKey = availabilityKey(normalizedKey);
        const versionClause = input.version !== undefined ? ` and version "${input.version}"` : '';
        notes.push(
          `available_codes omitted for dimensions with more than ${AVAILABLE_CODES_INLINE_LIMIT} available codes (${listed}). Call oecd_get_dimension_values with key "${displayKey}"${versionClause} to search or page them.`,
        );
      }
    }
    if (notes.length > 0) ctx.enrich.notice(notes.join(' '));

    const publishedVersions =
      editionsOutcome?.kind === 'read' && editionsOutcome.versions.length > 0
        ? editionsOutcome.versions
        : undefined;
    const dataLastUpdated =
      lastUpdatedOutcome?.kind === 'read' ? lastUpdatedOutcome.lastUpdated : undefined;
    const relatedDataflows =
      relatedOutcome && relatedOutcome.related.length > 0
        ? relatedOutcome.related.map((r) => ({
            flow_ref: r.flowRef,
            ...(r.name !== undefined ? { name: r.name } : {}),
          }))
        : undefined;

    // Build a wildcard key example
    const keyExample = dsd.dimensions.map(() => '').join('.');
    const defaultSelection = dsd.defaultSelection
      ? {
          ...(dsd.defaultSelection.key !== undefined ? { key: dsd.defaultSelection.key } : {}),
          ...(dsd.defaultSelection.startPeriod !== undefined
            ? { start_period: dsd.defaultSelection.startPeriod }
            : {}),
          ...(dsd.defaultSelection.endPeriod !== undefined
            ? { end_period: dsd.defaultSelection.endPeriod }
            : {}),
          ...(dsd.defaultSelection.lastNObservations !== undefined
            ? { last_n_observations: dsd.defaultSelection.lastNObservations }
            : {}),
          ...(dsd.defaultSelection.lastNPeriods !== undefined
            ? { last_n_periods: dsd.defaultSelection.lastNPeriods }
            : {}),
        }
      : undefined;

    ctx.log.info('Datastructure fetched', {
      flowRef,
      dimensionCount: dsd.dimensions.length,
      ...(availabilityOutcome ? { availability: availabilityOutcome.kind } : {}),
    });

    return {
      flow_ref: flowRef,
      ...(dsd.archived ? { archived: true as const } : {}),
      ...(dsd.version === undefined ? {} : { version: dsd.version }),
      ...(dataLastUpdated === undefined ? {} : { data_last_updated: dataLastUpdated }),
      ...(publishedVersions === undefined ? {} : { published_versions: publishedVersions }),
      ...(dsd.name !== undefined ? { name: dsd.name } : {}),
      ...(dsd.description !== undefined ? { description: dsd.description } : {}),
      dimensions,
      time_dimension: dsd.timeDimension
        ? {
            id: dsd.timeDimension.id,
            name: dsd.timeDimension.name,
            position: dsd.timeDimension.position,
          }
        : undefined,
      ...(availability?.timeRange
        ? {
            time_range: {
              start: availability.timeRange.start,
              end: availability.timeRange.end,
            },
          }
        : {}),
      ...(availability?.observationCount !== undefined
        ? { observation_count: availability.observationCount }
        : {}),
      key_example: keyExample,
      ...(defaultSelection !== undefined ? { default_selection: defaultSelection } : {}),
      ...(dsd.conceptLookupFailedFor
        ? { concept_lookup_failed_for: dsd.conceptLookupFailedFor }
        : {}),
      ...(dsd.resources !== undefined ? { resources: dsd.resources } : {}),
      ...(relatedDataflows !== undefined ? { related_dataflows: relatedDataflows } : {}),
      source: 'OECD' as const,
    };
  },

  format: (result) => {
    const hasAvailableCount = result.dimensions.some((d) => d.available_count !== undefined);
    const dimRows = result.dimensions.map((d) =>
      hasAvailableCount
        ? [
            String(d.position),
            d.id,
            d.name,
            d.codelist_ref ?? '—',
            d.available_count === undefined ? '—' : String(d.available_count),
          ]
        : [String(d.position), d.id, d.name, d.codelist_ref ?? '—'],
    );
    if (result.time_dimension) {
      dimRows.push(
        hasAvailableCount
          ? [
              String(result.time_dimension.position),
              `${result.time_dimension.id} (time)`,
              result.time_dimension.name,
              '—',
              '—',
            ]
          : [
              String(result.time_dimension.position),
              `${result.time_dimension.id} (time)`,
              result.time_dimension.name,
              '—',
            ],
      );
    }

    const availableCodeLines = result.dimensions
      .filter((d) => d.available_codes !== undefined)
      .map((d) => {
        const codes = d.available_codes ?? [];
        return codes.length === 0
          ? `- **${escapeMarkdownInline(d.id)}** (0): none`
          : `- **${escapeMarkdownInline(d.id)}** (${codes.length}): ${codes
              .map((c) => `${codeSpan(c.id)} (${escapeMarkdownInline(c.name)})`)
              .join(', ')}`;
      });

    const defaultParts: string[] = [];
    if (result.default_selection) {
      const ds = result.default_selection;
      if (ds.key !== undefined) defaultParts.push(`key=${codeSpan(ds.key)}`);
      if (ds.start_period !== undefined) {
        defaultParts.push(`start_period=${escapeMarkdownInline(ds.start_period)}`);
      }
      if (ds.end_period !== undefined) {
        defaultParts.push(`end_period=${escapeMarkdownInline(ds.end_period)}`);
      }
      if (ds.last_n_observations !== undefined) {
        defaultParts.push(`last_n_observations=${ds.last_n_observations}`);
      }
      if (ds.last_n_periods !== undefined) {
        defaultParts.push(`last_n_periods=${ds.last_n_periods}`);
      }
    }

    const lines = [
      `**Dataflow: ${escapeMarkdownInline(result.flow_ref)}**`,
      ...(result.archived ? ['Status: archived (no longer updated by OECD)'] : []),
      ...(result.version
        ? [
            result.data_last_updated
              ? `Edition: ${result.version} (data last updated: ${escapeMarkdownInline(result.data_last_updated)})`
              : `Edition: ${result.version}`,
          ]
        : result.data_last_updated
          ? [`Data last updated: ${escapeMarkdownInline(result.data_last_updated)}`]
          : []),
      ...(result.published_versions
        ? [`Published editions: ${result.published_versions.join(', ')}`]
        : []),
      ...(result.name ? [`**Name:** ${escapeMarkdownInline(result.name)}`] : []),
      ...(result.time_range
        ? [
            `Time range: ${escapeMarkdownInline(result.time_range.start)} to ${escapeMarkdownInline(result.time_range.end)}`,
          ]
        : []),
      ...(result.observation_count !== undefined
        ? [`Observations: ${result.observation_count}`]
        : []),
      ...(result.description ? ['', formatDataflowDescription(result.description)] : []),
      '',
      formatTable(
        hasAvailableCount
          ? ['Pos', 'Dimension ID', 'Name', 'Codelist', 'Available']
          : ['Pos', 'Dimension ID', 'Name', 'Codelist'],
        dimRows,
      ),
      ...(availableCodeLines.length > 0 ? ['', '**Available codes:**', ...availableCodeLines] : []),
      ...(result.concept_lookup_failed_for
        ? [
            '',
            `Concept-name lookup failed for ${result.concept_lookup_failed_for.map(escapeMarkdownInline).join(', ')}.`,
          ]
        : []),
      '',
      `**Key example (all wildcards):** ${codeSpan(result.key_example || '.')}`,
      ...(defaultParts.length > 0 ? [`**Default selection:** ${defaultParts.join(', ')}`] : []),
      'Replace empty segments with codes from oecd_get_dimension_values.',
      ...(result.resources?.length
        ? [
            '',
            '**Resources:**',
            ...result.resources.map((r) => `- ${markdownLink(r.label, r.url)}`),
          ]
        : []),
      ...(result.related_dataflows?.length
        ? [
            '',
            '**Related dataflows:**',
            ...result.related_dataflows.map((r) =>
              r.name !== undefined
                ? `- ${escapeMarkdownInline(r.flow_ref)} — ${escapeMarkdownInline(r.name)}`
                : `- ${escapeMarkdownInline(r.flow_ref)}`,
            ),
          ]
        : []),
      '',
      `Source: ${result.source}`,
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
