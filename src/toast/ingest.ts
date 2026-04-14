// Toast data ingestion pipeline
// Fetches orders for all 15 locations, transforms, stores in Neo4j + embeddings
// Pattern mirrors src/email/inbox.ts

import { fetchOrders, fetchRestaurantInfo, RESTAURANTS } from './client.js';
import { write } from '../graph/driver.js';
import { TOAST_QUERIES, initToastSchema } from './schema.js';
import { buildOrderEmbeddingText, embedOrdersBatch } from './embeddings.js';
import type { ToastOrder } from './client.js';

let schemaReady = false;

async function ensureSchema() {
  if (!schemaReady) {
    await initToastSchema();
    schemaReady = true;
  }
}

/** Convert businessDate number (20260413) to comparable integer */
export function todayBusinessDate(): number {
  const d = new Date();
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

export function dateToBusinessDate(date: Date): number {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
}

/** Transform a raw Toast order into the shape we store in Neo4j */
function transformOrder(order: ToastOrder, locationName: string, locationGuid: string) {
  let totalAmount = 0, taxAmount = 0, tipAmount = 0, discountAmount = 0;
  const paymentTypes = new Set<string>();
  const itemNames: string[] = [];
  let itemCount = 0;

  for (const check of order.checks) {
    totalAmount  += check.totalAmount || 0;
    taxAmount    += check.taxAmount || 0;
    for (const p of check.payments) {
      tipAmount += p.tipAmount || 0;
      paymentTypes.add(p.type);
    }
    for (const disc of check.appliedDiscounts || []) {
      discountAmount += disc.discountAmount || 0;
    }
    for (const sel of check.selections) {
      if (!sel.voided) {
        itemNames.push(sel.displayName);
        itemCount += sel.quantity || 1;
      }
    }
  }

  const server = order.server
    ? `${order.server.firstName || ''} ${order.server.lastName || ''}`.trim()
    : undefined;

  return {
    guid:          order.guid,
    businessDate:  order.businessDate,
    openedDate:    order.openedDate,
    closedDate:    order.closedDate || null,
    source:        order.source,
    diningOption:  order.diningOption?.name || 'Unknown',
    totalAmount:   Math.round(totalAmount * 100) / 100,
    taxAmount:     Math.round(taxAmount * 100) / 100,
    tipAmount:     Math.round(tipAmount * 100) / 100,
    discountAmount: Math.round(discountAmount * 100) / 100,
    netRevenue:    Math.round((totalAmount - taxAmount) * 100) / 100,
    itemCount:     Math.round(itemCount),
    guestCount:    order.numberOfGuests || 1,
    paymentTypes:  [...paymentTypes],
    topItems:      [...new Set(itemNames)].slice(0, 10),
    locationName,
    locationGuid,
    serverName:    server || null,
    voided:        order.voided || false,
  };
}

/**
 * Ingest one location for a given business date.
 * Upserts location → fetches orders → stores in Neo4j → generates embeddings.
 */
export async function ingestLocation(
  locationName: string,
  locationGuid: string,
  businessDate: number,
  embeddings = true,
): Promise<{ orders: number; embedded: number; errors: string[] }> {
  await ensureSchema();
  const errors: string[] = [];

  // Ensure location node exists
  try {
    const info = await fetchRestaurantInfo(locationGuid);
    await write(TOAST_QUERIES.upsertLocation, {
      guid:              locationGuid,
      name:              info.general.name,
      city:              info.location.city,
      state:             info.location.stateCode,
      address:           info.location.address1,
      timezone:          info.general.timeZone,
      firstBusinessDate: info.general.firstBusinessDate,
    });
  } catch (e: any) {
    errors.push(`location upsert: ${e.message}`);
  }

  // Fetch orders
  const businessDateStr = String(businessDate);
  let orders: ToastOrder[] = [];
  try {
    orders = await fetchOrders(locationGuid, businessDateStr);
  } catch (e: any) {
    errors.push(`fetch orders: ${e.message}`);
    return { orders: 0, embedded: 0, errors };
  }

  const toEmbed: Array<{ guid: string; embeddingText: string }> = [];

  for (const order of orders) {
    if (order.deleted) continue;

    const transformed = transformOrder(order, locationName, locationGuid);

    try {
      await write(TOAST_QUERIES.upsertOrder, transformed);
    } catch (e: any) {
      errors.push(`order ${order.guid.slice(0, 8)}: ${e.message}`);
      continue;
    }

    if (embeddings && !order.voided) {
      toEmbed.push({
        guid: order.guid,
        embeddingText: buildOrderEmbeddingText(transformed),
      });
    }
  }

  let embedded = 0;
  if (toEmbed.length > 0) {
    try {
      embedded = await embedOrdersBatch(toEmbed);
    } catch (e: any) {
      errors.push(`embeddings: ${e.message}`);
      console.error(`[toast-ingest] ${locationName} ${businessDateStr}: embedding error: ${e.message}`);
    }
  }

  if (errors.length > 0) {
    console.warn(`[toast-ingest] ${locationName} ${businessDateStr}: errors: ${errors.join('; ')}`);
  }
  console.log(`[toast-ingest] ${locationName} ${businessDateStr}: ${orders.length} orders, ${embedded} embedded`);
  return { orders: orders.length, embedded, errors };
}

// Deduplicates concurrent ingestAllLocations calls for the same date
const _ingestInProgress = new Map<number, Promise<Record<string, any>>>();

/**
 * Ingest all 15 locations for a given date. Runs up to 5 locations concurrently.
 * Concurrent calls for the same date share a single in-progress promise.
 */
export async function ingestAllLocations(
  businessDate = todayBusinessDate(),
  embeddings = true,
): Promise<Record<string, { orders: number; embedded: number; errors: string[] }>> {
  if (_ingestInProgress.has(businessDate)) {
    console.log(`[toast-ingest] ${businessDate} already in progress, waiting...`);
    return _ingestInProgress.get(businessDate)!;
  }
  const promise = (async () => {
    await ensureSchema();
    const results: Record<string, any> = {};
    const entries = Object.entries(RESTAURANTS);
    const CONCURRENCY = 5;

    for (let i = 0; i < entries.length; i += CONCURRENCY) {
      const batch = entries.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async ([name, guid]) => {
          results[name] = await ingestLocation(name, guid, businessDate, embeddings);
        })
      );
    }

    const total = Object.values(results).reduce((s: any, r: any) => ({
      orders: s.orders + (r.orders || 0),
      embedded: s.embedded + (r.embedded || 0),
    }), { orders: 0, embedded: 0 });

    console.log(`[toast-ingest] Complete: ${total.orders} orders across ${entries.length} locations, ${total.embedded} embedded`);
    return results;
  })();

  _ingestInProgress.set(businessDate, promise);
  promise.finally(() => _ingestInProgress.delete(businessDate));
  return promise;
}

/**
 * Backfill historical data. Ingests the last N days across all locations.
 * Days run sequentially to avoid saturating the Neo4j connection pool (max 20).
 * ingestAllLocations already throttles per-location to 5 concurrent connections.
 */
export async function backfillHistory(days = 7): Promise<void> {
  const today = new Date();
  const dates: number[] = [];
  for (let i = 1; i <= days; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    dates.push(dateToBusinessDate(d));
  }
  console.log(`[toast-ingest] Backfilling ${days} days sequentially: ${dates.join(', ')}`);
  for (const businessDate of dates) {
    await ingestAllLocations(businessDate, true);
  }
  console.log(`[toast-ingest] Backfill complete (${days} days)`);
}
