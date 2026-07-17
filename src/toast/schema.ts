// Neo4j schema for Toast POS data
// Graph: Chain → Location → Order → Check → Selection → MenuItem
//                                          └→ Payment
//                                          └→ Employee (server)

import neo4j from 'neo4j-driver';
import { write, query } from '../graph/driver.js';

export async function initToastSchema(): Promise<void> {
  const constraints = [
    'CREATE CONSTRAINT toast_location_guid IF NOT EXISTS FOR (n:ToastLocation) REQUIRE n.guid IS UNIQUE',
    'CREATE CONSTRAINT toast_order_guid IF NOT EXISTS FOR (n:ToastOrder) REQUIRE n.guid IS UNIQUE',
    'CREATE CONSTRAINT toast_menuitem_guid IF NOT EXISTS FOR (n:MenuItem) REQUIRE n.guid IS UNIQUE',
    'CREATE CONSTRAINT toast_employee_guid IF NOT EXISTS FOR (n:ToastEmployee) REQUIRE n.guid IS UNIQUE',
  ];
  const indexes = [
    'CREATE INDEX toast_order_businessDate IF NOT EXISTS FOR (n:ToastOrder) ON (n.businessDate)',
    // Composite: almost every analytics query filters businessDate range + NOT voided
    'CREATE INDEX toast_order_date_voided IF NOT EXISTS FOR (n:ToastOrder) ON (n.businessDate, n.voided)',
    'CREATE INDEX toast_order_location IF NOT EXISTS FOR (n:ToastOrder) ON (n.locationName)',
    'CREATE INDEX toast_order_source IF NOT EXISTS FOR (n:ToastOrder) ON (n.source)',
    'CREATE INDEX toast_menuitem_name IF NOT EXISTS FOR (n:MenuItem) ON (n.name)',
    'CREATE VECTOR INDEX toast_order_embedding IF NOT EXISTS FOR (n:ToastOrder) ON n.embedding OPTIONS {indexConfig: {`vector.dimensions`: 512, `vector.similarity_function`: "cosine"}}',
    'CREATE VECTOR INDEX toast_menuitem_embedding IF NOT EXISTS FOR (n:MenuItem) ON n.embedding OPTIONS {indexConfig: {`vector.dimensions`: 512, `vector.similarity_function`: "cosine"}}',
  ];

  for (const stmt of [...constraints, ...indexes]) {
    await write(stmt, {}).catch(() => {}); // ignore if already exists
  }
  console.log('[toast-schema] initialized');
}

