/**
 * @fileoverview OECD SDMX-JSON v2 reference metadata (MSD) fetch, decoding,
 * local dimension-key filtering, and topic tallying.
 * @module services/oecd-structure/methodology
 */

import { isArchivedAgency } from '@/services/oecd-http/external-service-root.js';
import { sdmxRecord, sdmxRecords } from '@/services/oecd-http/oecd-http.js';
import type { UpstreamBudget } from '@/services/oecd-http/upstream-budget.js';
import { availabilityKey } from './availability.js';
import { htmlToMarkdown } from './dataflow-description.js';
import { sdmxVersion, versionFromDataflowUrn } from './dataflow-version.js';
import { formatFlowRef, getStructureService, parseFlowRef } from './oecd-structure-service.js';

/** SDMX-JSON v2 media type required by OECD's `/v2/data/dataflow/...?attributes=msd&measures=none` endpoint. */
export const METHODOLOGY_ACCEPT = 'application/vnd.sdmx.data+json;version=2.0';

/** Dimension names that must never become plain-object keys on `appliesTo`. */
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Non-locale metadata fields on an SDMX value object when checking a bare map fallback. */
const VALUE_META_KEYS = new Set([
  'annotations',
  'id',
  'name',
  'names',
  'order',
  'parent',
  'parents',
  'value',
  'values',
]);

/** One dimension coordinate bound by a reference-metadata note. */
export interface MethodologyCoordinate {
  readonly code: string;
  readonly label: string;
}

/** One decoded OECD SDMX reference-metadata note. */
export interface OecdMethodologyNote {
  /** Bound dimensions in ascending `keyPosition` order; empty `{}` for dataset-wide notes. */
  readonly appliesTo: Readonly<Record<string, MethodologyCoordinate>>;
  /** Markdown-formatted note body converted via {@link htmlToMarkdown}. */
  readonly text: string;
  /** MSD attribute identifier — e.g. `QUALITY_ASSMNT`, `STAT_CONC_DEF`, `COMMENT`. */
  readonly topic: string;
  /** Human-readable attribute name — e.g. `Quality management - quality assessment`. */
  readonly topicName: string;
}

/** One topic summary entry computed after `key` filtering and before `topic` filtering. */
export interface OecdMethodologyTopicSummary {
  readonly count: number;
  readonly id: string;
  readonly name: string;
}

/** Decoded reference-metadata payload for a dataflow, stored in `ResponseCache`. */
export interface OecdMethodologyData {
  /** True when OECD answered HTTP 204 No Content (no reference metadata published). */
  readonly noContent: boolean;
  /** Non-empty decoded notes sorted deterministically broadest-scope-first. */
  readonly notes: readonly OecdMethodologyNote[];
  /** Resolved dataflow edition from `structures[0].links`, when present. */
  readonly version?: string | undefined;
}

interface IndexedDimension {
  readonly id: string;
  readonly values: ReadonlyArray<{ readonly id: string; readonly label: string } | null>;
}

interface IndexedAttribute {
  readonly decodedValues: ReadonlyArray<string | undefined>;
  readonly id: string;
  readonly name: string;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Collect candidate strings from a locale map in priority order: `en`, `en-*`, then remaining entries. */
function localeCandidates(map: Record<string, unknown>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const pushKey = (key: string): void => {
    if (seen.has(key) || !Object.hasOwn(map, key)) return;
    seen.add(key);
    const value = map[key];
    if (typeof value === 'string') result.push(value);
  };
  pushKey('en');
  for (const key of Object.keys(map)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('en-') || lower.startsWith('en_')) pushKey(key);
  }
  for (const key of Object.keys(map)) pushKey(key);
  return result;
}

/** Extract a non-empty localized label (`name` / `names`) with English preferred. */
function localizedLabel(rawName: unknown, rawNames: unknown): string | undefined {
  for (const source of [rawName, rawNames]) {
    if (typeof source === 'string') {
      const trimmed = source.trim();
      if (trimmed.length > 0) return trimmed;
    } else if (isPlainRecord(source)) {
      for (const candidate of localeCandidates(source)) {
        const trimmed = candidate.trim();
        if (trimmed.length > 0) return trimmed;
      }
    }
  }
  return;
}

