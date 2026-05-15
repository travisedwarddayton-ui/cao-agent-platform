// Uber Eats Manager auth.
//
// UEM has no programmatic login surface that's safe to automate (CAPTCHA +
// 2FA gate the username/password form on the merchant dashboard). The
// production-correct approach is Playwright `storageState`: an operator
// logs in manually ONCE via the helper script (scripts/login-uem.ts), the
// resulting cookies are persisted to a JSON file, and every subsequent
// graph run loads that file into a fresh browser context. Sessions
// typically last 30-90 days; renewal is the same one-time login flow.
//
// Two env vars control where the storage state lives:
//
//   UBER_UEM_STORAGE_STATE_PATH    — filesystem path. Best for Cloud Run
//                                     when the secret is mounted as a file
//                                     volume (the standard pattern for
//                                     larger-than-32KB secrets).
//   UBER_UEM_STORAGE_STATE_JSON    — inline JSON. Best for local dev or
//                                     when the secret is mounted as an env
//                                     var. Larger storage states may exceed
//                                     env-var size limits.
//
// At least one must be set when UBER_RECON_UEM_DRIVER=live. The loader
// validates the JSON shape minimally — cookies array must be present and
// non-empty (an expired session is still a "valid" load; expiry is caught
// when the first request hits UEM and gets bounced to the login page).

import { promises as fs } from 'fs';

export interface UemStorageState {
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

export class UemStorageStateError extends Error {
  constructor(readonly reasonCode: string, message: string) {
    super(message);
    this.name = 'UemStorageStateError';
  }
}

/** Load the UEM Playwright storage state from env (path or inline JSON).
 *  Throws UemStorageStateError if neither is set or the file is malformed.
 *  Does NOT verify that the session is still valid — that's caught when
 *  the first UEM request hits the network. */
export async function loadUemStorageState(): Promise<UemStorageState> {
  const inline = process.env.UBER_UEM_STORAGE_STATE_JSON;
  const path   = process.env.UBER_UEM_STORAGE_STATE_PATH;

  let raw: string;
  if (inline && inline.trim()) {
    raw = inline;
  } else if (path && path.trim()) {
    try {
      raw = await fs.readFile(path, 'utf8');
    } catch (err: any) {
      throw new UemStorageStateError('uem_storage_state_unreadable',
        `UBER_UEM_STORAGE_STATE_PATH=${path} could not be read: ${err?.message ?? err}. Re-generate via: npx tsx scripts/login-uem.ts`);
    }
  } else {
    throw new UemStorageStateError('uem_storage_state_missing',
      'UBER_RECON_UEM_DRIVER=live requires either UBER_UEM_STORAGE_STATE_PATH or UBER_UEM_STORAGE_STATE_JSON. Generate the storage state via: npx tsx scripts/login-uem.ts');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new UemStorageStateError('uem_storage_state_malformed',
      `UEM storage state is not valid JSON: ${err?.message ?? err}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as any).cookies)) {
    throw new UemStorageStateError('uem_storage_state_malformed',
      'UEM storage state is missing the cookies array (expected Playwright storage-state shape)');
  }
  const state = parsed as UemStorageState;
  if (state.cookies.length === 0) {
    throw new UemStorageStateError('uem_storage_state_empty',
      'UEM storage state has zero cookies — login almost certainly failed during generation. Re-run scripts/login-uem.ts.');
  }
  // Light sanity check: UEM cookies live under uber.com / ubereats.com.
  const hasUemDomain = state.cookies.some(c => /(\.|^)(ubereats|uber)\.com$/i.test(c.domain));
  if (!hasUemDomain) {
    throw new UemStorageStateError('uem_storage_state_wrong_domain',
      `UEM storage state has no uber.com / ubereats.com cookies — wrong file? Cookie domains: ${[...new Set(state.cookies.map(c => c.domain))].slice(0, 5).join(', ')}`);
  }
  return state;
}

/** Server-boot pre-flight check. Logs a loud warning at startup if the
 *  Uber driver is configured for live mode but the required credentials
 *  are not present in env. Does NOT throw — server should still boot for
 *  the dashboard + agent surfaces. */
export function preflightUberLiveDriverEnv(): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const r365Mode = (process.env.UBER_RECON_R365_DRIVER || 'not-implemented').toLowerCase();
  const uemMode  = (process.env.UBER_RECON_UEM_DRIVER  || 'not-implemented').toLowerCase();

  if (r365Mode === 'live') {
    if (!process.env.R365_USERNAME) errors.push('UBER_RECON_R365_DRIVER=live but R365_USERNAME is not set');
    if (!process.env.R365_PASSWORD) errors.push('UBER_RECON_R365_DRIVER=live but R365_PASSWORD is not set');
  }
  if (uemMode === 'live') {
    if (!process.env.UBER_UEM_STORAGE_STATE_PATH && !process.env.UBER_UEM_STORAGE_STATE_JSON) {
      errors.push('UBER_RECON_UEM_DRIVER=live but neither UBER_UEM_STORAGE_STATE_PATH nor UBER_UEM_STORAGE_STATE_JSON is set');
    }
  }
  if (errors.length > 0) {
    console.warn('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.warn('⚠ Uber reconciliation live-mode pre-flight FAILED:');
    for (const e of errors) console.warn(`   • ${e}`);
    console.warn('   The dashboard and agent will load, but POST /run will refuse');
    console.warn('   with driver_not_configured until these are fixed.');
    console.warn('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  }
  return { ok: errors.length === 0, errors };
}
