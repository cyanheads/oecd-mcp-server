/**
 * @fileoverview oecd_search_datasets — search OECD dataflows by keyword or theme, or list the catalog or an agency's dataflows.
 * @module mcp-server/tools/definitions/search-datasets.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { isArchivedAgency } from '@/services/oecd-http/external-service-root.js';
import { upstreamRefusal } from '@/services/oecd-http/oecd-http.js';
import { UpstreamBudget } from '@/services/oecd-http/upstream-budget.js';
import {
  getStructureService,
  isDataflowNotFound,
  isSafeSdmxId,
} from '@/services/oecd-structure/oecd-structure-service.js';
import type { OecdDataflow, OecdTopic, OecdTopicsIndex } from '@/services/oecd-structure/types.js';
import { applyCountLimit, type CountLimit, countLimitSchema } from '@/utils/count-limit.js';
import { foldText } from '@/utils/fold-text.js';
import { tokenizeSearchQuery, WordStartText } from '@/utils/word-start-text.js';

/**
 * The catalog is searched locally with no upstream page maximum, so the cap holds
 * a page near 1 MB per surface: a result serializes to at most ~444 bytes.
 */
const LIMIT: CountLimit = { cap: 2_000, defaultValue: 20, tool: 'oecd_search_datasets' };

/** Cap for optional best-effort topic enrichment when `topic` is not requested. */
const TOPICS_BEST_EFFORT_BUDGET_MS = 5_000;

/** Cap for best-effort archive lookup on `no_match` when `include_archived` is false. */
const ARCHIVE_BEST_EFFORT_BUDGET_MS = 3_000;

/**
 * Character budget for a returned description. OECD abstracts run to a median of
 * ~840 characters, so nearly every one is cut; 240 completes the opening summary
 * sentence for ~84% of the abstracts published while holding a page of results
 * to roughly 2.4x its description-free size.
 */
const DESCRIPTION_MAX_CHARS = 240;