export const TOAST_QUERIES = {
  upsertLocation: `
    MERGE (l:ToastLocation {guid: $guid})
    SET l.name = $name,
        l.city = $city,
        l.state = $state,
        l.address = $address,
        l.timezone = $timezone,
        l.firstBusinessDate = $firstBusinessDate,
        l.updatedAt = datetime()
    RETURN l`,

  upsertOrder: `
    MERGE (o:ToastOrder {guid: $guid})
    SET o.businessDate    = $businessDate,
        o.openedDate      = $openedDate,
        o.closedDate      = $closedDate,
        o.source          = $source,
        o.diningOption    = $diningOption,
        o.totalAmount     = $totalAmount,
        o.taxAmount       = $taxAmount,
        o.tipAmount       = $tipAmount,
        o.discountAmount  = $discountAmount,
        o.netRevenue      = $netRevenue,
        o.itemCount       = $itemCount,
        o.guestCount      = $guestCount,
        o.paymentTypes    = $paymentTypes,
        o.topItems        = $topItems,
        o.locationName    = $locationName,
        o.locationGuid    = $locationGuid,
        o.serverName      = $serverName,
        o.voided          = $voided
    WITH o
    MATCH (l:ToastLocation {guid: $locationGuid})
    MERGE (l)-[:HAS_ORDER]->(o)
    RETURN o`,

  // Batch upsert — one query per location instead of one per order.
  // Reduces 100 Neo4j round trips to 1, eliminating the session-open overhead bottleneck.
  upsertOrderBatch: `
    UNWIND $orders AS order
    MERGE (o:ToastOrder {guid: order.guid})
    SET o.businessDate    = order.businessDate,
        o.openedDate      = order.openedDate,
        o.closedDate      = order.closedDate,
        o.source          = order.source,
        o.diningOption    = order.diningOption,
        o.totalAmount     = order.totalAmount,
        o.taxAmount       = order.taxAmount,
        o.tipAmount       = order.tipAmount,
        o.discountAmount  = order.discountAmount,
        o.netRevenue      = order.netRevenue,
        o.itemCount       = order.itemCount,
        o.guestCount      = order.guestCount,
        o.paymentTypes    = order.paymentTypes,
        o.topItems        = order.topItems,
        o.locationName    = order.locationName,
        o.locationGuid    = order.locationGuid,
        o.serverName      = order.serverName,
        o.voided          = order.voided
    WITH o, order
    MATCH (l:ToastLocation {guid: order.locationGuid})
    MERGE (l)-[:HAS_ORDER]->(o)`,

  upsertMenuItem: `
    MERGE (m:MenuItem {guid: $guid})
    SET m.name        = $name,
        m.category    = $category,
        m.menu        = $menu,
        m.price       = $price,
        m.locationGuid = $locationGuid
    RETURN m`,

  // Batch upsert MenuItem nodes by display name (selections have no stable item guid).
  // Categories are SET on every ingest (not just ON CREATE) so a corrected
  // category map propagates to existing nodes — needed because the original
  // ingest mis-read Toast's menuGroups field and locked every node at "Other".
  upsertMenuItemBatch: `
    UNWIND $items AS item
    MERGE (m:MenuItem {name: item.name})
    ON CREATE SET m.createdAt = datetime()
    SET m.category = item.category,
        m.menuName = item.menuName,
        m.updatedAt = datetime()`,

  linkOrderToItem: `
    MATCH (o:ToastOrder {guid: $orderGuid})
    MATCH (m:MenuItem {guid: $itemGuid})
    MERGE (o)-[r:INCLUDES]->(m)
    SET r.quantity = $quantity,
        r.totalPrice = $totalPrice
    RETURN r`,

  // Batch create INCLUDES edges from orders to menu items
  linkOrderItemsBatch: `
    UNWIND $rows AS row
    MATCH (o:ToastOrder {guid: row.orderGuid})
    MATCH (m:MenuItem {name: row.itemName})
    MERGE (o)-[r:INCLUDES]->(m)
    SET r.quantity   = row.quantity,
        r.totalPrice = row.totalPrice`,

  setOrderEmbedding: `
    MATCH (o:ToastOrder {guid: $guid})
    SET o.embedding = $embedding
    RETURN o`,

  // ── Menu analytics ──────────────────────────────────────────────────────────

  // Revenue + quantity breakdown by menu category
  categoryBreakdown: `
    MATCH (o:ToastOrder)-[r:INCLUDES]->(m:MenuItem)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN m.category AS category,
           count(DISTINCT m.name) AS uniqueItems,
           sum(r.quantity) AS totalQty,
           round(sum(r.totalPrice) * 100) / 100 AS totalRevenue
    ORDER BY totalRevenue DESC`,

  // Daily trend for a single menu item
  itemTrend: `
    MATCH (o:ToastOrder)-[r:INCLUDES]->(m:MenuItem {name: $itemName})
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.businessDate AS date,
           sum(r.quantity) AS qty,
           round(sum(r.totalPrice) * 100) / 100 AS revenue
    ORDER BY date ASC`,

  // Item performance per location
  itemByLocation: `
    MATCH (o:ToastOrder)-[r:INCLUDES]->(m:MenuItem {name: $itemName})
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.locationName AS location,
           sum(r.quantity) AS qty,
           round(sum(r.totalPrice) * 100) / 100 AS revenue
    ORDER BY qty DESC`,

  // Semantic search across menu items
  semanticSearchMenuItems: `
    CALL db.index.vector.queryNodes('toast_menuitem_embedding', $topK, $queryVector)
    YIELD node AS m, score
    RETURN m.name AS name, m.category AS category, m.menuName AS menuName, score
    ORDER BY score DESC`,

  // Semantic search across orders
  semanticSearchOrders: `
    CALL db.index.vector.queryNodes('toast_order_embedding', $topK, $queryVector)
    YIELD node AS o, score
    RETURN o.guid AS guid, o.locationName AS location, o.businessDate AS date,
           o.totalAmount AS revenue, o.topItems AS items, o.source AS source,
           o.diningOption AS diningOption, score
    ORDER BY score DESC`,

  // Daily revenue by location
  dailyRevenueByLocation: `
    MATCH (l:ToastLocation)-[:HAS_ORDER]->(o:ToastOrder)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.locationName AS location,
           o.businessDate AS date,
           count(o) AS orders,
           round(round(sum(o.totalAmount - o.taxAmount - o.tipAmount) * 100) / 100 * 100) / 100 AS revenue,
           round(sum(o.tipAmount) * 100) / 100 AS tips,
           round(avg(o.totalAmount - o.taxAmount - o.tipAmount) * 100) / 100 AS avgCheck
    ORDER BY date DESC, revenue DESC`,

  // Top items across all locations
  topItemsInRange: `
    MATCH (l:ToastLocation)-[:HAS_ORDER]->(o:ToastOrder)-[r:INCLUDES]->(m:MenuItem)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN m.name AS item, m.category AS category,
           sum(r.quantity) AS totalQty,
           round(sum(r.totalPrice) * 100) / 100 AS totalRevenue
    ORDER BY totalQty DESC
    LIMIT $limit`,

  // Location performance ranking
  locationRanking: `
    MATCH (l:ToastLocation)-[:HAS_ORDER]->(o:ToastOrder)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.locationName AS location, l.city AS city,
           count(o) AS totalOrders,
           round(round(sum(o.totalAmount - o.taxAmount - o.tipAmount) * 100) / 100 * 100) / 100 AS totalRevenue,
           round(avg(o.totalAmount - o.taxAmount - o.tipAmount) * 100) / 100 AS avgCheck,
           round(sum(o.tipAmount) * 100) / 100 AS totalTips
    ORDER BY totalRevenue DESC`,

  // Order source breakdown (in-restaurant vs online vs delivery)
  orderSourceBreakdown: `
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.source AS source,
           count(o) AS orders,
           round(round(sum(o.totalAmount - o.taxAmount - o.tipAmount) * 100) / 100 * 100) / 100 AS revenue
    ORDER BY orders DESC`,

  // Dining option breakdown (dine-in, take-out, delivery, etc.)
  diningOptionBreakdown: `
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.diningOption AS diningOption,
           count(o) AS orders,
           round(round(sum(o.totalAmount - o.taxAmount - o.tipAmount) * 100) / 100 * 100) / 100 AS revenue
    ORDER BY orders DESC`,

  // Revenue trend (day by day)
  revenueTrend: `
    MATCH (l:ToastLocation)-[:HAS_ORDER]->(o:ToastOrder)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.businessDate AS date,
           count(o) AS orders,
           round(round(sum(o.totalAmount - o.taxAmount - o.tipAmount) * 100) / 100 * 100) / 100 AS revenue
    ORDER BY date ASC`,
};

