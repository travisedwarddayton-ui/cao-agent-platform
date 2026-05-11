// Semantic embeddings for Toast orders
// Each order gets a rich text representation → Voyage AI 512-dim vector → Neo4j vector index
// Enables queries like: "busy weekend mornings", "high-tip dine-in orders", "slow Mondays"

import neo4j from 'neo4j-driver';
import { generateEmbedding, generateQueryEmbedding } from '../graph/embeddings.js';
import { write, query } from '../graph/driver.js';
import { TOAST_QUERIES } from './schema.js';
import type { ToastOrder } from './client.js';

/**
 * Build a rich text description of an order for embedding.
 * Captures: location, date/time, amount, items, dining type, payment, server.
 */
export function buildOrderEmbeddingText(order: {
  locationName: string;
  businessDate: number;
  openedDate: string;
  totalAmount: number;
  tipAmount: number;
  discountAmount: number;
  source: string;
  diningOption: string;
  topItems: string[];
  itemCount: number;
  guestCount: number;
  paymentTypes: string[];
  serverName?: string | null;
}): string {
  const date = String(order.businessDate);
  const dateStr = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
  const hour = new Date(order.openedDate).getHours();
  const timeOfDay = hour < 11 ? 'morning' : hour < 14 ? 'lunch' : hour < 17 ? 'afternoon' : 'evening';
  const dayOfWeek = new Date(order.openedDate).toLocaleDateString('en-US', { weekday: 'long' });

  const parts = [
    `Location: ${order.locationName}`,
    `Date: ${dateStr} ${dayOfWeek} ${timeOfDay}`,
    `Revenue: $${order.totalAmount.toFixed(2)}`,
    `Tips: $${order.tipAmount.toFixed(2)}`,
    order.discountAmount > 0 ? `Discount: $${order.discountAmount.toFixed(2)}` : null,
    `Items: ${order.topItems.slice(0, 8).join(', ')}`,
    `Item count: ${order.itemCount}`,
    order.guestCount > 1 ? `Guests: ${order.guestCount}` : null,
    `Dining: ${order.diningOption}`,
    `Source: ${order.source}`,
    `Payment: ${order.paymentTypes.join('+')}`,
    order.serverName ? `Server: ${order.serverName}` : null,
  ].filter(Boolean);

  return parts.join(' | ');
}

export async function embedOrder(orderGuid: string, text: string): Promise<void> {
  const embedding = await generateEmbedding(text);
  await write(TOAST_QUERIES.setOrderEmbedding, { guid: orderGuid, embedding });
}

export async function embedOrdersBatch(
  orders: Array<{ guid: string; embeddingText: string }>
): Promise<number> {
  if (orders.length === 0) return 0;

  // Batch embed in groups of 128 (Voyage limit)
  const { generateEmbeddingsBatch } = await import('../graph/embeddings.js');
  const BATCH = 128;
  let stored = 0;

  for (let i = 0; i < orders.length; i += BATCH) {
    const slice = orders.slice(i, i + BATCH);
    const texts = slice.map(o => o.embeddingText);
    const vectors = await generateEmbeddingsBatch(texts);

    // Single UNWIND write — one Neo4j round-trip for the whole sub-batch
    const rows = slice.map((o, j) => ({ guid: o.guid, embedding: vectors[j] }));
    await write(
      `UNWIND $rows AS r
       MATCH (o:ToastOrder {guid: r.guid})
       SET o.embedding = r.embedding`,
      { rows },
    );
    stored += slice.length;
  }

  console.log(`[toast-embeddings] Stored ${stored} order embeddings`);
  return stored;
}

/**
 * Backfill embeddings for all ToastOrder nodes that don't have one yet.
 * Processes in batches; call until returns 0 to fully catch up.
 */