/** Cut to the budget on a word boundary when one is close enough to the end. */
function truncateDescription(text: string): string {
  if (text.length <= DESCRIPTION_MAX_CHARS) return text;
  const cut = text.slice(0, DESCRIPTION_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(' ');
  const body = lastSpace > DESCRIPTION_MAX_CHARS * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${body.trimEnd()}…`;
}

interface SearchMatch {
  df: OecdDataflow;
  matchedIn?: 'name' | 'description' | 'both';
}

interface RankedNameMatch extends SearchMatch {
  uncovered: number;
}

/**
 * True when the trimmed, lowercased query matches a dataflow's exact ID:
 * full `flow_ref` (`{agencyID},{dsd_id}@{df_id}` or bare `{agencyID},{df_id}`),
 * `{dsd_id}@{df_id}`, or `{df_id}` when `{df_id}` contains `_`.
 */
function matchesDataflowId(df: OecdDataflow, queryLower: string): boolean {
  if (df.flowRef.toLowerCase() === queryLower) return true;
  const rawId = df.flowRef.slice(df.agencyId.length + 1);
  if (rawId.includes('@') && rawId.toLowerCase() === queryLower) return true;
  return df.flowId.includes('_') && df.flowId.toLowerCase() === queryLower;
}

/**
 * Which fields carry every token at a word start, or undefined when some token
 * starts a word in neither. Computes the name's uncovered word count when the
 * name carries every token.
 */
function locateTokens(
  df: OecdDataflow,
  tokens: readonly string[],
): { inName: boolean; inDescription: boolean; uncovered: number } | undefined {
  const name = new WordStartText(df.name);
  const description = df.description ? new WordStartText(df.description) : undefined;
  let inName = true;
  let inDescription = true;
  for (const token of tokens) {
    const nameHit = name.matches(token);
    const descriptionHit = description?.matches(token) ?? false;
    if (!nameHit && !descriptionHit) return;
    inName &&= nameHit;
    inDescription &&= descriptionHit;
  }
  return {
    inName,
    inDescription,
    uncovered: inName ? name.uncoveredWordCount(tokens) : 0,
  };
}

/**
 * Rank keyword matches in three tiers: the name carries every token (ordered by
 * fewest uncovered name words, with catalog order breaking ties); the tokens
 * are split so neither field carries them all (catalog order); the description
 * alone carries every token (catalog order).
 */
function rankKeywordMatches(
  dataflows: readonly OecdDataflow[],
  tokens: readonly string[],
): SearchMatch[] {
  const byName: RankedNameMatch[] = [];
  const split: SearchMatch[] = [];
  const byDescription: SearchMatch[] = [];
  for (const df of dataflows) {
    const found = locateTokens(df, tokens);
    if (!found) continue;
    if (found.inName) {
      byName.push({
        df,
        matchedIn: found.inDescription ? 'both' : 'name',
        uncovered: found.uncovered,
      });
    } else if (found.inDescription) {
      byDescription.push({ df, matchedIn: 'description' });
    } else {
      split.push({ df, matchedIn: 'both' });
    }
  }
  byName.sort((a, b) => a.uncovered - b.uncovered);
  return [...byName, ...split, ...byDescription];
}

/**
 * Filter and rank dataflows for a trimmed query: empty lists all in catalog
 * order; exact dataflow ID matches return in catalog order without `matchedIn`;
 * otherwise word-start token matching runs in three tiers (name-tier ranked by
 * fewest uncovered words, split across name+description, description-only).
 * Archived rows always sort after current rows across every mode.
 */
function matchDataflows(dataflows: readonly OecdDataflow[], trimmedQuery: string): SearchMatch[] {
  if (trimmedQuery.length === 0) {
    const current: SearchMatch[] = [];
    const archived: SearchMatch[] = [];
    for (const df of dataflows) {
      (df.archived ? archived : current).push({ df });
    }
    return [...current, ...archived];
  }

  const queryLower = trimmedQuery.toLowerCase();
  const currentIdMatches: SearchMatch[] = [];
  const archivedIdMatches: SearchMatch[] = [];
  for (const df of dataflows) {
    if (!matchesDataflowId(df, queryLower)) continue;
    (df.archived ? archivedIdMatches : currentIdMatches).push({ df });
  }
  if (currentIdMatches.length > 0 || archivedIdMatches.length > 0) {
    return [...currentIdMatches, ...archivedIdMatches];
  }

  const tokens = tokenizeSearchQuery(trimmedQuery);
  if (tokens.length === 0) return [];

  const current: OecdDataflow[] = [];
  const archived: OecdDataflow[] = [];
  for (const df of dataflows) {
    (df.archived ? archived : current).push(df);
  }
  return [...rankKeywordMatches(current, tokens), ...rankKeywordMatches(archived, tokens)];
}

/** Count how many dataflows in `candidates` match each folded token alone at a word start. */
function countWordMatches(
  candidates: readonly OecdDataflow[],
  uniqueTokens: readonly string[],
): Array<{ word: string; count: number }> {
  const counts = uniqueTokens.map(() => 0);
  for (const df of candidates) {
    const name = new WordStartText(df.name);
    const description = df.description ? new WordStartText(df.description) : undefined;
    for (let i = 0; i < uniqueTokens.length; i++) {
      const token = uniqueTokens[i];
      if (token !== undefined && (name.matches(token) || (description?.matches(token) ?? false))) {
        counts[i] = (counts[i] ?? 0) + 1;
      }
    }
  }
  return uniqueTokens.map((word, i) => ({ word, count: counts[i] ?? 0 }));
}

function isRequestCancelled(err: unknown, signal?: AbortSignal): boolean {
  return (
    Boolean(signal?.aborted) ||
    (err instanceof McpError && err.code === JsonRpcErrorCode.RequestCancelled)
  );
}

function scopeClause(agencyId: string | undefined, topic: string | undefined): string {
  if (agencyId && topic) return ` in agency ${agencyId} and topic "${topic}"`;
  if (agencyId) return ` in agency ${agencyId}`;
  if (topic) return ` in topic "${topic}"`;
  return '';
}

export const oecdSearchDatasets = tool('oecd_search_datasets', {
  description:
    'Search OECD dataflows by keyword, OECD:OECDCS1 topic, or exact dataflow ID, or omit query to list every dataflow in catalog order (optionally scoped to one agency_id or topic). Set include_archived: true to include OECD’s retired archive dataflows (or pass agency_id: "OECD" to search only archived dataflows); archived rows carry archived: true and always rank after current ones. An exact ID query matches flow_ref ({agencyID},{dsd_id}@{df_id} or {agencyID},{df_id}), {dsd_id}@{df_id}, or a {df_id} containing "_" ignoring case. Otherwise each whitespace-separated token must match at the start of a word in folded dataflow names or descriptions (never topic names), with name matches ranked first by fewest uncovered name words. Returns flow_ref identifiers, names, agency IDs, and OECD topics for use with oecd_get_dataset_info.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'Optional keyword, phrase, or exact dataflow ID to search for — e.g. "GDP", "house prices", "TiVA", "DSD_LFS@DF_IALFS_UNE_M", or "DF_IALFS_UNE_M". Omit or leave blank to list every dataflow in catalog order (all agencies, or only agency_id and/or topic when set). When the whole trimmed query matches a dataflow flow_ref ({agencyID},{dsd_id}@{df_id} or {agencyID},{df_id}), its {dsd_id}@{df_id}, or a {df_id} containing "_", ignoring case, those dataflows are returned directly in catalog order. Otherwise every whitespace-separated token must start a word in the name or description (never topic names), ignoring case, accents, curly apostrophes, and dash variants (outer double quotes are stripped, and an internal hyphen between word characters matches either "-" or a space): "price" matches "Prices", "Turkiye" matches "Türkiye", "house-prices" matches "house prices", and "tiva" matches "(TiVA)" but not "activation". A word starts after any character that is not a letter or digit, or at a lowercase-to-uppercase step ("markers" matches "RioMarkers"). A token that opens on such a character, like "&" or "-oecd", matches anywhere it occurs: "&" finds "R&D".',
      ),
    agency_id: z
      .string()
      .optional()
      .describe(
        'Optional agency identifier to restrict the search or listing scope — e.g. "OECD.SDD.NAD" for an active agency, or "OECD" (any letter case) to search or list OECD’s archived dataflows directly regardless of include_archived. Omit query with agency_id to list every dataflow published by that agency. Obtain active agency IDs from oecd_list_agencies.',
      ),
    topic: z
      .string()
      .optional()
      .describe(
        'Optional OECD:OECDCS1 topic path or name to restrict the search or listing scope — e.g. "HEA", "HEA.HEA_STA", or "Health status". Matched after Unicode folding (case-, accent-, and dash-insensitive); blank is treated as unset. Selecting a parent topic recursively includes all descendant subtopics, and a repeated topic name (such as "Pensions") matches all paths sharing it. Combines with query and agency_id; pass an unknown value to receive the full list of top-level OECD topics.',
      ),
    include_archived: z
      .boolean()
      .default(false)
      .describe(
        'Include OECD’s retired archived dataflows (/archive/rest, agency "OECD", no longer updated by OECD) alongside active dataflows. Default false so retired editions and non-English archive copies do not crowd active results. Archived rows carry archived: true and always rank after current dataflows across blank listings, exact ID lookups, and keyword searches. Ignored when agency_id is set to an active non-"OECD" agency; agency_id: "OECD" always reads the archive.',
      ),
    limit: countLimitSchema(LIMIT, 'Maximum number of results to return.'),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based index of the first dataflow to return within the ranked match list (or catalog order when query is omitted, blank, or matched by exact dataflow ID), applied before limit. Page through results past the limit by advancing it; an offset at or past total_matches returns an empty list.',
      ),
  }),
  output: z.object({
    dataflows: z
      .array(
        z
          .object({
            flow_ref: z
              .string()
              .describe(
                'Full flow reference — {agencyID},{dsd_id}@{df_id}, or {agencyID},{df_id} for the few dataflows OECD publishes without a datastructure prefix. Pass through unchanged to oecd_get_dataset_info or oecd_query_dataset.',
              ),
            agency_id: z.string().describe('Publishing agency identifier.'),
            archived: z
              .boolean()
              .optional()
              .describe(
                'True for retired dataflows served from OECD’s archive service (/archive/rest), which OECD no longer updates; omitted (never false) on current dataflows.',
              ),
            name: z.string().describe('Human-readable dataflow name.'),
            description: z
              .string()
              .optional()
              .describe(
                `Plain-text abstract of what the dataset covers, truncated to ${DESCRIPTION_MAX_CHARS} characters. Matching runs against the full abstract, so a term reported in matched_in may sit past the cut. Absent when OECD publishes no description for the dataflow.`,
              ),
            matched_in: z
              .enum(['name', 'description', 'both'])
              .optional()
              .describe(
                'Which field carried every query token at a word start — "name" or "description" when only that one did, "both" when each did on its own or the tokens were split across the two. Absent when query was omitted, blank, or matched by exact dataflow ID.',
              ),
            topics: z
              .array(
                z
                  .object({
                    path: z
                      .string()
                      .describe('Dotted OECD:OECDCS1 category path — e.g. "HEA" or "HEA.HEA_STA".'),
                    name: z
                      .string()
                      .describe('Human-readable OECD topic name — e.g. "Health status".'),
                  })
                  .describe('An OECD:OECDCS1 topic assigned to this dataflow.'),
              )
              .optional()
              .describe(
                'OECD:OECDCS1 topics assigned to this dataflow. Omitted when the dataflow is uncategorized or optional topic metadata was unavailable.',
              ),
          })
          .describe('A matching or listed OECD dataflow entry.'),
      )
      .describe(
        'Dataflows for the requested page, up to the requested limit. When query matches by exact dataflow ID or is omitted or blank, returned in catalog order. Otherwise ranked in three tiers: the name carries every token (ordered by fewest uncovered name words, catalog order breaking ties); the tokens are split across name and description (catalog order); the description alone carries every token (catalog order). Archived rows always follow current rows.',
      ),
    result_count: z
      .number()
      .describe('Number of results returned (may be less than total_matches).'),
    total_matches: z
      .number()
      .describe(
        'Total dataflows matching the query — or total dataflows in the catalog, agency, or topic scope when query is omitted or blank — before applying offset and limit.',
      ),
    offset: z
      .number()
      .describe(
        'Zero-based index of the first returned result within the ranked match list (or catalog order when query is omitted, blank, or matched by exact dataflow ID).',
      ),
    source: z.literal('OECD').describe('Data source attribution — always "OECD".'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when a requested limit was clamped to the per-call maximum, a topic name matched multiple OECD:OECDCS1 paths, topic filtering excluded uncategorized dataflows in scope, or optional topic metadata was temporarily unavailable.',
      ),
    totalCount: z
      .number()
      .optional()
      .describe(
        'Total dataflows available for the search or listing, disclosed when results remain beyond the returned page.',
      ),
  },
  errors: [
    {
      reason: 'no_match',
      code: JsonRpcErrorCode.NotFound,
      when: 'No dataflows matched the search query or topic filter, or the catalog or requested agency published no dataflows.',
      recovery:
        'Use any per-word match counts to drop or respell low- or zero-count words, and move country names or years into oecd_query_dataset keys and periods instead of the search query. Pass include_archived: true when archived matches are reported or to search retired OECD dataflows. Search whole words or the start of a word — a term matches where it starts a word in a name or description, so a fragment from the middle of a word matches nothing — omit query or topic to broaden the scope, or use oecd_list_agencies to discover active agencies.',
    },
    {
      reason: 'topic_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The supplied topic did not match any path or name in the OECD:OECDCS1 category scheme.',
      recovery:
        'Retry with one of the top-level topic paths or names listed in this error, use a dotted subtopic path returned on dataflows, or omit topic to search across all topics.',
    },
    {
      reason: 'agency_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The supplied agency_id does not exist in the OECD SDMX catalog.',
      recovery:
        'Call oecd_list_agencies for valid active agency IDs, pass agency_id: "OECD" to search archived dataflows, ' +
        'or omit agency_id to search the whole catalog.',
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
        "Retry once — the whole-catalog response runs to megabytes and is occasionally slow — and set agency_id to fetch one agency's dataflows if it keeps timing out; raising OECD_TIMEOUT_MS past 50 seconds also needs a client that waits that long for a tool result.",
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
    const agencyId = input.agency_id?.trim() || undefined;
    const trimmedQuery = (input.query ?? '').trim();
    const trimmedTopic = input.topic?.trim() || undefined;
    const isArchiveAgency = agencyId !== undefined && isArchivedAgency(agencyId);
    const includeArchived = input.include_archived;

    ctx.log.info('Searching OECD dataflows', {
      query: input.query,
      agencyId,
      topic: trimmedTopic,
      includeArchived,
      limit: input.limit,
      offset: input.offset,
    });

    if (agencyId && !isSafeSdmxId(agencyId)) {
      throw ctx.fail(
        'agency_not_found',
        `No OECD agency is published under the identifier "${agencyId}"`,
      );
    }

    const service = getStructureService();
    const budget = new UpstreamBudget(ctx.signal);

    const needsPublic = !isArchiveAgency;
    const needsArchive = isArchiveAgency || (includeArchived && agencyId === undefined);
    const needsRequiredTopics = trimmedTopic !== undefined;
    const needsOptionalTopics = !needsRequiredTopics && !isArchiveAgency;

    const cancelRequired = new AbortController();
    const requiredSignal = ctx.signal
      ? AbortSignal.any([ctx.signal, cancelRequired.signal])
      : cancelRequired.signal;
    const requiredBudget = new UpstreamBudget(requiredSignal, budget.remainingMs());
    const topicsBudget = requiredBudget.within(TOPICS_BEST_EFFORT_BUDGET_MS);

    let topicsDegraded = false;

    const publicPromise: Promise<OecdDataflow[]> | undefined = needsPublic
      ? service.fetchDataflows(requiredBudget, agencyId).catch((err: unknown) => {
          cancelRequired.abort();
          throw err;
        })
      : undefined;

    const archivePromise: Promise<OecdDataflow[]> | undefined = needsArchive
      ? service.fetchArchivedDataflows(requiredBudget, 'retry').catch((err: unknown) => {
          cancelRequired.abort();
          throw err;
        })
      : undefined;

    const requiredTopicsPromise: Promise<OecdTopicsIndex> | undefined = needsRequiredTopics
      ? service.fetchTopicsIndex(requiredBudget, 'retry').catch((err: unknown) => {
          cancelRequired.abort();
          throw err;
        })
      : undefined;

    const optionalTopicsPromise: Promise<OecdTopicsIndex | null> = needsOptionalTopics
      ? service.fetchTopicsIndex(topicsBudget, 'once').catch((err: unknown) => {
          if (ctx.signal?.aborted) throw err;
          if (cancelRequired.signal.aborted) return null;
          if (isRequestCancelled(err)) throw err;
          topicsDegraded = true;
          ctx.log.warning('OECD topics unavailable — returning search results without topics', {
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        })
      : Promise.resolve(null);

    const [publicResult, archiveResult, requiredTopicsResult, optionalTopicsResult] =
      await Promise.allSettled([
        publicPromise ?? Promise.resolve<OecdDataflow[]>([]),
        archivePromise ?? Promise.resolve<OecdDataflow[]>([]),
        requiredTopicsPromise ?? Promise.resolve<OecdTopicsIndex | null>(null),
        optionalTopicsPromise,
      ]);

    const failUpstream = (err: unknown): never => {
      const refusal = upstreamRefusal(err);
      if (refusal) {
        throw ctx.fail(refusal.reason, refusal.message, undefined, { cause: err as Error });
      }
      throw err;
    };

    const requiredErrors: Array<{ kind: 'archive' | 'public' | 'topics'; err: unknown }> = [];
    if (publicResult.status === 'rejected') {
      requiredErrors.push({ kind: 'public', err: publicResult.reason });
    }
    if (archiveResult.status === 'rejected') {
      requiredErrors.push({ kind: 'archive', err: archiveResult.reason });
    }
    if (requiredTopicsResult.status === 'rejected') {
      requiredErrors.push({ kind: 'topics', err: requiredTopicsResult.reason });
    }

    if (requiredErrors.length > 0) {
      if (ctx.signal?.aborted) throw requiredErrors[0]?.err;
      const publicNotFound = requiredErrors.find(
        (entry) =>
          entry.kind === 'public' &&
          agencyId !== undefined &&
          !isArchiveAgency &&
          isDataflowNotFound(entry.err as Error),
      );
      if (publicNotFound) {
        throw ctx.fail(
          'agency_not_found',
          `No OECD agency is published under the identifier "${agencyId}"`,
          undefined,
          { cause: publicNotFound.err as Error },
        );
      }
      const rootCause =
        requiredErrors.find(
          (entry) => !(cancelRequired.signal.aborted && isRequestCancelled(entry.err)),
        ) ?? requiredErrors[0];
      failUpstream(rootCause?.err);
    }

    if (optionalTopicsResult.status === 'rejected') {
      failUpstream(optionalTopicsResult.reason);
    }

    const publicFlows = publicResult.status === 'fulfilled' ? publicResult.value : [];
    const archivedFlows = archiveResult.status === 'fulfilled' ? archiveResult.value : [];
    const dataflows: OecdDataflow[] =
      archivedFlows.length === 0
        ? publicFlows
        : publicFlows.length === 0
          ? archivedFlows
          : [...publicFlows, ...archivedFlows];
    const topicsIndex: OecdTopicsIndex | null =
      requiredTopicsResult.status === 'fulfilled' && requiredTopicsResult.value !== null
        ? requiredTopicsResult.value
        : optionalTopicsResult.status === 'fulfilled'
          ? optionalTopicsResult.value
          : null;

    const notes: string[] = [];
    let candidates: readonly OecdDataflow[] = dataflows;
    let uncategorizedCount = 0;

    if (trimmedTopic && topicsIndex) {
      const foldedTopic = foldText(trimmedTopic);
      const byPath = topicsIndex.tree.byFoldedPath.get(foldedTopic);
      const matchedTopics: readonly OecdTopic[] = byPath
        ? [byPath]
        : (topicsIndex.tree.byFoldedName.get(foldedTopic) ?? []);

      if (matchedTopics.length === 0) {
        const topList = topicsIndex.tree.topTopics.map((t) => `${t.path} (${t.name})`).join(', ');
        const suffix = topList ? ` Top-level topics: ${topList}.` : '';
        throw ctx.fail(
          'topic_not_found',
          `No OECD topic matched "${trimmedTopic}".${suffix}`,
          topicsIndex.tree.topTopics.length > 0
            ? { top_topics: topicsIndex.tree.topTopics.map(({ path, name }) => ({ path, name })) }
            : undefined,
        );
      }

      const allowedPaths = new Set<string>();
      for (const topic of matchedTopics) {
        const descendants = topicsIndex.tree.descendantsByPath.get(topic.path);
        if (descendants) {
          for (const path of descendants) allowedPaths.add(path);
        }
      }

      const filtered: OecdDataflow[] = [];
      for (const df of dataflows) {
        const dfTopics = topicsIndex.topicsFor(df);
        if (dfTopics.length === 0) {
          uncategorizedCount++;
          continue;
        }
        if (dfTopics.some((t) => allowedPaths.has(t.path))) {
          filtered.push(df);
        }
      }
      candidates = filtered;

      if (matchedTopics.length > 1) {
        const paths = matchedTopics.map((t) => t.path).join(', ');
        notes.push(
          `Topic "${trimmedTopic}" matches ${matchedTopics.length} paths (${paths}); results include dataflows from all of them.`,
        );
      }
      if (uncategorizedCount > 0) {
        notes.push(
          `${uncategorizedCount} of ${dataflows.length} dataflow${dataflows.length === 1 ? '' : 's'} in this scope ${uncategorizedCount === 1 ? 'has' : 'have'} no OECD topic and ${uncategorizedCount === 1 ? 'is' : 'are'} excluded from topic filtering.`,
        );
      }
    }

    const matches = matchDataflows(candidates, trimmedQuery);

    // Keyed to the raw match count, before offset — an offset past the end is an
    // empty page, not an absent dataset.
    if (matches.length === 0) {
      const scope = scopeClause(agencyId, trimmedTopic);
      const uncategorizedScopeSuffix =
        trimmedTopic !== undefined &&
        candidates.length === 0 &&
        uncategorizedCount > 0 &&
        uncategorizedCount === dataflows.length
          ? ` ${uncategorizedCount} of ${dataflows.length} dataflow${dataflows.length === 1 ? '' : 's'} in this scope ${uncategorizedCount === 1 ? 'has' : 'have'} no OECD topic and ${uncategorizedCount === 1 ? 'is' : 'are'} excluded from topic filtering — omit topic to search ${dataflows.length === 1 ? 'it' : 'them'}.`
          : '';
      if (trimmedQuery.length === 0) {
        const baseMessage = scope
          ? `No dataflows found${scope}`
          : 'No dataflows found in the OECD catalog';
        throw ctx.fail(
          'no_match',
          uncategorizedScopeSuffix ? `${baseMessage}.${uncategorizedScopeSuffix}` : baseMessage,
        );
      }

      const uniqueTokens = [...new Set(tokenizeSearchQuery(trimmedQuery))];
      const wordMatches =
        candidates.length > 0 && uniqueTokens.length >= 2
          ? countWordMatches(candidates, uniqueTokens)
          : undefined;

      let archivedMatchCount = 0;
      if (!includeArchived && !agencyId && !trimmedTopic && uniqueTokens.length > 0) {
        try {
          const archivedCatalog = await service.fetchArchivedDataflows(
            budget.within(ARCHIVE_BEST_EFFORT_BUDGET_MS),
            'once',
          );
          archivedMatchCount = matchDataflows(archivedCatalog, trimmedQuery).length;
        } catch (err) {
          if (isRequestCancelled(err, ctx.signal)) throw err;
          ctx.log.warning('OECD archive lookup failed during no_match check', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const archivedSuffix =
        archivedMatchCount > 0
          ? ` ${archivedMatchCount} archived ${archivedMatchCount === 1 ? 'dataflow matches' : 'dataflows match'} — re-run with include_archived: true to include archived dataflows.`
          : '';

      if (wordMatches || archivedMatchCount > 0) {
        const data = {
          ...(wordMatches ? { word_matches: wordMatches } : {}),
          ...(archivedMatchCount > 0 ? { archived_matches: archivedMatchCount } : {}),
        };
        if (wordMatches) {
          const countsText = wordMatches.map(({ word, count }) => `${word} ${count}`).join(', ');
          const message = `No dataflow holds every word of "${trimmedQuery}"${scope}. Dataflows matching each word alone: ${countsText}.${archivedSuffix}`;
          throw ctx.fail('no_match', message, data);
        }
        throw ctx.fail(
          'no_match',
          `No dataflows matched "${input.query}"${scope}.${archivedSuffix}`,
          data,
        );
      }

      throw ctx.fail(
        'no_match',
        uncategorizedScopeSuffix
          ? `No dataflows matched "${input.query}"${scope}.${uncategorizedScopeSuffix}`
          : `No dataflows matched "${input.query}"${scope}`,
      );
    }

    const limit = applyCountLimit(input.limit, LIMIT, ctx);
    const page = matches.slice(input.offset, input.offset + limit.applied);
    ctx.log.info('Dataflow search complete', {
      totalMatches: matches.length,
      returned: page.length,
      offset: input.offset,
    });

    if (limit.notice) notes.unshift(limit.notice);
    if (topicsDegraded) {
      notes.push(
        'OECD topic metadata was temporarily unavailable; results are returned without topics.',
      );
    }
    if (notes.length > 0) ctx.enrich.notice(notes.join(' '));
    // Disclose the full match count when matches remain beyond the returned page.
    if (input.offset + page.length < matches.length) {
      ctx.enrich.total(matches.length);
    }

    return {
      dataflows: page.map(({ df, matchedIn }) => {
        const topics = topicsIndex?.topicsFor(df);
        return {
          flow_ref: df.flowRef,
          agency_id: df.agencyId,
          ...(df.archived ? { archived: true as const } : {}),
          name: df.name,
          ...(df.description ? { description: truncateDescription(df.description) } : {}),
          ...(matchedIn ? { matched_in: matchedIn } : {}),
          ...(topics && topics.length > 0
            ? { topics: topics.map(({ path, name }) => ({ path, name })) }
            : {}),
        };
      }),
      result_count: page.length,
      total_matches: matches.length,
      offset: input.offset,
      source: 'OECD' as const,
    };
  },

  format: (result) => {
    const lines = [
      `**OECD Dataflow Search** — ${result.result_count} of ${result.total_matches} matches, ` +
        `starting at offset ${result.offset}`,
      '',
      ...result.dataflows.map((df) => {
        const archivedTag = df.archived ? ' [archived]' : '';
        const matchSuffix = df.matched_in ? ` (matched_in: ${df.matched_in})` : '';
        const entry = [
          `- **${escapeMarkdownInline(df.flow_ref)}**${archivedTag}${matchSuffix}`,
          `  ${escapeMarkdownInline(df.name)}`,
          `  Agency: ${escapeMarkdownInline(df.agency_id)}`,
        ];
        if (df.topics && df.topics.length > 0) {
          const rendered = df.topics
            .map((t) => `${escapeMarkdownInline(t.name)} (${escapeMarkdownInline(t.path)})`)
            .join(', ');
          entry.push(`  Topics: ${rendered}`);
        }
        if (df.description) entry.push(`  ${escapeMarkdownInline(df.description)}`);
        return entry.join('\n');
      }),
      '',
      `Source: ${result.source}`,
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
