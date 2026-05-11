// Toast data ingestion pipeline
// Fetches orders for all 15 locations, transforms, stores in Neo4j + embeddings
// Pattern mirrors src/email/inbox.ts

import { fetchOrders, fetchRestaurantInfo, fetchMenu, RESTAURANTS } from './client.js';
import { write, query } from '../graph/driver.js';
import { TOAST_QUERIES, initToastSchema } from './schema.js';
import { buildOrderEmbeddingText, embedOrdersBatch, embedMenuItemsBatch } from './embeddings.js';
import type { ToastOrder, ToastMenu } from './client.js';

// Menu category cache — fetched once per restaurant per process lifetime
const _menuCache = new Map<string, Map<string, { category: string; menuName: string }>>();

async function getMenuCategoryMap(
  restaurantGuid: string,
): Promise<Map<string, { category: string; menuName: string }>> {
  if (_menuCache.has(restaurantGuid)) return _menuCache.get(restaurantGuid)!;

  const map = new Map<string, { category: string; menuName: string }>();
  try {
    // Toast /menus/v2/menus structure: menus[] → menuGroups[] → menuItems[].
    // The original implementation used `groups`/`items` (camel-vs-snake mismatch)
    // which silently returned 0 items, defaulting every menu item to "Other".
    // menuGroups can nest (sub-categories), so we recurse.
    // Convention: category = top-level menu name (the broad bucket the user
    // sees in Toast — Bread, Sandwiches, Drinks, etc.); menuName = closest
    // enclosing menuGroup name (more specific subcategory).
    const menu: any = await fetchMenu(restaurantGuid);
    function walk(groups: any[], topMenuName: string, currentGroupName: string) {
      for (const g of groups || []) {
        for (const item of g.menuItems || []) {
          if (item?.name) map.set(item.name, { category: topMenuName, menuName: currentGroupName });
        }
        if (Array.isArray(g.menuGroups) && g.menuGroups.length > 0) {
          walk(g.menuGroups, topMenuName, g.name || currentGroupName);
        }
      }
    }
    for (const m of menu.menus || []) {
      walk(m.menuGroups || [], m.name, m.name);
    }
    console.log(`[toast-ingest] Menu loaded for ${restaurantGuid}: ${map.size} items`);
  } catch (e: any) {
    console.warn(`[toast-ingest] Menu fetch failed for ${restaurantGuid}: ${e.message}`);
  }

  _menuCache.set(restaurantGuid, map);
  return map;
}

let schemaReady = false;

async function ensureSchema() {
  if (!schemaReady) {
    await initToastSchema();
    schemaReady = true;
  }
}

// All CAO locations + users operate on Eastern Time. Compute business dates
// in ET explicitly so a UTC-configured container (Cloud Run default) doesn't
// roll "today" forward at 8pm EDT / 7pm EST and poison the live-data path.
const BUSINESS_TZ = 'America/New_York';

function etDateParts(date: Date): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = (t: string) => Number(parts.find(p => p.type === t)!.value);
  return { y: get('year'), m: get('month'), d: get('day') };
}

/** Today's business date (YYYYMMDD integer) in America/New_York. */
export function todayBusinessDate(): number {
  const { y, m, d } = etDateParts(new Date());
  return y * 10000 + m * 100 + d;
}

/** Convert a Date to its YYYYMMDD business date in America/New_York. */
export function dateToBusinessDate(date: Date): number {
  const { y, m, d } = etDateParts(date);
  return y * 10000 + m * 100 + d;
}

/** Convert an ISO calendar date (YYYY-MM-DD) to a YYYYMMDD businessDate.
 *  Bypasses `new Date(string)` — that parses as UTC midnight which is
 *  8pm ET the previous day, off-by-one'ing every Toast lookup. Use this
 *  whenever you have a calendar-date string from R365, the operator,
 *  or a CLI arg. */
export function isoToBusinessDate(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error(`isoToBusinessDate: not YYYY-MM-DD: ${iso}`);
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
}

