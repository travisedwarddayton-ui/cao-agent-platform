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
    'CREATE INDEX toast_order_location IF NOT EXISTS FOR (n:ToastOrder) ON (n.locationName)',
    'CREATE INDEX toast_order_source IF NOT EXISTS FOR (n:ToastOrder) ON (n.source)',
    'CREATE INDEX toast_menuitem_name IF NOT EXISTS FOR (n:MenuItem) ON (n.name)',
    'CREATE VECTOR INDEX toast_order_embedding IF NOT EXISTS FOR (n:ToastOrder) ON n.embedding OPTIONS {indexConfig: {`vector.dimensions`: 512, `vector.similarity_function`: "cosine"}}',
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

  upsertMenuItem: `
    MERGE (m:MenuItem {guid: $guid})
    SET m.name        = $name,
        m.category    = $category,
        m.menu        = $menu,
        m.price       = $price,
        m.locationGuid = $locationGuid
    RETURN m`,

  linkOrderToItem: `
    MATCH (o:ToastOrder {guid: $orderGuid})
    MATCH (m:MenuItem {guid: $itemGuid})
    MERGE (o)-[r:INCLUDES]->(m)
    SET r.quantity = $quantity,
        r.totalPrice = $totalPrice
    RETURN r`,

  setOrderEmbedding: `
    MATCH (o:ToastOrder {guid: $guid})
    SET o.embedding = $embedding
    RETURN o`,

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
           round(sum(o.totalAmount) * 100) / 100 AS revenue,
           round(sum(o.tipAmount) * 100) / 100 AS tips,
           round(avg(o.totalAmount) * 100) / 100 AS avgCheck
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
           round(sum(o.totalAmount) * 100) / 100 AS totalRevenue,
           round(avg(o.totalAmount) * 100) / 100 AS avgCheck,
           round(sum(o.tipAmount) * 100) / 100 AS totalTips
    ORDER BY totalRevenue DESC`,

  // Order source breakdown (in-restaurant vs online vs delivery)
  orderSourceBreakdown: `
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.source AS source,
           count(o) AS orders,
           round(sum(o.totalAmount) * 100) / 100 AS revenue
    ORDER BY orders DESC`,

  // Dining option breakdown (dine-in, take-out, delivery, etc.)
  diningOptionBreakdown: `
    MATCH (o:ToastOrder)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.diningOption AS diningOption,
           count(o) AS orders,
           round(sum(o.totalAmount) * 100) / 100 AS revenue
    ORDER BY orders DESC`,

  // Revenue trend (day by day)
  revenueTrend: `
    MATCH (l:ToastLocation)-[:HAS_ORDER]->(o:ToastOrder)
    WHERE o.businessDate >= $startDate AND o.businessDate <= $endDate
      AND NOT o.voided
    RETURN o.businessDate AS date,
           count(o) AS orders,
           round(sum(o.totalAmount) * 100) / 100 AS revenue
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