export async function getOrderSourceBreakdown(startDate: number, endDate: number) {
  return query(TOAST_QUERIES.orderSourceBreakdown, { startDate, endDate });
}

export async function getDiningOptionBreakdown(startDate: number, endDate: number) {
  return query(TOAST_QUERIES.diningOptionBreakdown, { startDate, endDate });
}

export async function getLocationRanking(startDate: number, endDate: number) {
  return query(TOAST_QUERIES.locationRanking, { startDate, endDate });
}

export async function getTopItems(startDate: number, endDate: number, limit = 20) {
  return query(TOAST_QUERIES.topItemsInRange, { startDate, endDate, limit: neo4j.int(limit) });
}

export async function getDailyRevenue(startDate: number, endDate: number) {
  return query(TOAST_QUERIES.dailyRevenueByLocation, { startDate, endDate });
}

export async function getRevenueTrend(startDate: number, endDate: number) {
  return query(TOAST_QUERIES.revenueTrend, { startDate, endDate });
}

export async function getCategoryBreakdown(startDate: number, endDate: number) {
  return query(TOAST_QUERIES.categoryBreakdown, { startDate, endDate });
}

export async function getItemTrend(itemName: string, startDate: number, endDate: number) {
  return query(TOAST_QUERIES.itemTrend, { itemName, startDate, endDate });
}

export async function getItemByLocation(itemName: string, startDate: number, endDate: number) {
  return query(TOAST_QUERIES.itemByLocation, { itemName, startDate, endDate });
}