/** Today's ISO date (YYYY-MM-DD) in America/New_York. */
export function todayIsoEt(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: BUSINESS_TZ });
}

interface TransformedOrder {
  guid: string;
  businessDate: number;
  openedDate: string;
  closedDate: string | null;
  source: string;
  diningOption: string;
  totalAmount: number;
  taxAmount: number;
  tipAmount: number;
  discountAmount: number;
  netRevenue: number;
  itemCount: number;
  guestCount: number;
  paymentTypes: string[];
  topItems: string[];
  locationName: string;
  locationGuid: string;
  serverName: string | null;
  voided: boolean;
  selections: Array<{ name: string; category: string; menuName: string; quantity: number; totalPrice: number }>;
}

/** Transform a raw Toast order into the shape we store in Neo4j */
function transformOrder(
  order: ToastOrder,
  locationName: string,
  locationGuid: string,
  categoryMap: Map<string, { category: string; menuName: string }>,
): TransformedOrder {
  let totalAmount = 0, taxAmount = 0, tipAmount = 0, discountAmount = 0;
  const paymentTypes = new Set<string>();
  const itemNames: string[] = [];
  let itemCount = 0;
  const selections: TransformedOrder['selections'] = [];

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
        const qty = sel.quantity || 1;
        itemCount += qty;
        const meta = categoryMap.get(sel.displayName);
        selections.push({
          name:       sel.displayName,
          category:   meta?.category || 'Other',
          menuName:   meta?.menuName || 'Menu',
          quantity:   qty,
          totalPrice: Math.round((sel.price || 0) * qty * 100) / 100,
        });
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
    netRevenue:    Math.round((totalAmount - taxAmount - tipAmount) * 100) / 100,
    itemCount:     Math.round(itemCount),
    guestCount:    order.numberOfGuests || 1,
    paymentTypes:  [...paymentTypes],
    topItems:      [...new Set(itemNames)].slice(0, 10),
    locationName,
    locationGuid,
    serverName:    server || null,
    voided:        order.voided || false,
    selections,
  };
}

/**
 * Upsert MenuItem nodes + INCLUDES edges from a batch of transformed orders.
 * De-duplicates items by name before writing — one node per unique item name.
 */
