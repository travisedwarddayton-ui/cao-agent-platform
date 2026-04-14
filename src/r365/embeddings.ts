// R365 VoyageAI embeddings — Neo4j vector store for R365DaySummary nodes
// Each daily row per location gets a 512-dim embedding so agents can do
// semantic search: "worst labor weeks", "high-guest weekends", "Islamorada dips"

import { write, query } from '../graph/driver.js';
import { generateEmbeddingsBatch, generateQueryEmbedding } from '../graph/embeddings.js';
import type { R365DailySalesRow } from './types.js';

// ─── Schema ───────────────────────────────────────────────────────────────────

export async function initR365Schema(): Promise<void> {
  const stmts = [
    // Composite key: one node per (location, date)
    `CREATE CONSTRAINT r365_day_key IF NOT EXISTS FOR (n:R365DaySummary) REQUIRE (n.location, n.date) IS NODE KEY`,
    `CREATE INDEX r365_location IF NOT EXISTS FOR (n:R365DaySummary) ON (n.location)`,
    `CREATE INDEX r365_date    IF NOT EXISTS FOR (n:R365DaySummary) ON (n.date)`,
    // 512-dim cosine vector index matching email + Toast order indexes
    `CREATE VECTOR INDEX r365_embedding IF NOT EXISTS FOR (n:R365DaySummary) ON n.embedding OPTIONS {indexConfig: {\`vector.dimensions\`: 512, \`vector.similarity_function\`: 'cosine'}}`,
  ];
  for (const stmt of stmts) {
    await write(stmt, {}).catch(() => {}); // ignore if already exists
  }
  console.log('[r365-schema] initialized');
}

// ─── Embedding text ───────────────────────────────────────────────────────────

/**
 * Build a rich text description of one R365 daily row for embedding.
 * Captures: location, date, day-of-week, sales, labor, guests, avg check.
 */
export function buildR365EmbeddingText(row: R365DailySalesRow): string {
  const d = new Date(row.date);
  const dayOfWeek = !isNaN(d.getTime())
    ? d.toLocaleDateString('en-US', { weekday: 'long' })
    : '';
  const avgCheck = row.guestCount > 0
    ? `$${(row.netSales / row.guestCount).toFixed(2)}`
    : null;

  const paidout = row.paidoutTotal ?? 0;
  const cashReconciliation = paidout > 0
    ? `Expected Deposit: $${(row.netSales - paidout).toFixed(2)}`
    : null;

  const parts: (string | null)[] = [
    '[R365 Daily Summary]',
    `Location: ${row.location}`,
    `Date: ${row.date}${dayOfWeek ? ' ' + dayOfWeek : ''}`,
    `Net Sales: $${row.netSales.toFixed(2)}`,
    `Guest Count: ${row.guestCount}`,
    row.laborCost  > 0   ? `Labor Cost: $${row.laborCost.toFixed(2)}`    : null,
    row.laborPct   > 0   ? `Labor %: ${row.laborPct.toFixed(1)}%`         : null,
    row.laborHours > 0   ? `Labor Hours: ${row.laborHours.toFixed(1)}`    : null,
    avgCheck              ? `Avg Check: ${avgCheck}`                       : null,
    paidout        > 0   ? `Paidout: $${paidout.toFixed(2)}`              : null,
    cashReconciliation,
    row.overShort !== 0  ? `Over/Short: $${row.overShort.toFixed(2)}`     : null,
    `Status: ${row.status}`,
  ];

  return parts.filter(Boolean).join(' | ');
}

// ─── Embed + upsert ───────────────────────────────────────────────────────────

/**
 * Embed a batch of R365 rows and upsert R365DaySummary nodes in Neo4j.
 * Called automatically from appendR365Rows on every ingest.
 */
export async function embedR365Rows(rows: R365DailySalesRow[]): Promise<number> {
  if (rows.length === 0) return 0;

  const BATCH = 128; // Voyage AI batch limit
  let stored = 0;

  for (let i = 0; i < rows.length; i += BATCH) {
    const slice = rows.slice(i, i + BATCH);
    const texts = slice.map(buildR365EmbeddingText);
    const vectors = await generateEmbeddingsBatch(texts);

    // Single UNWIND write — one Neo4j round-trip for the whole sub-batch
    const batch = slice.map((row, j) => ({
      location:       row.location,
      date:           row.date,
      netSales:       row.netSales,
      laborCost:      row.laborCost,
      laborHours:     row.laborHours,
      laborPct:       row.laborPct,
      guestCount:     row.guestCount,
      paidoutTotal:   row.paidoutTotal   ?? 0,
      overShort:      row.overShort      ?? 0,
      locationNumber: row.locationNumber ?? '',
      status:         row.status,
      embedding:      vectors[j],
    }));
    await write(`
      UNWIND $batch AS r
      MERGE (n:R365DaySummary {location: r.location, date: r.date})
      SET n.netSales       = r.netSales,
          n.laborCost      = r.laborCost,
          n.laborHours     = r.laborHours,
          n.laborPct       = r.laborPct,
          n.guestCount     = r.guestCount,
          n.paidoutTotal   = r.paidoutTotal,
          n.overShort      = r.overShort,
          n.locationNumber = r.locationNumber,
          n.status         = r.status,
          n.embedding      = r.embedding,
          n.updatedAt      = datetime()
    `, { batch });
    stored += slice.length;
  }

  console.log(`[r365-embeddings] Stored ${stored} R365DaySummary embeddings`);
  return stored;
}

// ─── Semantic search ──────────────────────────────────────────────────────────

export interface R365SearchResult {
  location:       string;
  date:           string;
  netSales:       number;
  laborCost:      number;
  laborPct:       number;
  guestCount:     number;
  paidoutTotal:   number;
  overShort:      number;
  locationNumber: string;
  score:          number;
}

/**
 * Semantic search across R365 daily summaries.
 * Examples: "locations with high labor costs last month",
 *           "worst guest count Sundays", "Islamorada revenue dips"
 */
export async function searchR365(
  queryText: string,
  topK = 10,
): Promise<R365SearchResult[]> {
  const queryVector = await generateQueryEmbedding(queryText);
  return query<R365SearchResult>(`
    CALL db.index.vector.queryNodes('r365_embedding', $topK, $queryVector)
    YIELD node AS n, score
    RETURN n.location       AS location,
           n.date           AS date,
           n.netSales       AS netSales,
           n.laborCost      AS laborCost,
           n.laborPct       AS laborPct,
           n.guestCount     AS guestCount,
           n.paidoutTotal   AS paidoutTotal,
           n.overShort      AS overShort,
           n.locationNumber AS locationNumber,
           score
    ORDER BY score DESC
  `, { topK, queryVector });
}
