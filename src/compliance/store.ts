// Compliance item store — Mongo for the document, Neo4j for the graph view.
//
// Mongo holds the canonical `compliance_items` collection (full text,
// dedup by content-addressable _id, fast list/filter for the UI).
// Neo4j holds projected nodes so the cross-LOB Sportsbook agent can
// traverse `ComplianceItem ↔ ComplianceSource ↔ Deadline` alongside
// other sportsbook entities.
//
// Mongo is the source of truth; Neo4j is a derived view written
// idempotently after each insert. A Mongo-only deployment still works.

import type { Collection, Filter } from 'mongodb';
import { createHash } from 'crypto';
import { getDb } from '../db/mongo.js';
import { write, query } from '../graph/driver.js';
import type {
  ComplianceItemDoc,
  ComplianceDigestDoc,
  ComplianceSourceConfig,
  ComplianceSeverity,
} from './types.js';

export const COMPLIANCE_ITEMS_COLLECTION   = 'compliance_items';
export const COMPLIANCE_DIGESTS_COLLECTION = 'compliance_digests';
export const COMPLIANCE_FETCHES_COLLECTION = 'compliance_fetches';

export async function complianceItemsCol(): Promise<Collection<ComplianceItemDoc>> {
  return (await getDb()).collection<ComplianceItemDoc>(COMPLIANCE_ITEMS_COLLECTION);
}

export async function complianceDigestsCol(): Promise<Collection<ComplianceDigestDoc>> {
  return (await getDb()).collection<ComplianceDigestDoc>(COMPLIANCE_DIGESTS_COLLECTION);
}

/** Stable content-addressable id from URL — survives small URL drift across fetches. */
export function itemIdFromUrl(url: string): string {
  // Normalize: drop fragment, lowercase host
  let normalized = url.trim();
  try {
    const u = new URL(url);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    normalized = u.toString();
  } catch { /* leave as-is */ }
  return 'comp-' + createHash('sha256').update(normalized).digest('hex').slice(0, 24);
}

// ─── Reads ───────────────────────────────────────────────────────────────────

export interface ListItemsOpts {
  sourceId?:         string;
  jurisdiction?:     string;
  severity?:         ComplianceSeverity | ComplianceSeverity[];
  isRegulatory?:     boolean;
  actionableOnly?:   boolean;
  /** Filter by firstSeenAt >= this date — used for "what's new since last visit". */
  sinceDate?:        Date;
  limit?:            number;
}

export async function listItems(opts: ListItemsOpts = {}): Promise<ComplianceItemDoc[]> {
  const col = await complianceItemsCol();
  const filter: Filter<ComplianceItemDoc> = {};
  if (opts.sourceId)     filter.sourceId = opts.sourceId;
  if (opts.jurisdiction) filter.jurisdiction = opts.jurisdiction as any;
  if (opts.severity) {
    filter.severity = Array.isArray(opts.severity) ? { $in: opts.severity } : opts.severity;
  }
  if (opts.isRegulatory !== undefined) filter.isRegulatory = opts.isRegulatory;
  if (opts.actionableOnly)             filter.actionableForWinin = true;
  if (opts.sinceDate)                  filter.firstSeenAt = { $gte: opts.sinceDate };
  return col.find(filter).sort({ publishedAt: -1 }).limit(opts.limit ?? 100).toArray();
}

export async function getItem(id: string): Promise<ComplianceItemDoc | null> {
  return (await complianceItemsCol()).findOne({ _id: id });
}

/** Items that already exist by id — used by the fetcher to skip work. */
export async function existingItemIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const col = await complianceItemsCol();
  const found = await col.find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray();
  return new Set(found.map(d => d._id));
}

/** Upcoming deadlines, soonest first. Includes overdue (dueDate < now). */
export async function listUpcomingDeadlines(opts: { withinDays?: number; includeOverdue?: boolean } = {}) {
  const col = await complianceItemsCol();
  const now = new Date();
  const horizon = new Date(now.getTime() + (opts.withinDays ?? 90) * 86_400_000);
  const earliest = opts.includeOverdue === false ? now : new Date(now.getTime() - 60 * 86_400_000);
  const items = await col.find({ 'deadlines.dueDate': { $gte: earliest, $lte: horizon } }).toArray();

  const out: Array<{
    itemId: string; itemTitle: string; itemUrl: string; sourceName: string;
    dueDate: Date; type: string; label: string; severity: ComplianceSeverity;
  }> = [];
  for (const item of items) {
    for (const d of item.deadlines ?? []) {
      if (d.dueDate < earliest || d.dueDate > horizon) continue;
      out.push({
        itemId: item._id, itemTitle: item.title, itemUrl: item.url, sourceName: item.sourceName,
        dueDate: d.dueDate, type: d.type, label: d.label, severity: d.severity,
      });
    }
  }
  out.sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime());
  return out;
}

