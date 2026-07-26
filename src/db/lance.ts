// LanceDB client for the CAO lakehouse — the reconciliation subsystem's store.
//
// Node has a native LanceDB client (@lancedb/lancedb), so the reconciliation
// stores read and write the SAME on-disk CAO database the Python sidecars serve
// (default /mnt/projects/Deathstar-Lakehouse/lance/CAO). New tables written here
// are auto-exposed to the read-only warehouse MCP tools (list_cao_tables /
// query_cao_warehouse), which enumerate every table in lance/CAO.
//
// ── Why an in-process row lock (withRowLock) ─────────────────────────────────
// LanceDB has NO server-side compare-and-set. Mongo's
// `findOneAndUpdate({ _id, state: from }, …)` is what makes the money-safety
// primitives correct — consumePreview (consume-once), transitionLedger
// (state-machine optimistic concurrency), operatorReject/MarkApproved, and the
// audit pre-write-then-complete. We reproduce that guarantee by serializing the
// read → check-condition → write cycle per (table, id) in one process.
//
// HARD INVARIANT: this is only correct because the `agents` app runs as a
// SINGLE instance (no replicas) and is the SOLE writer of the reconciliation
// tables. The Python query sidecar only READS them (under LanceDB snapshot
// isolation). If the app is ever horizontally scaled, withRowLock must be
// replaced by a real distributed lock — an in-process mutex spanning two
// processes gives no protection.
//
// ── Schema strategy ──────────────────────────────────────────────────────────
// Tables use explicit Arrow schemas: a handful of flat, always-typed columns for
// everything we filter/sort/CAS on, plus a single `payload_json` string column
// holding the full original document (nested arrays, dynamic R365 columns, raw
// Uber payloads). Stores serialize on write and parse on read, so their exported
// TypeScript types are unchanged for callers.

import * as lancedb from '@lancedb/lancedb';
import * as arrow from 'apache-arrow';

export type LanceConnection = lancedb.Connection;
export type LanceTable = lancedb.Table;

// ─── Backend selection ───────────────────────────────────────────────────────

/** The reconciliation store backend. Defaults to `lance`; set RECON_STORE=mongo
 *  to roll back to MongoDB (the collections are left in place for exactly this).
 *  Every reconciliation store module dispatches on this. */
export function reconBackend(): 'lance' | 'mongo' {
  return (process.env.RECON_STORE ?? 'lance') === 'mongo' ? 'mongo' : 'lance';
}

/** True when the reconciliation subsystem should use LanceDB. */
export function useLance(): boolean {
  return reconBackend() === 'lance';
}

// ─── Connection singleton ────────────────────────────────────────────────────

export function lanceDir(): string {
  return process.env.LAKEHOUSE_LANCE_DIR || '/mnt/projects/Deathstar-Lakehouse/lance/CAO';
}

let _conn: Promise<LanceConnection> | null = null;

export async function getLanceConn(): Promise<LanceConnection> {
  if (_conn) return _conn;
  const dir = lanceDir();
  _conn = lancedb
    .connect(dir)
    .then(c => {
      console.log('[lance] Connected to', dir);
      return c;
    });
  // If the connect rejects, clear the cache so a later call can retry.
  _conn.catch(() => {
    _conn = null;
  });
  return _conn;
}

export async function closeLance(): Promise<void> {
  // LanceDB connections are cheap file handles; just drop the singleton so a
  // fresh connect happens next time (used by tests that swap LAKEHOUSE_LANCE_DIR).
  _conn = null;
  _tableCache.clear();
}

// ─── Table registry (memoized ensure-or-create) ──────────────────────────────
//
// Table handles are reused for the app's lifetime. A handle reflects its own
// writes (we are the sole writer), so reads always see prior writes without an
// explicit checkout. Memoizing the ensure promise also prevents two concurrent
// callers from both createEmptyTable()-ing the same missing table.

const _tableCache = new Map<string, Promise<LanceTable>>();

