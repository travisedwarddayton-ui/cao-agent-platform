// LanceDB persistence adapter for DSS preview bundles
// (bakery_reconciliation_previews). The consume-once guarantee — Mongo's
// updateOne({_id, consumed:false, ttlAt:{$gt:now}}) — is reproduced with
// withRowLock (read → check not-consumed AND not-expired → conditional update).
// LanceDB has no server-side TTL, so expiry is enforced at consume time and a
// periodic sweepExpired() (driven from the poller) reclaims old rows.

import type { PreviewBundleDoc } from './preview_store.js';
import {
  getTable, openTableOrNull, withRowLock, packJson, parseJson,
  schema, f, eq, lit, reviveDates,
} from '../db/lance.js';

const TABLE = 'bakery_reconciliation_previews';
const S = schema([
  f.str('id'),
  f.str('date'),
  f.str('generated_at'),
  f.str('ttl_at'),
  f.bool('consumed'),
  f.str('generated_by'),
  f.str('payload_json'),
]);

function toRow(doc: PreviewBundleDoc) {
  return {
    id:           doc._id,
    date:         doc.date,
    generated_at: new Date(doc.generatedAt).toISOString(),
    ttl_at:       new Date(doc.ttlAt).toISOString(),
    consumed:     !!doc.consumed,
    generated_by: doc.generatedBy,
    payload_json: packJson(doc),
  };
}

function fromRow(payload: string): PreviewBundleDoc {
  const doc = parseJson<PreviewBundleDoc>(payload);
  reviveDates(doc, ['generatedAt', 'ttlAt', 'consumedAt']);
  return doc;
}

export async function ensureTable(): Promise<void> {
  await getTable(TABLE, S);
}

export async function create(doc: PreviewBundleDoc): Promise<void> {
  const t = await getTable(TABLE, S);
  await t.add([toRow(doc)]);
}

/** Consume-once: mark consumed iff not already consumed AND not expired.
 *  Returns true only for the caller that wins the transition. */
export async function consume(previewId: string, consumedBy: string): Promise<boolean> {
  return withRowLock(`${TABLE}:${previewId}`, async () => {
    const t = await openTableOrNull(TABLE);
    if (!t) return false;
    const rows = await t.query().where(eq('id', previewId)).limit(1).toArray();
    const row = rows[0];
    if (!row || row.consumed) return false;
    if (new Date(row.ttl_at as string).getTime() <= Date.now()) return false; // expired
    const doc = fromRow(row.payload_json);
    doc.consumed   = true;
    doc.consumedAt = new Date();
    doc.consumedBy = consumedBy;
    await t.update({
      where: `${eq('id', previewId)} AND consumed = false`,
      values: { consumed: true, payload_json: packJson(doc) },
    });
    return true;
  });
}

export async function get(previewId: string): Promise<PreviewBundleDoc | null> {
  const t = await openTableOrNull(TABLE);
  if (!t) return null;
  const rows = await t.query().where(eq('id', previewId)).limit(1).toArray();
  return rows.length ? fromRow(rows[0].payload_json) : null;
}

export async function listRecent(limit: number): Promise<PreviewBundleDoc[]> {
  const t = await openTableOrNull(TABLE);
  if (!t) return [];
  const rows = await t.query().toArray();
  return rows.map(r => fromRow(r.payload_json))
    .sort((a, b) => new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime())
    .slice(0, limit);
}

/** Delete previews whose TTL has passed. Replaces the Mongo TTL index; call
 *  from the poller on a cadence. Returns the number reclaimed. */
export async function sweepExpired(nowIso: string): Promise<number> {
  const t = await openTableOrNull(TABLE);
  if (!t) return 0;
  const stale = await t.query().where(`ttl_at < ${lit(nowIso)}`).toArray();
  if (!stale.length) return 0;
  await t.delete(`ttl_at < ${lit(nowIso)}`);
  return stale.length;
}