export async function backfillOrderEmbeddings(batchSize = 200): Promise<number> {
  const unembedded = await query<{
    guid: string; locationName: string; businessDate: number; openedDate: string;
    totalAmount: number; tipAmount: number; discountAmount: number; source: string;
    diningOption: string; topItems: string[]; itemCount: number; guestCount: number;
    paymentTypes: string[]; serverName: string | null;
  }>(
    `MATCH (o:ToastOrder)
     WHERE o.embedding IS NULL AND NOT o.voided
     RETURN o.guid AS guid, o.locationName AS locationName, o.businessDate AS businessDate,
            o.openedDate AS openedDate, o.totalAmount AS totalAmount, o.tipAmount AS tipAmount,
            o.discountAmount AS discountAmount, o.source AS source, o.diningOption AS diningOption,
            o.topItems AS topItems, o.itemCount AS itemCount, o.guestCount AS guestCount,
            o.paymentTypes AS paymentTypes, o.serverName AS serverName
     LIMIT $batchSize`,
    { batchSize: neo4j.int(batchSize) },
  );

  if (unembedded.length === 0) {
    console.log('[toast-embeddings] All orders already have embeddings');
    return 0;
  }

  const toEmbed = unembedded.map(o => ({
    guid: o.guid,
    embeddingText: buildOrderEmbeddingText(o),
  }));

  console.log(`[toast-embeddings] Backfilling ${toEmbed.length} orders...`);
  return embedOrdersBatch(toEmbed);
}

// ── MenuItem embeddings ──────────────────────────────────────────────────────

/**
 * Build embedding text for a menu item.
 * Simple but effective: category + item name captures semantic similarity well.
 */
export function buildMenuItemEmbeddingText(item: {
  name: string;
  category?: string;
  menuName?: string;
}): string {
  const parts: string[] = [];
  if (item.menuName) parts.push(`[${item.menuName}]`);
  if (item.category) parts.push(`[${item.category}]`);
  parts.push(`Item: ${item.name}`);
  return parts.join(' | ');
}

/**
 * Embed a batch of MenuItem nodes and write vectors to Neo4j.
 * Called after upsertMenuItemBatch so the nodes already exist.
 */
export async function embedMenuItemsBatch(items: Array<{
  name: string;
  category?: string;
  menuName?: string;
}>): Promise<number> {
  if (items.length === 0) return 0;

  const { generateEmbeddingsBatch } = await import('../graph/embeddings.js');
  const BATCH = 128;
  let stored = 0;

  // Same lock-ordering rule as the upsert path: alphabetical by name so all
  // concurrent ingest transactions acquire MenuItem locks in identical
  // order and can't form a deadlock cycle.
  const sortedItems = [...items].sort((a, b) => a.name.localeCompare(b.name));

  for (let i = 0; i < sortedItems.length; i += BATCH) {
    const slice = sortedItems.slice(i, i + BATCH);
    const texts = slice.map(item => buildMenuItemEmbeddingText(item));
    const vectors = await generateEmbeddingsBatch(texts);

    const rows = slice.map((item, j) => ({ name: item.name, embedding: vectors[j] }));
    await write(
      `UNWIND $rows AS r
       MATCH (m:MenuItem {name: r.name})
       SET m.embedding = r.embedding`,
      { rows },
    );
    stored += slice.length;
  }

  console.log(`[toast-embeddings] Stored ${stored} MenuItem embeddings`);
  return stored;
}

/**
 * Backfill embeddings for all MenuItem nodes that don't have one yet.
 */
export async function backfillMenuItemEmbeddings(batchSize = 200): Promise<number> {
  const unembedded = await query<{ name: string; category: string; menuName: string }>(
    `MATCH (m:MenuItem)
     WHERE m.embedding IS NULL
     RETURN m.name AS name, m.category AS category, m.menuName AS menuName
     LIMIT $batchSize`,
    { batchSize: neo4j.int(batchSize) },
  );

  if (unembedded.length === 0) {
    console.log('[toast-embeddings] All MenuItem nodes already have embeddings');
    return 0;
  }

  console.log(`[toast-embeddings] Backfilling ${unembedded.length} MenuItem embeddings...`);
  return embedMenuItemsBatch(unembedded);
}

/**
 * Backfill ALL unembedded orders in a background loop.
 */
export async function backfillAllOrderEmbeddings(
  onProgress?: (msg: string) => void,
): Promise<number> {
  let total = 0;
  let batch: number;
  do {
    batch = await backfillOrderEmbeddings(200);
    total += batch;
    if (batch > 0) {
      const msg = `Embeddings: ${total} embedded so far...`;
      console.log(`[toast-embeddings] Backfill progress: ${total} embedded`);
      onProgress?.(msg);
    }
  } while (batch > 0);
  const done = `Embeddings complete: ${total} orders embedded`;
  console.log(`[toast-embeddings] Backfill complete: ${total} total`);
  onProgress?.(done);
  return total;
}

