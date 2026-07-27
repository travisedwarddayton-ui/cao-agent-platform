// Incremental Gmail -> lakehouse `sportsbook_emails` (the gmail ledger) sync.
//
// Fetches RECENT ATH deposit emails and POSTs them to the :8140 sidecar, which
// INSERT-ONLY merges them into sportsbook_emails on message_id — so reconciled
// rows are never clobbered and overlapping windows are safe (idempotent). No
// Mongo in the deposit-data path: Gmail -> lakehouse directly.
//
// Runs inside the agents container (has the OAuth client + compiled parser) on a
// 3-minute host cron via `docker exec`. One-shot: list -> batch-fetch metadata ->
// parse -> post -> print a JSON summary. Adapted from the 2026 backfill.
//
//   node /app/tokens/gmail_ledger_sync.mjs          # window = newer_than:2d
//   GMAIL_LEDGER_WINDOW='after:2026/07/26' node ... # explicit backfill window
import { getAuthenticatedClient } from '/app/dist/email/oauth.js';
import { parseDepositEmail } from '/app/dist/winin/parser.js';
import { routeDepositEmail } from '/app/dist/winin/source-router.js';
import { google } from 'googleapis';

const WINDOW  = process.env.GMAIL_LEDGER_WINDOW || 'newer_than:2d';
const Q       = `from:evertecinc.com subject:("te pagó" OR "paid you") ${WINDOW}`;
const SIDECAR = process.env.SPORTSBOOK_ANALYTICS_URL || 'http://172.22.0.1:8140';
const TOKEN   = process.env.SPORTSBOOK_ANALYTICS_TOKEN || '';
const BATCH = 25, PACE = 300;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const auth = await getAuthenticatedClient('115099563998956967825', 'accounting-at-wininpr-com');
const gmail = google.gmail({ version: 'v1', auth });

const ids = []; let pt;
do {
  const l = await gmail.users.messages.list({ userId: 'me', q: Q, maxResults: 500, pageToken: pt });
  (l.data.messages || []).forEach(m => ids.push(m.id));
  pt = l.data.nextPageToken;
} while (pt);
process.stderr.write(`[gmail-ledger-sync] listed ${ids.length} (q=${WINDOW})\n`);
if (!ids.length) { console.log(JSON.stringify({ listed: 0, built: 0, inserted: 0 })); process.exit(0); }

function extractJson(part) {
  const i = part.indexOf('{'); if (i < 0) return null;
  let d = 0;
  for (let j = i; j < part.length; j++) {
    if (part[j] === '{') d++;
    else if (part[j] === '}') { if (--d === 0) { try { return JSON.parse(part.slice(i, j + 1)); } catch { return null; } } }
  }
  return null;
}
async function batchGet(chunk) {
  const at = (await auth.getAccessToken()).token, B = 'winin_b';
  let body = '';
  for (const id of chunk) body += `--${B}\r\nContent-Type: application/http\r\n\r\nGET /gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date\r\n\r\n`;
  body += `--${B}--`;
  const r = await fetch('https://gmail.googleapis.com/batch/gmail/v1', {
    method: 'POST',
    headers: { Authorization: `Bearer ${at}`, 'Content-Type': `multipart/mixed; boundary=${B}` },
    body,
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const ct = r.headers.get('content-type') || '', mb = ct.match(/boundary=([^;]+)/), rb = mb ? mb[1].replace(/"/g, '') : B;
  return (await r.text()).split('--' + rb).map(extractJson).filter(m => m && m.payload);
}
function row(m) {
  const hs = m.payload.headers ?? [], get = n => hs.find(h => h.name?.toLowerCase() === n.toLowerCase())?.value ?? '';
  const dateStr = get('Date'), receivedAt = dateStr ? new Date(dateStr) : new Date(Number(m.internalDate));
  const from = get('From'), to = get('To') || 'accounting@wininpr.com', subject = get('Subject') || '(no subject)';
  const rt = routeDepositEmail({ from });
  let p = null;
  if (rt.source) { try { p = parseDepositEmail({ source: rt.source, subject, body: '', receivedAt: receivedAt.toISOString() }); } catch { /* parse miss */ } }
  const ok = !!(p && p.ok);
  return {
    message_id: m.id, from_addr: from, to_addr: to, subject,
    received_at: receivedAt.toISOString(), source: rt.source ?? null, parse_ok: ok,
    customer_name: ok ? (p.extracted.customerName || null) : null,
    phone: ok ? (p.extracted.phone || null) : null,
    amount_usd: ok ? p.extracted.amount : null,
    reason: (p && !p.ok) ? p.reason : (rt.source ? null : 'unknown_sender'),
  };
}

const rows = [];
for (let i = 0; i < ids.length; i += BATCH) {
  let msgs = [];
  for (let a = 0; a < 6; a++) {
    try { msgs = await batchGet(ids.slice(i, i + BATCH)); break; }
    catch (e) { if (a === 5) process.stderr.write(`batch err: ${e.message}\n`); else await sleep(1500 * (a + 1)); }
  }
  for (const m of msgs) rows.push(row(m));
  await sleep(PACE);
}

// SILENT DROPS, MADE LOUD. Gmail returned these ids but they never became rows.
// Two paths lose messages with no record:
//   1. batchGet's `.filter(m => m && m.payload)` discards a message whose part
//      failed to parse;
//   2. worse — if all 6 retries of a chunk fail, `msgs` stays [] and the WHOLE
//      25-message chunk is skipped. The only trace is one stderr line, and the
//      summary just shows a lower `built`, which reads like "less mail today".
// A deposit lost here is invisible everywhere downstream: no row, so no queue
// entry, so no hold, so nothing on the operator's screen. Diffing what we asked
// for against what we built catches both paths at once.
const seen = new Set(rows.map(r => r.message_id));
const dropped = ids.filter(id => !seen.has(id));
if (dropped.length) {
  process.stderr.write(`[gmail-ledger-sync] DROPPED ${dropped.length} listed message(s), `
    + `never built into rows: ${dropped.slice(0, 20).join(',')}\n`);
}
process.stderr.write(`[gmail-ledger-sync] built ${rows.length} rows, posting to ${SIDECAR}/ingest-emails\n`);
const resp = await fetch(`${SIDECAR}/ingest-emails`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ rows }),
});
const out = await resp.json().catch(() => ({ error: 'non-json response' }));
console.log(JSON.stringify({ listed: ids.length, built: rows.length,
  dropped: dropped.length, dropped_ids: dropped.slice(0, 20), ...out }));
process.exit(resp.ok ? 0 : 1);