// Exact chain-wide total for a specific item over a date range — NO limit, NO
// truncation. Case-insensitive substring match on the menu-item name (so
// "croquetas" matches "Croqueta", and sums every matching variant). This is the
// right tool for "how many X sold" questions, where a top-N ranking would risk
// dropping the item.
export async function getItemSales(item: string, startDate: number, endDate: number) {
  // Word-order-independent match: require every significant word (de-pluralized,
  // length >= 3) to appear in the item name. So "guava pastelitos" matches
  // "Pastelitos Guava" and "croquetas" matches every Croqueta variant.
  const words = String(item || '').trim().toLowerCase()
    .split(/\s+/).map(w => w.replace(/s$/, '')).filter(w => w.length >= 3);
  const stem = String(item || '').trim().toLowerCase().replace(/s$/, '');
  const rows: any[] = await query(`
    MATCH (o:ToastOrder)-[r:INCLUDES]->(m:MenuItem)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND (o.voided IS NULL OR o.voided = false)
      AND (
        (size($words) > 0 AND all(w IN $words WHERE toLower(m.name) CONTAINS w))
        OR toLower(m.name) CONTAINS $stem
      )
    RETURN sum(r.quantity) AS totalQty,
           round(sum(r.totalPrice) * 100) / 100 AS totalRevenue,
           collect(DISTINCT m.name)[0..12] AS matchedItems
  `, { startDate, endDate, stem, words });
  const row: any = rows[0] || {};
  const num = (v: any) => Number(v?.toNumber?.() ?? v ?? 0);
  return {
    query: item,
    dateRange: { startDate, endDate },
    totalQty: num(row.totalQty),
    totalRevenue: num(row.totalRevenue),
    matchedItems: row.matchedItems || [],
  };
}

// Real basket-analysis: how often two items are bought in the SAME order.
// Returns exact order counts + co-purchase rates from the order→item graph.
// (This is the graph-native question there was previously no tool for.)
export async function getItemCoPurchase(itemA: string, itemB: string, startDate: number, endDate: number) {
  const words = (s: string) => String(s || '').trim().toLowerCase()
    .split(/\s+/).map(w => w.replace(/s$/, '')).filter(w => w.length >= 3);
  const stem  = (s: string) => String(s || '').trim().toLowerCase().replace(/s$/, '');
  const rows: any[] = await query(`
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND (o.voided IS NULL OR o.voided = false)
    OPTIONAL MATCH (o)-[:INCLUDES]->(ma:MenuItem)
      WHERE (size($wordsA) > 0 AND all(w IN $wordsA WHERE toLower(ma.name) CONTAINS w)) OR toLower(ma.name) CONTAINS $stemA
    WITH o, count(ma) > 0 AS hasA
    OPTIONAL MATCH (o)-[:INCLUDES]->(mb:MenuItem)
      WHERE (size($wordsB) > 0 AND all(w IN $wordsB WHERE toLower(mb.name) CONTAINS w)) OR toLower(mb.name) CONTAINS $stemB
    WITH o, hasA, count(mb) > 0 AS hasB
    RETURN sum(CASE WHEN hasA THEN 1 ELSE 0 END) AS aOrders,
           sum(CASE WHEN hasB THEN 1 ELSE 0 END) AS bOrders,
           sum(CASE WHEN hasA AND hasB THEN 1 ELSE 0 END) AS bothOrders,
           count(o) AS totalOrders
  `, { startDate, endDate, wordsA: words(itemA), stemA: stem(itemA), wordsB: words(itemB), stemB: stem(itemB) });
  const r: any = rows[0] || {};
  const num = (v: any) => Number(v?.toNumber?.() ?? v ?? 0);
  const aOrders = num(r.aOrders), bOrders = num(r.bOrders), both = num(r.bothOrders);
  const pct = (n: number, d: number) => d > 0 ? Math.round((n / d) * 1000) / 10 : 0;
  return {
    itemA, itemB, dateRange: { startDate, endDate },
    aOrders, bOrders, bothOrders: both, totalOrders: num(r.totalOrders),
    pctOfAThatIncludeB: pct(both, aOrders),
    pctOfBThatIncludeA: pct(both, bOrders),
  };
}
