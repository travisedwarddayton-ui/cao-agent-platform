// Proactive token refresher.
//
// Why this exists:
//   - Gmail tokens auto-refresh inside googleapis only when an API call is made
//     with a near-expired access_token. If an account is never polled (e.g. the
//     inbox poller skipped it), its access_token quietly expires and the refresh
//     handler never fires.
//   - Google revokes refresh_tokens after 6 months of inactivity; Microsoft
//     after 90 days. A long-idle account becomes a dead account.
//   - When refresh itself fails (revoked grant, password reset, etc.) we want
//     to detect that BEFORE the user notices missing email — and surface
//     `needsReauth: true` on /api/email/accounts so the UI shows a reconnect
//     badge instead of silently failing.
//
// What this does:
//   - Iterates every email account in MongoDB once on startup (after a delay)
//     and then every REFRESH_INTERVAL_MS thereafter.
//   - For Gmail: calls users.getProfile() — the cheapest authenticated request,
//     which triggers googleapis' built-in refresh-on-401.
//   - For Outlook: calls getValidAccessToken(), which proactively refreshes if
//     within 5 minutes of expiry.
//   - On success: markAccountHealthy.
//   - On failure: markAccountNeedsReauth(error.message).

import { google } from 'googleapis';
import { accountsCol, markAccountHealthy, markAccountNeedsReauth } from '../db/mongo.js';
import type { EmailAccountDoc } from '../db/mongo.js';
import { getAuthenticatedClient, hasToken } from './oauth.js';
import { getValidAccessToken, hasOutlookToken } from './outlook-oauth.js';

const STARTUP_DELAY_MS = 30_000;          // wait 30s after boot before first sweep
const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000; // every 12 hours

let _timer: NodeJS.Timeout | null = null;
let _lastRunAt: Date | null = null;
let _lastResult: { ok: number; reauth: number; error: number } = { ok: 0, reauth: 0, error: 0 };

async function refreshOne(acc: EmailAccountDoc): Promise<'ok' | 'reauth' | 'error'> {
  const isOutlook = acc.provider === 'outlook';
  const tokenPresent = isOutlook
    ? await hasOutlookToken(acc.userId, acc._id)
    : await hasToken(acc.userId, acc._id);

  if (!tokenPresent) {
    await markAccountNeedsReauth(acc._id, 'Token row missing in oauth_tokens — reconnect required');
    return 'reauth';
  }

  try {
    if (isOutlook) {
      // Throws on revoked grant; succeeds either by returning the still-valid
      // access_token or by performing a refresh round-trip.
      await getValidAccessToken(acc.userId, acc._id);
    } else {
      const client = await getAuthenticatedClient(acc.userId, acc._id);
      const gmail = google.gmail({ version: 'v1', auth: client });
      // Cheapest authenticated Gmail call. Triggers googleapis refresh-on-401.
      await gmail.users.getProfile({ userId: 'me' });
    }
    await markAccountHealthy(acc._id);
    return 'ok';
  } catch (err: any) {
    const msg: string = err?.message || String(err);
    const isAuth = /invalid_grant|invalid_credentials|401|403|unauthorized|token.*expired|refresh.*failed|insufficient.*scope|insufficient authentication/i.test(msg);
    if (isAuth) {
      await markAccountNeedsReauth(acc._id, msg);
      return 'reauth';
    }
    // Transient error (network, rate limit, etc.) — don't flip needsReauth.
    console.warn(`[token-refresher] transient error on ${acc._id}: ${msg}`);
    return 'error';
  }
}

async function sweepOnce(): Promise<void> {
  const startedAt = new Date();
  const col = await accountsCol();
  const accounts = await col.find({}).toArray();

  const tally = { ok: 0, reauth: 0, error: 0 };
  // Sequential: refresh load is light, and we'd rather not surge OAuth providers.
  for (const acc of accounts) {
    try {
      const outcome = await refreshOne(acc);
      tally[outcome] += 1;
    } catch (e: any) {
      tally.error += 1;
      console.error(`[token-refresher] unexpected failure on ${acc._id}:`, e?.message || e);
    }
  }

  _lastRunAt = startedAt;
  _lastResult = tally;
  const elapsed = ((Date.now() - startedAt.getTime()) / 1000).toFixed(1);
  console.log(
    `[token-refresher] swept ${accounts.length} accounts in ${elapsed}s — ${tally.ok} ok, ${tally.reauth} need reauth, ${tally.error} transient`,
  );
}

export function startTokenRefresher(): void {
  if (_timer) return;
  console.log(
    `[token-refresher] scheduled (every ${REFRESH_INTERVAL_MS / 60000}m, first run in ${STARTUP_DELAY_MS / 1000}s)`,
  );
  setTimeout(() => { sweepOnce().catch(e => console.error('[token-refresher] startup sweep failed:', e)); }, STARTUP_DELAY_MS);
  _timer = setInterval(() => { sweepOnce().catch(e => console.error('[token-refresher] sweep failed:', e)); }, REFRESH_INTERVAL_MS);
}

export function getTokenRefresherStatus() {
  return {
    intervalMs: REFRESH_INTERVAL_MS,
    lastRunAt: _lastRunAt,
    lastResult: _lastResult,
  };
}

/** Trigger an out-of-band sweep (e.g. for a manual /api/admin/refresh-tokens). */
export async function runTokenRefresherOnce(): Promise<typeof _lastResult> {
  await sweepOnce();
  return _lastResult;
}