// ─── Writes ──────────────────────────────────────────────────────────────────

export async function upsertItem(item: ComplianceItemDoc): Promise<void> {
  const col = await complianceItemsCol();
  await col.replaceOne({ _id: item._id }, item, { upsert: true });
  await projectItemToNeo4j(item).catch(err =>
    console.warn(`[compliance] neo4j projection failed for ${item._id}: ${err.message}`),
  );
}

/** Upsert the source config nodes — called once on schema init and after source-list edits. */
export async function upsertSourceNode(source: ComplianceSourceConfig): Promise<void> {
  await write(`
    MERGE (s:ComplianceSource {id: $id})
    SET s.name = $name,
        s.url = $url,
        s.jurisdiction = $jurisdiction,
        s.pillLabel = $pillLabel,
        s.fetchType = $fetchType,
        s.updatedAt = datetime()
    WITH s
    MATCH (lob:LOB {name: 'Sportsbook'})
    MERGE (lob)-[:HAS_COMPLIANCE_SOURCE]->(s)
  `, {
    id:           source.id,
    name:         source.name,
    url:          source.url,
    jurisdiction: source.jurisdiction,
    pillLabel:    source.pillLabel,
    fetchType:    source.fetchType,
  });
}

async function projectItemToNeo4j(item: ComplianceItemDoc): Promise<void> {
  // ComplianceItem node + edge from source.
  await write(`
    MATCH (s:ComplianceSource {id: $sourceId})
    MERGE (i:ComplianceItem {id: $id})
    SET i.title           = $title,
        i.url             = $url,
        i.summary         = $summary,
        i.severity        = $severity,
        i.jurisdiction    = $jurisdiction,
        i.isRegulatory    = $isRegulatory,
        i.actionable      = $actionable,
        i.publishedAt     = datetime($publishedAt),
        i.firstSeenAt     = datetime($firstSeenAt),
        i.topics          = $topics,
        i.updatedAt       = datetime()
    MERGE (s)-[:PUBLISHED]->(i)
  `, {
    id:             item._id,
    sourceId:       item.sourceId,
    title:          item.title,
    url:            item.url,
    summary:        item.summary,
    severity:       item.severity,
    jurisdiction:   item.jurisdiction,
    isRegulatory:   item.isRegulatory,
    actionable:     item.actionableForWinin,
    publishedAt:    item.publishedAt.toISOString(),
    firstSeenAt:    item.firstSeenAt.toISOString(),
    topics:         item.topics,
  });

  // Deadline nodes — keyed on (itemId, dueDate, type) so re-extraction is idempotent.
  for (const d of item.deadlines ?? []) {
    await write(`
      MATCH (i:ComplianceItem {id: $itemId})
      MERGE (d:Deadline {itemId: $itemId, dueDate: date($dueDate), type: $type})
      SET d.label    = $label,
          d.severity = $severity,
          d.updatedAt = datetime()
      MERGE (i)-[:HAS_DEADLINE]->(d)
    `, {
      itemId:   item._id,
      dueDate:  d.dueDate.toISOString().slice(0, 10),
      type:     d.type,
      label:    d.label,
      severity: d.severity,
    });
  }
}

// ─── Fetch run log ───────────────────────────────────────────────────────────
// One doc per fetch attempt per source. Used by the UI to show "last fetched"
// and by ops to debug repeated failures.

export interface FetchRunDoc {
  _id:          string;            // `${sourceId}-${runStartedAt.toISOString()}`
  sourceId:     string;
  startedAt:    Date;
  finishedAt:   Date | null;
  ok:           boolean;
  error:        string | null;
  itemsFound:   number;
  itemsNew:     number;
  itemsExtracted: number;
}

export async function recordFetchRun(doc: FetchRunDoc): Promise<void> {
  const col = (await getDb()).collection<FetchRunDoc>(COMPLIANCE_FETCHES_COLLECTION);
  await col.replaceOne({ _id: doc._id }, doc, { upsert: true });
}

export async function lastFetchPerSource(): Promise<Record<string, FetchRunDoc>> {
  const col = (await getDb()).collection<FetchRunDoc>(COMPLIANCE_FETCHES_COLLECTION);
  const docs = await col.find({}).sort({ startedAt: -1 }).limit(500).toArray();
  const out: Record<string, FetchRunDoc> = {};
  for (const d of docs) {
    if (!out[d.sourceId]) out[d.sourceId] = d;
  }
  return out;
}

// ─── Digest persistence ──────────────────────────────────────────────────────

export async function saveDigest(digest: ComplianceDigestDoc): Promise<void> {
  const col = await complianceDigestsCol();
  await col.replaceOne({ _id: digest._id }, digest, { upsert: true });
}

export async function getLatestDigest(): Promise<ComplianceDigestDoc | null> {
  const col = await complianceDigestsCol();
  return col.find({}).sort({ generatedAt: -1 }).limit(1).next();
}