/** Convert a plain string or locale map to non-empty Markdown via {@link htmlToMarkdown}. */
function markdownFromSource(source: unknown): string | undefined {
  if (typeof source === 'string') {
    const md = htmlToMarkdown(source);
    return md.length > 0 ? md : undefined;
  }
  if (isPlainRecord(source)) {
    for (const candidate of localeCandidates(source)) {
      const md = htmlToMarkdown(candidate);
      if (md.length > 0) return md;
    }
  }
  return;
}

/**
 * Extract Markdown text from one SDMX-JSON v2 MSD attribute value.
 * Prefers `en` (then `en-*`, then remaining locales) and falls through when a
 * locale carries empty markup such as `<br/>` so another populated locale is
 * preserved rather than dropped. Returns `undefined` when every candidate is blank.
 */
function extractNoteMarkdown(entry: unknown): string | undefined {
  if (typeof entry === 'string') return markdownFromSource(entry);
  if (!isPlainRecord(entry)) return;

  for (const source of [entry.value, entry.values, entry.name, entry.names]) {
    const md = markdownFromSource(source);
    if (md !== undefined) return md;
  }

  // Fallback for a bare localized map (`{ en: "...", fr: "..." }`) with no `value` wrapper.
  if (!Object.keys(entry).some((key) => VALUE_META_KEYS.has(key))) {
    return markdownFromSource(entry);
  }
  return;
}

/** Index SDMX-JSON v2 dimensions across `dataSet`, `series`, and `observation` by `keyPosition`. */
function indexMethodologyDimensions(
  dimsMeta: Record<string, unknown> | undefined,
): Map<number, IndexedDimension> {
  const byPosition = new Map<number, IndexedDimension>();
  if (!dimsMeta) return byPosition;
  let fallbackPosition = 0;
  for (const level of ['dataSet', 'series', 'observation'] as const) {
    const rawLevel = dimsMeta[level];
    if (rawLevel === undefined) continue;
    for (const dim of sdmxRecords(rawLevel, `dimensions.${level}`)) {
      const id = typeof dim.id === 'string' ? dim.id.trim() : '';
      const keyPosition = typeof dim.keyPosition === 'number' ? dim.keyPosition : fallbackPosition;
      fallbackPosition += 1;
      const rawValues = Array.isArray(dim.values) ? dim.values : [];
      const values = rawValues.map((raw) => {
        if (!isPlainRecord(raw) || typeof raw.id !== 'string' || !raw.id) return null;
        return { id: raw.id, label: localizedLabel(raw.name, raw.names) ?? raw.id };
      });
      byPosition.set(keyPosition, { id, values });
    }
  }
  return byPosition;
}

/** Index one attribute level and pre-decode each unique attribute value once. */
function indexMethodologyAttributes(raw: unknown, field: string): IndexedAttribute[] {
  if (raw === undefined) return [];
  return sdmxRecords(raw, field).map((attr) => {
    const id = typeof attr.id === 'string' ? attr.id.trim() : '';
    const name = localizedLabel(attr.name, attr.names) ?? id;
    const rawValues = Array.isArray(attr.values) ? attr.values : [];
    const decodedValues = rawValues.map(extractNoteMarkdown);
    return { decodedValues, id, name };
  });
}

/** Precompute a stable ordinal sort key for a note's bound dimension codes. */
function appliesToSortKey(appliesTo: Readonly<Record<string, MethodologyCoordinate>>): string {
  return Object.entries(appliesTo)
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([dim, coord]) => `${dim}\0${coord.code}`)
    .join('\u0001');
}

/**
 * Decode an OECD SDMX-JSON v2 reference-metadata response (or `undefined` for
 * HTTP 204 No Content) into deterministically sorted {@link OecdMethodologyNote}
 * records. Throws `TypeError` on malformed SDMX shapes so `decodeUpstream`
 * classifies them as `upstream_unreadable`.
 */
