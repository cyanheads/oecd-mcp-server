/**
 * @fileoverview oecd://dataflow/{agency_id}/{flow_id} resource — dimension metadata for a single dataflow.
 * @module mcp-server/resources/definitions/dataflow.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { upstreamRefusal } from '@/services/oecd-http/oecd-http.js';
import { UpstreamBudget } from '@/services/oecd-http/upstream-budget.js';
import {
  ARCHIVED_DATAFLOW_NOTICE,
  type DataLastUpdatedOutcome,
  formatFlowRef,
  getStructureService,
  isDataflowNotFound,
  parseFlowRef,
  type RelatedDataflowsOutcome,
} from '@/services/oecd-structure/oecd-structure-service.js';
import type { OecdDataStructure } from '@/services/oecd-structure/types.js';

export const oecdDataflowResource = resource('oecd://dataflow/{agency_id}/{flow_id}', {
  name: 'oecd-dataflow',
  description:
    'Dimension metadata for the latest edition of a single OECD dataflow. ' +
    '{flow_id} is the combined {dsd_id}@{df_id} string with @ percent-encoded as %40 in the URI, ' +
    'or the bare {df_id} for dataflows published without a datastructure prefix (including archived OECD dataflows under agency_id OECD). ' +
    'Examples: oecd://dataflow/OECD.SDD.NAD/DSD_NAAG%40DF_NAAG_I, oecd://dataflow/OECD/DF_EO83_OUTLOOK83',
  mimeType: 'application/json',
  params: z.object({
    agency_id: z.string().describe('Agency identifier — e.g. OECD.SDD.NAD.'),
    flow_id: z
      .string()
      .describe(
        'Combined dsd_id@df_id URL-encoded — e.g. DSD_NAAG%40DF_NAAG_I, where @ is percent-encoded ' +
          'as %40 — or a bare df_id such as DF_AEI2024_DASHBOARD.',
      ),
  }),
  output: z.object({
    flow_ref: z.string().describe('Canonical flow reference reconstructed from URI params.'),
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
            id: z.string().describe('Dimension identifier.'),
            name: z
              .string()
              .describe(
                'Concept name for the dimension — e.g. "Reference area" for REF_AREA. Repeats the id when no concept name was resolved.',
              ),
            position: z.number().describe('1-based position in the dot-delimited key.'),
            codelist_ref: z.string().optional().describe('Codelist reference, if any.'),
          })
          .describe('A dataflow dimension with its key position and codelist reference.'),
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
        position: z.number().describe('Position in the key after all regular dimensions.'),
      })
      .optional()
      .describe(
        'Time dimension, if present — used for start_period/end_period filtering in oecd_query_dataset.',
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
        'Dot-delimited key with all segments empty (wildcards). Replace segments with codes from oecd_get_dimension_values.',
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
    notice: z
      .string()
      .optional()
      .describe(
        'Present when the dataflow is archived (no longer updated by OECD) or a best-effort enrichment (data last-updated date or related dataflows) could not be read.',
      ),
    source: z.literal('OECD').describe('Data source attribution — always "OECD".'),
  }),
  /**
   * The same failures oecd_get_dataset_info declares, under the same reasons and
   * codes — the two surfaces resolve the same identifier against the same
   * endpoints, so a client must not have to learn which one it called to read
   * the failure. Only the `invalid_flow_ref` recovery differs: the tool takes
   * one `flow_ref` string, this takes it split across two URI segments, so the
   * hint has to say how to perform that split.
   */
  errors: [
    {
      reason: 'invalid_flow_ref',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The agency_id and flow_id segments do not combine into a flow reference in the {agencyID},{dsd_id}@{df_id} or {agencyID},{df_id} format, or either segment carries a malformed percent-escape.',
      recovery:
        'Take a flow_ref from oecd_search_datasets (search by the dataflow ID if you only lack the agency) and split it on its comma — the part before is the agency_id segment, the part after is the flow_id segment with @ percent-encoded as %40, e.g. oecd://dataflow/OECD.SDD.NAD/DSD_NAAG%40DF_NAAG_I.',
    },
    {
      reason: 'dataflow_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'OECD publishes no dataflow under the flow reference the URI segments name, or the dataflow resolves to no datastructure.',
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
        'Retry once — a structure response runs to megabytes and is occasionally slow — and raise OECD_TIMEOUT_MS if it keeps timing out; a value past 50 seconds also needs a client that waits that long for a result.',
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

  async handler(params, ctx) {
    // Decode both URI segments (%20 spaces, %40 → @ in flow_id). A malformed
    // escape (`%ZZ`, a trailing `%`) reaches here as a URIError, which is the
    // same caller mistake as an unparseable ref and is reported the same way
    // rather than as an unexplained internal fault.
    let decodedAgencyId: string;
    try {
      decodedAgencyId = decodeURIComponent(params.agency_id);
    } catch {
      throw ctx.fail(
        'invalid_flow_ref',
        `agency_id segment "${params.agency_id}" carries a malformed percent-escape`,
      );
    }
    let decodedFlowId: string;
    try {
      decodedFlowId = decodeURIComponent(params.flow_id);
    } catch {
      throw ctx.fail(
        'invalid_flow_ref',
        `flow_id segment "${params.flow_id}" carries a malformed percent-escape`,
      );
    }
    const parts = parseFlowRef(`${decodedAgencyId},${decodedFlowId}`);
    if (!parts) {
      throw ctx.fail(
        'invalid_flow_ref',
        `URI segments "${params.agency_id}" and "${params.flow_id}" do not combine into a flow reference in the expected {agencyID},{dsd_id}@{df_id} or {agencyID},{df_id} format`,
      );
    }
    const flowRef = formatFlowRef(parts);

    ctx.log.info('Fetching dataflow resource', { flowRef });

    const budget = new UpstreamBudget(ctx.signal);
    const service = getStructureService();
    let dsd: OecdDataStructure;
    try {
      dsd = await service.fetchDataStructure(budget, flowRef);
    } catch (err) {
      if (isDataflowNotFound(err as Error)) {
        throw ctx.fail('dataflow_not_found', `Dataflow not found: ${flowRef}`, undefined, {
          cause: err as Error,
        });
      }
      const refusal = upstreamRefusal(err);
      if (refusal) {
        throw ctx.fail(refusal.reason, refusal.message, undefined, { cause: err as Error });
      }
      throw err;
    }

    if (!dsd.dimensions.length) {
      throw ctx.fail('dataflow_not_found', `Dataflow ${flowRef} returned no dimensions`);
    }

    const needsLastUpdated = dsd.version !== undefined;
    const needsRelated = dsd.relatedData !== undefined && dsd.relatedData.length > 0;
    let lastUpdatedOutcome: DataLastUpdatedOutcome | undefined;
    let relatedOutcome: RelatedDataflowsOutcome | undefined;
    if (needsLastUpdated || needsRelated) {
      const enrichmentBudget = budget.within(1500);
      const lookupFlowRef = dsd.canonicalFlowRef ?? flowRef;
      [lastUpdatedOutcome, relatedOutcome] = await Promise.all([
        dsd.version !== undefined
          ? service.fetchDataLastUpdated(enrichmentBudget, lookupFlowRef, dsd.version, dsd.dataRoot)
          : undefined,
        dsd.relatedData !== undefined && dsd.relatedData.length > 0
          ? service.resolveRelatedDataflows(enrichmentBudget, lookupFlowRef, dsd.relatedData)
          : undefined,
      ]);
    }
    const dataLastUpdated =
      lastUpdatedOutcome?.kind === 'read' ? lastUpdatedOutcome.lastUpdated : undefined;
    const relatedDataflows =
      relatedOutcome && relatedOutcome.related.length > 0
        ? relatedOutcome.related.map((r) => ({
            flow_ref: r.flowRef,
            ...(r.name !== undefined ? { name: r.name } : {}),
          }))
        : undefined;
    const notes: string[] = [];
    if (dsd.archived) notes.push(ARCHIVED_DATAFLOW_NOTICE);
    if (lastUpdatedOutcome?.kind === 'failed') {
      notes.push('The data last-updated date could not be read. Read again to check it.');
    }
    if (relatedOutcome?.kind === 'degraded') {
      notes.push('Related dataflow details could not be read. Read again to load them.');
    }
    const notice = notes.length > 0 ? notes.join(' ') : undefined;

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

    return {
      flow_ref: flowRef,
      ...(dsd.archived ? { archived: true as const } : {}),
      ...(dsd.version === undefined ? {} : { version: dsd.version }),
      ...(dataLastUpdated === undefined ? {} : { data_last_updated: dataLastUpdated }),
      ...(dsd.name !== undefined ? { name: dsd.name } : {}),
      ...(dsd.description !== undefined ? { description: dsd.description } : {}),
      dimensions: dsd.dimensions.map((d) => ({
        id: d.id,
        name: d.name,
        position: d.position,
        codelist_ref: d.codelistRef,
      })),
      time_dimension: dsd.timeDimension
        ? {
            id: dsd.timeDimension.id,
            name: dsd.timeDimension.name,
            position: dsd.timeDimension.position,
          }
        : undefined,
      key_example: keyExample,
      ...(defaultSelection !== undefined ? { default_selection: defaultSelection } : {}),
      ...(dsd.conceptLookupFailedFor
        ? { concept_lookup_failed_for: dsd.conceptLookupFailedFor }
        : {}),
      ...(dsd.resources !== undefined ? { resources: dsd.resources } : {}),
      ...(relatedDataflows !== undefined ? { related_dataflows: relatedDataflows } : {}),
      ...(notice !== undefined ? { notice } : {}),
      source: 'OECD' as const,
    };
  },
});
