/**
 * @fileoverview Module-level DataCanvas accessor and bounded tenant-scoped
 * provenance store for staged OECD tables — wired from createApp setup().
 * @module services/canvas-accessor/canvas-accessor
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  CanvasIdSchema,
  type CanvasInstance,
  type DataCanvas,
} from '@cyanheads/mcp-ts-core/canvas';

/**
 * Canvas ID input schema that trims surrounding whitespace before validating
 * the 10-character identifier pattern, while preserving the advertised
 * `{ type: "string", pattern: "^[A-Za-z0-9_-]{10}$" }` JSON Schema.
 */
export const trimmedCanvasIdSchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim() : v),
  CanvasIdSchema,
);

/** Query parameters that produced a staged DataCanvas table, mirroring oecd_query_dataset's echo. */
export interface StagedTableQuery {
  readonly end_period?: string | undefined;
  readonly flow_ref: string;
  readonly key: string;
  readonly last_n_observations?: number | undefined;
  readonly start_period?: string | undefined;
  readonly version?: string | undefined;
}

/** Minimal context surface needed to scope provenance to a tenant. */
export interface CanvasProvenanceContext {
  readonly tenantId?: string | undefined;
}

/** Minimal canvas handle surface read for provenance tracking (also accepts lightweight mocks). */
export interface CanvasInstanceMeta {
  readonly canvasId: CanvasInstance['canvasId'];
  readonly expiresAt?: string | undefined;
  readonly tenantId?: string | undefined;
}

interface CanvasProvenanceEntry {
  expiresAtMs: number | undefined;
  tables: Map<string, StagedTableQuery>;
}

let _canvas: DataCanvas | undefined;

/**
 * Per-tenant LRU provenance index: `tenantId -> (canvasId -> entry)`.
 * Map insertion order tracks recency (LRU head first, MRU tail last).
 */
const provenanceByTenant = new Map<string, Map<string, CanvasProvenanceEntry>>();

function parseExpiresAtMs(expiresAt: string | undefined): number | undefined {
  if (typeof expiresAt !== 'string') return undefined;
  const ms = Date.parse(expiresAt);
  return Number.isFinite(ms) ? ms : undefined;
}

function resolveTenantId(
  instance: CanvasInstanceMeta,
  ctx: CanvasProvenanceContext,
): string | undefined {
  const tenantId = instance.tenantId ?? ctx.tenantId;
  return tenantId && tenantId.length > 0 ? tenantId : undefined;
}

function pruneExpiredEntries(nowMs: number): void {
  for (const [tenantId, tenantMap] of provenanceByTenant) {
    for (const [canvasId, entry] of tenantMap) {
      if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= nowMs) {
        tenantMap.delete(canvasId);
      }
    }
    if (tenantMap.size === 0) provenanceByTenant.delete(tenantId);
  }
}

function normalizeStagedQuery(query: StagedTableQuery): StagedTableQuery {
  return {
    flow_ref: query.flow_ref,
    ...(query.version !== undefined ? { version: query.version } : {}),
    key: query.key,
    ...(query.start_period !== undefined ? { start_period: query.start_period } : {}),
    ...(query.end_period !== undefined ? { end_period: query.end_period } : {}),
    ...(query.last_n_observations !== undefined
      ? { last_n_observations: query.last_n_observations }
      : {}),
  };
}

function touchEntry(
  tenantMap: Map<string, CanvasProvenanceEntry>,
  canvasId: string,
  entry: CanvasProvenanceEntry,
  expiresAt: string | undefined,
): void {
  const parsed = parseExpiresAtMs(expiresAt);
  if (parsed !== undefined) entry.expiresAtMs = parsed;
  tenantMap.delete(canvasId);
  tenantMap.set(canvasId, entry);
}

/** Set the canvas instance from the setup() callback and reset stored provenance. */
export const setCanvas = (c: DataCanvas | undefined): void => {
  _canvas = c;
  provenanceByTenant.clear();
};

/** Get the canvas instance. Returns undefined when CANVAS_PROVIDER_TYPE is not duckdb. */
export const getCanvas = (): DataCanvas | undefined => _canvas;

/**
 * Record query provenance for a staged table after `registerTable()` succeeds.
 * Prunes expired entries across tenants and trims the tenant's LRU map to the
 * live canvas count reported by `canvas.countForTenant(ctx)` when available.
 */