export function decodeMethodology(
  payload: unknown,
  flowRef: string,
  requestedVersion?: string,
): OecdMethodologyData {
  if (payload === undefined) {
    return { noContent: true, notes: [] };
  }

  const dataRoot = sdmxRecord(sdmxRecord(payload, 'response').data, 'data');
  const dataSets = sdmxRecords(dataRoot.dataSets, 'dataSets');
  const structures = sdmxRecords(dataRoot.structures, 'structures');
  const [dataSet] = dataSets;
  const [structure] = structures;

  let resolvedVersion: string | undefined;
  if (Array.isArray(structure?.links)) {
    for (const link of structure.links) {
      resolvedVersion = versionFromDataflowUrn(link?.urn, flowRef);
      if (resolvedVersion !== undefined) break;
    }
  }
  if (
    requestedVersion !== undefined &&
    resolvedVersion !== undefined &&
    requestedVersion !== resolvedVersion
  ) {
    throw new TypeError('The methodology response identifies a different dataflow edition');
  }
  const version = resolvedVersion ?? requestedVersion;
  if (!dataSet || !structure) {
    return {
      noContent: false,
      notes: [],
      ...(version === undefined ? {} : { version }),
    };
  }

  const dimsMeta =
    structure.dimensions === undefined ? undefined : sdmxRecord(structure.dimensions, 'dimensions');
  const dimByPosition = indexMethodologyDimensions(dimsMeta);

  const attrsMeta =
    structure.attributes === undefined ? undefined : sdmxRecord(structure.attributes, 'attributes');
  const dataSetAttrs = indexMethodologyAttributes(attrsMeta?.dataSet, 'attributes.dataSet');
  const groupAttrs = indexMethodologyAttributes(
    attrsMeta?.dimensionGroup,
    'attributes.dimensionGroup',
  );

  const decoded: Array<{
    readonly codesKey: string;
    readonly note: OecdMethodologyNote;
    readonly scopeSize: number;
  }> = [];

  // Dataset-level MSD attributes (always dataset-wide: appliesTo = {}).
  if (dataSet.attributes !== undefined) {
    if (!Array.isArray(dataSet.attributes)) {
      throw new TypeError('Expected SDMX dataSet.attributes array');
    }
    const datasetWide: Readonly<Record<string, MethodologyCoordinate>> = {};
    for (let i = 0; i < dataSetAttrs.length; i++) {
      const valIdx = dataSet.attributes[i];
      if (typeof valIdx !== 'number') continue;
      const attr = dataSetAttrs[i];
      if (!attr?.id) continue;
      const text = attr.decodedValues[valIdx];
      if (text === undefined) continue;
      decoded.push({
        codesKey: '',
        note: { appliesTo: datasetWide, text, topic: attr.id, topicName: attr.name },
        scopeSize: 0,
      });
    }
  }

  // Dimension-group MSD attributes (keys span keyPosition order with `~` for open dims).
  if (dataSet.dimensionGroupAttributes !== undefined) {
    const groups = sdmxRecord(dataSet.dimensionGroupAttributes, 'dimensionGroupAttributes');
    for (const [rawKey, rawValues] of Object.entries(groups)) {
      if (!Array.isArray(rawValues)) {
        throw new TypeError('Expected SDMX dimensionGroupAttributes array');
      }
      // Entries may hold trailing annotation indexes past `groupAttrs.length`; read only attributes.
      const resolvedNotes: Array<{ readonly attr: IndexedAttribute; readonly text: string }> = [];
      for (let i = 0; i < groupAttrs.length; i++) {
        const valIdx = rawValues[i];
        if (typeof valIdx !== 'number') continue;
        const attr = groupAttrs[i];
        if (!attr?.id) continue;
        const text = attr.decodedValues[valIdx];
        if (text === undefined) continue;
        resolvedNotes.push({ attr, text });
      }
      if (resolvedNotes.length === 0) continue;

      const parts = rawKey.split(':');
      const appliesTo: Record<string, MethodologyCoordinate> = {};
      let scopeSize = 0;
      for (let pos = 0; pos < parts.length; pos++) {
        const part = parts[pos];
        if (part === undefined || part === '' || part === '~') continue;
        if (!/^\d+$/.test(part)) {
          throw new TypeError(`Invalid SDMX dimensionGroupAttributes key segment: ${part}`);
        }
        const dim = dimByPosition.get(pos);
        const val = dim?.values[Number(part)];
        if (!dim?.id || !val) {
          throw new TypeError(
            `Unresolvable SDMX dimensionGroupAttributes coordinate at position ${pos}`,
          );
        }
        if (UNSAFE_OBJECT_KEYS.has(dim.id)) continue;
        appliesTo[dim.id] = { code: val.id, label: val.label };
        scopeSize += 1;
      }

      const codesKey = appliesToSortKey(appliesTo);
      for (const { attr, text } of resolvedNotes) {
        decoded.push({
          codesKey,
          note: { appliesTo, text, topic: attr.id, topicName: attr.name },
          scopeSize,
        });
      }
    }
  }

  decoded.sort(
    (a, b) =>
      a.scopeSize - b.scopeSize ||
      compareStrings(a.note.topic, b.note.topic) ||
      compareStrings(a.codesKey, b.codesKey) ||
      compareStrings(a.note.text, b.note.text),
  );

  return {
    noContent: false,
    notes: decoded.map((entry) => entry.note),
    ...(version === undefined ? {} : { version }),
  };
}