async function persistMenuItems(
  locationName: string,
  businessDateStr: string,
  orders: TransformedOrder[],
  doEmbeddings: boolean,
  errors: string[],
): Promise<void> {
  // Collect all non-voided selections across orders
  const itemMap = new Map<string, { name: string; category: string; menuName: string }>();
  const linkRows: Array<{ orderGuid: string; itemName: string; quantity: number; totalPrice: number }> = [];

  for (const order of orders) {
    if (order.voided) continue;
    for (const sel of order.selections) {
      if (!itemMap.has(sel.name)) {
        itemMap.set(sel.name, { name: sel.name, category: sel.category, menuName: sel.menuName });
      }
      linkRows.push({
        orderGuid:  order.guid,
        itemName:   sel.name,
        quantity:   sel.quantity,
        totalPrice: sel.totalPrice,
      });
    }
  }

  if (itemMap.size === 0) return;

  // ── Lock-ordering: sort items before MERGE ───────────────────────────────
  // MenuItem is keyed globally by name (one node across all 15 stores). When
  // 15 locations ingest in parallel, UNWIND processes items in arbitrary
  // order and Forseti deadlocks ensue (location A holds "Cuban Sandwich" and
  // waits for "Café con Leche"; location B holds "Café con Leche" and waits
  // for "Cuban Sandwich" → cycle). Sorting input alphabetically forces every
  // concurrent transaction to acquire locks in the same global order, which
  // mathematically rules out cycles. Same fix on the INCLUDES edges below.
  const uniqueItems = [...itemMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  // Upsert MenuItem nodes
  try {
    await write(TOAST_QUERIES.upsertMenuItemBatch, { items: uniqueItems });
    console.log(`[toast-ingest] ${locationName} ${businessDateStr}: upserted ${uniqueItems.length} MenuItem nodes`);
  } catch (e: any) {
    errors.push(`menuitem upsert: ${e.message}`);
    console.error(`[toast-ingest] ${locationName} ${businessDateStr}: MenuItem upsert error: ${e.message}`);
    return; // Can't link without nodes
  }

  // Create INCLUDES edges. Sort by (itemName, orderGuid) — itemName is the
  // shared lock dimension across locations; orderGuid is location-specific
  // so it matters less, but a stable secondary key keeps the ordering total.
  if (linkRows.length > 0) {
    linkRows.sort((a, b) => {
      const c = a.itemName.localeCompare(b.itemName);
      return c !== 0 ? c : a.orderGuid.localeCompare(b.orderGuid);
    });
    try {
      await write(TOAST_QUERIES.linkOrderItemsBatch, { rows: linkRows });
    } catch (e: any) {
      errors.push(`menuitem links: ${e.message}`);
      console.error(`[toast-ingest] ${locationName} ${businessDateStr}: INCLUDES link error: ${e.message}`);
    }
  }

  // Embed the MenuItem nodes (skips nothing — vectors overwrite, which is idempotent
  // since name/category don't change; cost is negligible vs. total Voyage usage)
  if (doEmbeddings) {
    try {
      await embedMenuItemsBatch(uniqueItems);
    } catch (e: any) {
      errors.push(`menuitem embeddings: ${e.message}`);
      console.error(`[toast-ingest] ${locationName} ${businessDateStr}: MenuItem embedding error: ${e.message}`);
    }
  }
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

  // Ensure location node exists (skip re-fetch if node already in Neo4j)
  const locExists = await query<{ exists: boolean }>(
    'RETURN exists((n:ToastLocation {guid: $guid})) AS exists', { guid: locationGuid }
  ).then(r => r[0]?.exists ?? false).catch(() => false);

  if (!locExists) {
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

  // Load menu category map for this location (cached per process)
  const categoryMap = await getMenuCategoryMap(locationGuid);

  const toEmbed: Array<{ guid: string; embeddingText: string }> = [];
  const toWrite: TransformedOrder[] = [];

  for (const order of orders) {
    if (order.deleted) continue;
    const transformed = transformOrder(order, locationName, locationGuid, categoryMap);
    toWrite.push(transformed);
    if (embeddings && !order.voided) {
      toEmbed.push({
        guid: order.guid,
        embeddingText: buildOrderEmbeddingText(transformed),
      });
    }
  }

  // Batch write all orders in one query — eliminates 100 sequential session round trips
  if (toWrite.length > 0) {
    try {
      await write(TOAST_QUERIES.upsertOrderBatch, { orders: toWrite });
    } catch (e: any) {
      errors.push(`batch write: ${e.message}`);
      console.error(`[toast-ingest] ${locationName} ${businessDateStr}: batch write error: ${e.message}`);
    }

    // Write MenuItem nodes + INCLUDES edges from selections
    await persistMenuItems(locationName, businessDateStr, toWrite, embeddings, errors);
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
export async function backfillHistory(
  days = 7,
  onProgress?: (msg: string) => void,
  skipDays = 0,
): Promise<void> {
  const today = new Date();
  const dates: number[] = [];
  for (let i = skipDays + 1; i <= skipDays + days; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    dates.push(dateToBusinessDate(d));
  }
  console.log(`[toast-ingest] Backfilling ${days} days sequentially`);
  let totalOrders = 0;
  for (let idx = 0; idx < dates.length; idx++) {
    const businessDate = dates[idx];
    const result = await ingestAllLocations(businessDate, true);
    const dayOrders = Object.values(result).reduce((s: any, r: any) => s + (r.orders || 0), 0);
    totalOrders += dayOrders;
    const msg = `[${idx + 1}/${dates.length}] ${businessDate}: ${dayOrders} orders (total so far: ${totalOrders})`;
    console.log(`[toast-ingest] ${msg}`);
    onProgress?.(msg);
  }
  const done = `Backfill complete: ${days} days, ${totalOrders} total orders`;
  console.log(`[toast-ingest] ${done}`);
  onProgress?.(done);
}
