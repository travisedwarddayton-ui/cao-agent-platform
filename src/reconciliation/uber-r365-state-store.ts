// R365 Playwright storage-state store.
//
// Parallel to uber-uem-state-store.ts. On Cloud Run the filesystem is
// ephemeral — uploading a storage-state file via the UI and dropping it
// on disk would not survive a revision. Instead the upload route persists
// the JSON (one document, _id='current'), and `loadR365StorageState()`
// reads from here when the env vars aren't set.
//
// Storage backend: LanceDB (CAO/bakery_reconciliation_uber_r365_state) by
// default, or MongoDB when RECON_STORE=mongo. All validation/business logic
// lives here; the LanceDB read/write/delete adapter is uber-r365-state-store.lance.ts.
//
// Single-document collection because we have exactly one R365 session at
// a time. If/when we need per-operator sessions we'd switch to
// _id=<operatorId>; for now the single-doc pattern matches the operator
// model (one ops person runs the morning sweep on behalf of the whole
// CAO portfolio).
//
// Security note: this stores a session cookie which is functionally
// equivalent to a logged-in browser. Treat the document the same way
// you'd treat the raw secret — store access is the security boundary.

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';
import type { R365StorageState } from './r365-login.js';
import { R365StorageStateError } from './r365-login.js';
import { useLance } from '../db/lance.js';
import * as L from './uber-r365-state-store.lance.js';

const COLLECTION = 'uber_r365_storage_state';
const SINGLE_DOC_ID = 'current';

export interface R365StorageStateDoc {
  _id:         string;
  json:        R365StorageState;
  cookieCount: number;
  /** ISO timestamp when the operator uploaded the file. */
  savedAt:     string;
  /** Optional: earliest cookie expiry across the cookie set — surfaces
   *  "this session expires soon" in the UI. May be null if all cookies
   *  are session (expires <= 0). */
  earliestExpiry: string | null;
  /** Bookkeeping — surfaces in the status endpoint. */
  domains: string[];
}

async function col(): Promise<Collection<R365StorageStateDoc>> {
  return (await getDb()).collection<R365StorageStateDoc>(COLLECTION);
}

// ─── Backend-dispatched persistence primitives ───────────────────────────────
async function loadDoc(): Promise<R365StorageStateDoc | null> {
  if (useLance()) return L.readDoc();
  return (await col()).findOne({ _id: SINGLE_DOC_ID });
}
async function persistDoc(doc: R365StorageStateDoc): Promise<void> {
  if (useLance()) return L.writeDoc(doc);
  await (await col()).updateOne(
    { _id: SINGLE_DOC_ID },
    { $set: {
      json:           doc.json,
      cookieCount:    doc.cookieCount,
      savedAt:        doc.savedAt,
      earliestExpiry: doc.earliestExpiry,
      domains:        doc.domains,
    } },
    { upsert: true },
  );
}
async function removeDoc(): Promise<void> {
  if (useLance()) return L.deleteDoc();
  await (await col()).deleteOne({ _id: SINGLE_DOC_ID });
}

export interface R365StorageStateStatus {
  configured:     boolean;
  cookieCount:    number | null;
  savedAt:        string | null;
  earliestExpiry: string | null;
  /** Days since saved — 0 today. Helps the UI label "X days ago". */
  ageDays:        number | null;
  /** Source the loader is currently reading from. "mongo" once an upload
   *  has happened; "env" if only the env vars are set; "none" if neither.
   *  Surfaces in the UI banner so the operator knows where the file lives. */
  source:         'mongo' | 'env' | 'none';
  domains:        string[];
}

/** Look at the store + env and report current storage-state availability. The
 *  result is what the setup screen renders against — "configured" is true
 *  whenever ANY source can satisfy `loadR365StorageState()`. */
export async function getR365StorageStateStatus(): Promise<R365StorageStateStatus> {
  let domains: string[]  = [];
  let cookieCount        = 0;
  let savedAt: string | null = null;
  let earliestExpiry: string | null = null;
  let source: 'mongo' | 'env' | 'none' = 'none';

  const doc = await loadDoc();
  if (doc) {
    source         = 'mongo';
    cookieCount    = doc.cookieCount;
    savedAt        = doc.savedAt;
    earliestExpiry = doc.earliestExpiry;
    domains        = doc.domains;
  } else if (process.env.UBER_R365_STORAGE_STATE_PATH || process.env.UBER_R365_STORAGE_STATE_JSON) {
    // Env var is set but we don't probe the file — let the loader handle
    // validation at run-time. Status reports "configured via env" so the
    // UI doesn't show the setup screen on env-only deployments.
    source = 'env';
  }

  const ageDays = savedAt
    ? Math.max(0, Math.floor((Date.now() - new Date(savedAt).getTime()) / 86_400_000))
    : null;

  return {
    configured:     source !== 'none',
    cookieCount:    source === 'mongo' ? cookieCount : null,
    savedAt,
    earliestExpiry,
    ageDays,
    source,
    domains,
  };
}

/** Validate + persist an uploaded Playwright storage state. Throws
 *  R365StorageStateError with the same reasonCodes as `loadR365StorageState()`
 *  so the UI surface and the graph driver fail symmetrically. */
export async function saveR365StorageState(json: unknown): Promise<R365StorageStateStatus> {
  if (!json || typeof json !== 'object' || !Array.isArray((json as any).cookies)) {
    throw new R365StorageStateError('r365_storage_state_malformed',
      'Uploaded file is missing the cookies array (expected Playwright storage-state shape — generated by scripts/login-r365.ts)');
  }
  const state = json as R365StorageState;
  if (state.cookies.length === 0) {
    throw new R365StorageStateError('r365_storage_state_empty',
      'Uploaded storage state has zero cookies — login almost certainly failed during generation. Re-run scripts/login-r365.ts.');
  }
  const hasR365Domain = state.cookies.some(c => /(\.|^)restaurant365\.com$/i.test(c.domain));
  if (!hasR365Domain) {
    throw new R365StorageStateError('r365_storage_state_wrong_domain',
      `Uploaded storage state has no restaurant365.com cookies — wrong file? Cookie domains: ${[...new Set(state.cookies.map(c => c.domain))].slice(0, 5).join(', ')}`);
  }

  // Earliest non-session expiry. Playwright uses `expires: -1` for session-
  // only cookies; those are filtered before the min().
  const expiries = state.cookies.map(c => c.expires).filter(e => typeof e === 'number' && e > 0);
  const earliestExpiry = expiries.length > 0
    ? new Date(Math.min(...expiries) * 1000).toISOString()
    : null;
  const domains = [...new Set(state.cookies.map(c => c.domain))];

  const savedAt = new Date().toISOString();
  await persistDoc({
    _id:            SINGLE_DOC_ID,
    json:           state,
    cookieCount:    state.cookies.length,
    savedAt,
    earliestExpiry,
    domains,
  });

  return {
    configured:     true,
    cookieCount:    state.cookies.length,
    savedAt,
    earliestExpiry,
    ageDays:        0,
    source:         'mongo',
    domains,
  };
}

/** Internal — used by `loadR365StorageState()` to read the persisted state
 *  first. Returns null if no document exists, so the caller can fall back
 *  to env. (Name kept for call-site stability across the Mongo→Lance move.) */
export async function readR365StorageStateFromMongo(): Promise<R365StorageState | null> {
  const doc = await loadDoc();
  return doc?.json ?? null;
}

/** Operator action: forget the saved storage state. Used by the
 *  "disconnect" button. Subsequent reads fall back to env vars (if set)
 *  or fail closed. */
export async function deleteR365StorageState(): Promise<void> {
  await removeDoc();
}
