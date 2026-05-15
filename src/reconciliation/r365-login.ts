// Restaurant365 (R365) auth.
//
// R365 has no programmatic login surface safe to automate — the public
// caobakerycafe.restaurant365.com login flow has anti-bot protection and
// an MFA gate on most accounts. The production-correct approach is
// Playwright `storageState`: an operator logs in manually ONCE via the
// helper script (scripts/login-r365.ts), the resulting cookies are
// persisted, and every subsequent graph run loads them into a fresh
// browser context. Sessions on the R365 cluster appear to last ~14 days;
// renewal is the same one-time login flow.
//
// Two env vars control where the storage state lives:
//
//   UBER_R365_STORAGE_STATE_PATH    — filesystem path. Best for Cloud Run
//                                      when the secret is mounted as a file
//                                      volume.
//   UBER_R365_STORAGE_STATE_JSON    — inline JSON. Best for local dev or
//                                      when the secret is mounted as an env
//                                      var. Larger storage states may exceed
//                                      env-var size limits.
//
// At least one must be set when UBER_RECON_R365_DRIVER=live. The loader
// validates the JSON shape minimally — cookies array must be present and
// non-empty (an expired session is still a "valid" load; expiry is caught
// when the first request hits R365 and gets bounced to the login page).

import { promises as fs } from 'fs';

export interface R365StorageState {
  cookies:       Array<{
    name:     string;
    value:    string;
    domain:   string;
    path:     string;
    expires:  number;
    httpOnly: boolean;
    secure:   boolean;
    sameSite: 'Strict' | 'Lax' | 'None';
  }>;
  origins?: Array<{
    origin:       string;
    localStorage: Array<{ name: string; value: string }>;
  }>;
}

export class R365StorageStateError extends Error {
  constructor(readonly reasonCode: string, message: string) {
    super(message);
    this.name = 'R365StorageStateError';
  }
}

/** Load the R365 Playwright storage state. Resolution order:
 *    1. Mongo — uploaded via the dashboard. Canonical production source.
 *    2. UBER_R365_STORAGE_STATE_JSON env (inline) — local dev / small secret.
 *    3. UBER_R365_STORAGE_STATE_PATH env (file) — file-volume mount on Cloud
 *       Run when secrets exceed env-var size limits.
 *  Throws R365StorageStateError if none is available or the source is
 *  malformed. Does NOT verify that the session is still valid — that's
 *  caught when the first R365 request hits the network. */
export async function loadR365StorageState(): Promise<R365StorageState> {
  // 1. Mongo (operator-uploaded via the dashboard).
  try {
    const { readR365StorageStateFromMongo } = await import('./uber-r365-state-store.js');
    const fromMongo = await readR365StorageStateFromMongo();
    if (fromMongo) return fromMongo;
  } catch (err) {
    // Mongo unavailable at boot — fall through to env. Logged for visibility.
    console.warn(`[r365-login] Mongo storage-state read failed (falling back to env): ${String(err)}`);
  }

  // 2 / 3. Env-var fallbacks.
  const inline = process.env.UBER_R365_STORAGE_STATE_JSON;
  const path   = process.env.UBER_R365_STORAGE_STATE_PATH;

  let raw: string;
  if (inline && inline.trim()) {
    raw = inline;
  } else if (path && path.trim()) {
    try {
      raw = await fs.readFile(path, 'utf8');
    } catch (err: any) {
      throw new R365StorageStateError('r365_storage_state_unreadable',
        `UBER_R365_STORAGE_STATE_PATH=${path} could not be read: ${err?.message ?? err}. Re-generate via: npx tsx scripts/login-r365.ts and upload through the dashboard.`);
    }
  } else {
    throw new R365StorageStateError('r365_storage_state_missing',
      'R365 is not connected. Generate a storage-state JSON via `npx tsx scripts/login-r365.ts` on your laptop, then upload it on the Uber agent screen.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new R365StorageStateError('r365_storage_state_malformed',
      `R365 storage state is not valid JSON: ${err?.message ?? err}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as any).cookies)) {
    throw new R365StorageStateError('r365_storage_state_malformed',
      'R365 storage state is missing the cookies array (expected Playwright storage-state shape)');
  }
  const state = parsed as R365StorageState;
  if (state.cookies.length === 0) {
    throw new R365StorageStateError('r365_storage_state_empty',
      'R365 storage state has zero cookies — login almost certainly failed during generation. Re-run scripts/login-r365.ts.');
  }
  // Light sanity check: R365 cookies live under restaurant365.com.
  const hasR365Domain = state.cookies.some(c => /(\.|^)restaurant365\.com$/i.test(c.domain));
  if (!hasR365Domain) {
    throw new R365StorageStateError('r365_storage_state_wrong_domain',
      `R365 storage state has no restaurant365.com cookies — wrong file? Cookie domains: ${[...new Set(state.cookies.map(c => c.domain))].slice(0, 5).join(', ')}`);
  }
  return state;
}