async function ensureTableImpl(name: string, schema: arrow.Schema): Promise<LanceTable> {
  const db = await getLanceConn();
  const names = await db.tableNames();
  if (names.includes(name)) return db.openTable(name);
  try {
    return await db.createEmptyTable(name, schema);
  } catch (err) {
    // Lost a create race with another async caller (or a sidecar): open instead.
    const after = await db.tableNames();
    if (after.includes(name)) return db.openTable(name);
    throw err;
  }
}

/** Ensure a table exists with `schema` and return its (cached) handle. Creates
 *  an empty table on first use. Safe to call on every read/write. */
export function getTable(name: string, schema: arrow.Schema): Promise<LanceTable> {
  let p = _tableCache.get(name);
  if (!p) {
    p = ensureTableImpl(name, schema);
    _tableCache.set(name, p);
    p.catch(() => _tableCache.delete(name));
  }
  return p;
}

/** Open a table only if it already exists; null otherwise. Use for reads that
 *  must not implicitly create the table (rare — getTable is usually fine). */
export async function openTableOrNull(name: string): Promise<LanceTable | null> {
  const db = await getLanceConn();
  const names = await db.tableNames();
  return names.includes(name) ? db.openTable(name) : null;
}

// ─── Keyed in-process mutex — the CAS substrate ──────────────────────────────
//
// Serializes async fns sharing a key so a read→check→write cycle is atomic
// against other cycles on the same row. See the header for the single-writer
// invariant this depends on.

const _chains = new Map<string, Promise<void>>();

export function withRowLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = _chains.get(key) ?? Promise.resolve();
  // Run fn after prev settles regardless of prev's outcome.
  const run = prev.then(() => fn(), () => fn());
  const tail = run.then(() => {}, () => {});
  _chains.set(key, tail);
  // Drop the chain entry once it drains, so the map doesn't grow unbounded.
  tail.finally(() => {
    if (_chains.get(key) === tail) _chains.delete(key);
  });
  return run;
}

// ─── SQL predicate helpers (DataFusion dialect) ──────────────────────────────
//
// LanceDB `where()` takes a SQL string. Ids/locations can contain apostrophes
// (e.g. "Papa's"), so every string literal MUST go through lit(). Single quotes
// are escaped by doubling.

export function lit(value: string | number | boolean): string {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** `col = <lit>` convenience. */
export function eq(col: string, value: string | number | boolean): string {
  return `${col} = ${lit(value)}`;
}

// ─── JSON payload codec ──────────────────────────────────────────────────────

/** Serialize a document to the payload_json column. Dates become ISO strings
 *  via Date.prototype.toJSON, which reviveDates() reverses on read. */
export function packJson(doc: unknown): string {
  return JSON.stringify(doc);
}

/** Parse a payload_json string back to an object. */
export function parseJson<T = any>(s: string | null | undefined): T {
  return (s ? JSON.parse(s) : {}) as T;
}

/** In place, convert the named ISO-string fields back to Date objects. Used by
 *  stores whose exported types declare Date fields. Silently skips missing keys
 *  and already-Date values. */
export function reviveDates<T extends Record<string, any>>(obj: T, keys: readonly string[]): T {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.length > 0) {
      const d = new Date(v);
      if (!Number.isNaN(d.getTime())) (obj as any)[k] = d;
    }
  }
  return obj;
}

/** ISO string for a Date | null (for a nullable timestamp query column). */
export function isoOrNull(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

// ─── Common Arrow field builders ─────────────────────────────────────────────

export const f = {
  str: (name: string, nullable = false) => new arrow.Field(name, new arrow.Utf8(), nullable),
  num: (name: string, nullable = true) => new arrow.Field(name, new arrow.Float64(), nullable),
  bool: (name: string, nullable = false) => new arrow.Field(name, new arrow.Bool(), nullable),
};

export function schema(fields: arrow.Field[]): arrow.Schema {
  return new arrow.Schema(fields);
}

export { arrow };