export function recordStagedTableQuery(
  instance: CanvasInstanceMeta,
  tableName: string,
  query: StagedTableQuery,
  ctx: CanvasProvenanceContext,
  canvas?: DataCanvas,
): void {
  const tenantId = resolveTenantId(instance, ctx);
  if (!tenantId) return;

  pruneExpiredEntries(Date.now());

  let tenantMap = provenanceByTenant.get(tenantId);
  if (!tenantMap) {
    tenantMap = new Map();
    provenanceByTenant.set(tenantId, tenantMap);
  }

  const existing = tenantMap.get(instance.canvasId);
  const entry: CanvasProvenanceEntry = existing ?? {
    expiresAtMs: parseExpiresAtMs(instance.expiresAt),
    tables: new Map(),
  };
  entry.tables.set(tableName, normalizeStagedQuery(query));
  touchEntry(tenantMap, instance.canvasId, entry, instance.expiresAt);

  if (canvas && typeof canvas.countForTenant === 'function') {
    const liveCount = canvas.countForTenant(ctx as Parameters<DataCanvas['countForTenant']>[0]);
    while (tenantMap.size > liveCount) {
      const oldest = tenantMap.keys().next().value;
      if (oldest === undefined || oldest === instance.canvasId) break;
      tenantMap.delete(oldest);
    }
  }
}

/** Update stored expiry and LRU position for a canvas that already holds provenance. */
export function touchCanvasProvenance(
  instance: CanvasInstanceMeta,
  ctx: CanvasProvenanceContext,
): void {
  const tenantId = resolveTenantId(instance, ctx);
  if (!tenantId) return;
  const tenantMap = provenanceByTenant.get(tenantId);
  if (!tenantMap) return;
  const entry = tenantMap.get(instance.canvasId);
  if (!entry) return;
  touchEntry(tenantMap, instance.canvasId, entry, instance.expiresAt);
}

/**
 * Snapshot stored table provenance for a canvas before calling `instance.describe()`
 * so concurrent table registrations committing mid-listing are never pruned.
 */
export function snapshotCanvasProvenance(
  instance: CanvasInstanceMeta,
  ctx: CanvasProvenanceContext,
): ReadonlyMap<string, StagedTableQuery> {
  const tenantId = resolveTenantId(instance, ctx);
  if (!tenantId) return new Map();
  const entry = provenanceByTenant.get(tenantId)?.get(instance.canvasId);
  return entry ? new Map(entry.tables) : new Map();
}

/**
 * Reconcile a pre-describe provenance snapshot against the tables returned by
 * `instance.describe()`: touches the canvas's expiry/LRU, prunes only snapshot
 * keys absent from `liveTableNames`, and returns the query map for `liveTableNames`.
 */
export function reconcileCanvasProvenance(
  instance: CanvasInstanceMeta,
  ctx: CanvasProvenanceContext,
  snapshot: ReadonlyMap<string, StagedTableQuery>,
  liveTableNames: ReadonlySet<string>,
): ReadonlyMap<string, StagedTableQuery> {
  const tenantId = resolveTenantId(instance, ctx);
  const resolved = new Map<string, StagedTableQuery>();
  if (!tenantId) return resolved;

  const tenantMap = provenanceByTenant.get(tenantId);
  const entry = tenantMap?.get(instance.canvasId);

  for (const name of liveTableNames) {
    const query = entry?.tables.get(name) ?? snapshot.get(name);
    if (query !== undefined) resolved.set(name, query);
  }

  if (tenantMap && entry) {
    for (const key of snapshot.keys()) {
      if (!liveTableNames.has(key)) entry.tables.delete(key);
    }
    if (entry.tables.size === 0) {
      tenantMap.delete(instance.canvasId);
      if (tenantMap.size === 0) provenanceByTenant.delete(tenantId);
    } else {
      touchEntry(tenantMap, instance.canvasId, entry, instance.expiresAt);
    }
  }

  return resolved;
}

/** Delete one table's provenance after `instance.drop()`, touching the canvas if siblings remain. */
export function deleteStagedTableQuery(
  instance: CanvasInstanceMeta,
  tableName: string,
  ctx: CanvasProvenanceContext,
): void {
  const tenantId = resolveTenantId(instance, ctx);
  if (!tenantId) return;
  const tenantMap = provenanceByTenant.get(tenantId);
  if (!tenantMap) return;
  const entry = tenantMap.get(instance.canvasId);
  if (!entry) return;

  entry.tables.delete(tableName);
  if (entry.tables.size === 0) {
    tenantMap.delete(instance.canvasId);
    if (tenantMap.size === 0) provenanceByTenant.delete(tenantId);
  } else {
    touchEntry(tenantMap, instance.canvasId, entry, instance.expiresAt);
  }
}

/** Clear stored provenance for `(tenantId, canvasId)` after `canvas_not_found`. */
export function clearCanvasProvenance(tenantId: string | undefined, canvasId: string): void {
  if (!tenantId) return;
  const tenantMap = provenanceByTenant.get(tenantId);
  if (!tenantMap) return;
  tenantMap.delete(canvasId);
  if (tenantMap.size === 0) provenanceByTenant.delete(tenantId);
}
