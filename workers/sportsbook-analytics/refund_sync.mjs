// ATH REFUND ingest. Separate from the deposit sync on purpose.
//
// Refunds need format=full (the body carries the phone and, critically, the
// ORIGINAL transaction's timestamp — the join key back to the deposit). The
// deposit sync fetches format=metadata in batches of 25 and is the single most
// load-bearing job we have; widening it to full bodies for the sake of ~24
// messages per 90 days would slow the path that matters for the path that
// barely runs.
//
// Rows are posted RAW. Parsing lives in winin_worker.refund_guard, unit-tested
// against a real captured email — one implementation of one money rule.
import { google } from 'googleapis';
import { getAuthenticatedClient } from '/app/dist/email/oauth.js';

const WINDOW  = process.env.REFUND_WINDOW || 'newer_than:30d';
const Q       = `from:evertecinc.com subject:"refunded" ${WINDOW}`;
const SIDECAR = process.env.SPORTSBOOK_ANALYTICS_URL || 'http://172.22.0.1:8140';
const TOKEN   = process.env.SPORTSBOOK_ANALYTICS_TOKEN || '';

const auth = await getAuthenticatedClient('115099563998956967825', 'accounting-at-wininpr-com');
const gmail = google.gmail({ version: 'v1', auth });

const ids = [];
let pt;
do {
  const l = await gmail.users.messages.list({ userId: 'me', q: Q, maxResults: 500, pageToken: pt });
  (l.data.messages || []).forEach(m => ids.push(m.id));
  pt = l.data.nextPageToken;
} while (pt);

const flatten = p => (p?.body?.data ? Buffer.from(p.body.data, 'base64').toString('utf8') : '')
                   + (p?.parts || []).map(flatten).join('');

const rows = [];
for (const id of ids) {
  try {
    const m = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
    const hs = m.data.payload?.headers || [];
    const get = n => hs.find(h => h.name?.toLowerCase() === n.toLowerCase())?.value || '';
    const body = flatten(m.data.payload).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    rows.push({ message_id: id, subject: get('Subject'), body,
                received_at: new Date(get('Date') || Number(m.data.internalDate)).toISOString() });
  } catch (e) {
    process.stderr.write(`[refund-sync] fetch failed for ${id}: ${e.message}\n`);
  }
}
// Same drop accounting as the deposit sync: a refund we fail to fetch is a
// refund that cannot protect a deposit, so it must never vanish quietly.
const dropped = ids.length - rows.length;
if (dropped) process.stderr.write(`[refund-sync] DROPPED ${dropped} of ${ids.length} listed refund(s)\n`);

const resp = await fetch(`${SIDECAR}/ingest-refunds`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ rows }),
});
const out = await resp.json().catch(() => ({ error: 'non-json response' }));
console.log(JSON.stringify({ listed: ids.length, built: rows.length, dropped, ...out }));
// EXIT EXPLICITLY. googleapis/fetch leave keep-alive sockets open, so node does
// not exit on its own after the last await. Writing to a file that looks like
// success -- the JSON is printed -- while `OUT="$( )"` in the wrapper blocks
// forever waiting for the process to end. Verified 2026-07-27: the identical
// docker exec "succeeded" with a file redirect and timed out at 600s through the
// wrapper, twice, until this line existed.
process.exit(0);