/**
 * Semantic search across all Toast orders with optional structured filters.
 *
 * Hybrid retrieval (matches the searchR365 pattern): a wide vector pool is
 * post-filtered by date range / location, then capped at topK. Default topK
 * is 100 so chain-wide charts and ranking views can be answered from a
 * single retrieval without the agent fanning out across locations.
 *
 * `dateFrom` / `dateTo` are YYYYMMDD integers (matches Toast businessDate).
 * `location` is the exact canonical location name.
 *
 * Examples: "busy Saturday mornings", { dateFrom: 20260501, location: 'Islamorada' }
 *           "large group dine-in orders" (no filters → pure vector)
 */
export interface SearchOrdersOptions {
  topK?:     number;       // default 100, max 500
  dateFrom?: number;       // YYYYMMDD inclusive
  dateTo?:   number;       // YYYYMMDD inclusive
  location?: string;       // exact canonical location name
}

export async function searchOrders(
  queryText: string,
  opts: SearchOrdersOptions | number = {},
): Promise<Array<{ guid: string; location: string; date: number; revenue: number; items: string[]; score: number }>> {
  // Backwards-compat: callers that passed bare topK still work.
  const o: SearchOrdersOptions = typeof opts === 'number' ? { topK: opts } : opts;
  const topK = Math.max(1, Math.min(o.topK ?? 100, 500));

  // ── Retrieval mode dispatch — same shape as searchR365 ────────────────
  //
  // location set:    skip vector. Single-store filters make vector-then-
  //                  WHERE starve (e.g. Islamorada has 1.3% of chain
  //                  orders — top-20k chain-wide vector for "high tip
  //                  dine-in" returns 0 Islamorada rows). Users want
  //                  recent rows in-scope, not similarity outliers.
  // date-range only: hybrid (vector + post-WHERE).
  // no filters:      pure vector.
  //
  // The "score" field is held to 1.0 in the structured branch so the
  // caller doesn't branch on whether ranking is meaningful.

  if (o.location) {
    return query(`
      MATCH (o:ToastOrder)
      WHERE o.locationName = $location
        AND NOT o.voided
        AND ($dateFrom IS NULL OR o.businessDate >= $dateFrom)
        AND ($dateTo   IS NULL OR o.businessDate <= $dateTo)
      RETURN o.guid           AS guid,
             o.locationName   AS location,
             o.businessDate   AS date,
             o.totalAmount    AS revenue,
             o.topItems       AS items,
             o.source         AS source,
             o.diningOption   AS diningOption,
             1.0              AS score
      ORDER BY o.businessDate DESC
      LIMIT $topK
    `, {
      topK:     neo4j.int(topK),
      location: o.location,
      dateFrom: o.dateFrom != null ? neo4j.int(o.dateFrom) : null,
      dateTo:   o.dateTo   != null ? neo4j.int(o.dateTo)   : null,
    });
  }

  // Vector path (with optional date filter).
  const hasDateFilter = !!(o.dateFrom || o.dateTo);
  const poolSize = hasDateFilter
    ? 20_000  // ~4% of the ~488k Toast corpus; ample for any date scope
    : Math.min(Math.max(topK * 5, 500), 5_000);

  const queryVector = await generateQueryEmbedding(queryText);
  return query(`
    CALL db.index.vector.queryNodes('toast_order_embedding', $poolSize, $queryVector)
    YIELD node AS o, score
    WHERE ($dateFrom IS NULL OR o.businessDate >= $dateFrom)
      AND ($dateTo   IS NULL OR o.businessDate <= $dateTo)
    RETURN o.guid           AS guid,
           o.locationName   AS location,
           o.businessDate   AS date,
           o.totalAmount    AS revenue,
           o.topItems       AS items,
           o.source         AS source,
           o.diningOption   AS diningOption,
           score
    ORDER BY score DESC
    LIMIT $topK
  `, {
    poolSize: neo4j.int(poolSize),
    topK:     neo4j.int(topK),
    queryVector,
    dateFrom: o.dateFrom != null ? neo4j.int(o.dateFrom) : null,
    dateTo:   o.dateTo   != null ? neo4j.int(o.dateTo)   : null,
  });
}