/**
 * Fetch and decode a dataflow's SDMX-JSON v2 reference metadata through the
 * structure service's `ResponseCache` (keyed by media type + URL).
 *
 * `dataRoot` must be a validated root returned by `fetchQueryStructure`.
 */
export function fetchMethodology(
  budget: UpstreamBudget,
  flowRef: string,
  dataRoot: string,
  version?: string,
): Promise<OecdMethodologyData> {
  const parts = parseFlowRef(flowRef);
  if (!parts) {
    return Promise.reject(new Error(`Invalid flow_ref format: ${flowRef}`));
  }
  if (version !== undefined && sdmxVersion(version) === undefined) {
    return Promise.reject(new Error(`Invalid dataflow version: ${version}`));
  }
  const normalizedFlowRef = formatFlowRef(parts);
  const requestAgency = isArchivedAgency(parts.agencyId) ? 'OECD' : parts.agencyId;
  const flowId = parts.dsdId ? `${parts.dsdId}@${parts.dfId}` : parts.dfId;
  const versionSegment = version ?? '~';
  const url = `${dataRoot}/v2/data/dataflow/${requestAgency}/${encodeURIComponent(flowId)}/${versionSegment}/*?attributes=msd&measures=none`;

  return getStructureService().readStructure(budget, {
    accept: METHODOLOGY_ACCEPT,
    allowNoContent: true,
    attempts: 'retry',
    decode: (payload) => decodeMethodology(payload, normalizedFlowRef, version),
    failureMessage: `Failed to fetch OECD methodology notes for ${normalizedFlowRef}`,
    url,
  });
}

/**
 * Filter decoded methodology notes against a normalized `oecd_query_dataset`
 * key. A note matches when, for every pinned (non-empty) key segment, either
 * the note leaves that dimension open or its bound code matches one of the
 * segment's `+`-separated codes case-insensitively.
 */
export function filterMethodologyNotes(
  notes: readonly OecdMethodologyNote[],
  normalizedKey: string | undefined,
  dimensionIds: readonly string[],
): OecdMethodologyNote[] {
  if (normalizedKey === undefined || availabilityKey(normalizedKey) === 'all') {
    return [...notes];
  }

  const constraints: Array<readonly [string, ReadonlySet<string>]> = [];
  const segments = normalizedKey.split('.');
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const dimensionId = dimensionIds[i];
    if (!segment || !dimensionId) continue;
    const allowed = new Set<string>();
    for (const rawCode of segment.split('+')) {
      if (!rawCode) continue;
      let decoded: string;
      try {
        decoded = decodeURIComponent(rawCode);
      } catch {
        decoded = rawCode;
      }
      allowed.add(decoded.toLowerCase());
    }
    if (allowed.size > 0) constraints.push([dimensionId, allowed]);
  }

  if (constraints.length === 0) return [...notes];

  return notes.filter((note) =>
    constraints.every(([dimId, allowed]) => {
      if (!Object.hasOwn(note.appliesTo, dimId)) return true;
      const coord = note.appliesTo[dimId];
      return coord === undefined || allowed.has(coord.code.toLowerCase());
    }),
  );
}

/**
 * Tally methodology notes by topic ID, ordered by count descending then ID ascending.
 */
export function summarizeMethodologyTopics(
  notes: readonly OecdMethodologyNote[],
): OecdMethodologyTopicSummary[] {
  const counts = new Map<string, { count: number; id: string; name: string }>();
  for (const note of notes) {
    const existing = counts.get(note.topic);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(note.topic, { count: 1, id: note.topic, name: note.topicName });
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || compareStrings(a.id, b.id));
}
