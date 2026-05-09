// Diagnostic: figure out WHY the Finance agent is slow.
// Times every tool the Finance agent calls, then snapshots Mongo + Neo4j
// pressure indicators (connection count, current ops, query plan).
// Read-only — touches the DBs the live service touches, no writes.
import 'dotenv/config';
import { getDb, closeMongo } from '../src/db/mongo.js';
import { getDriver, closeDriver } from '../src/graph/driver.js';
import { searchR365 } from '../src/r365/embeddings.js';
import { getR365RowsInRange } from '../src/r365/store.js';
import { runReconciliation } from '../src/reconciliation/engine.js';
import { generateQueryEmbedding } from '../src/graph/embeddings.js';

interface Timing { label: string; ms: number; detail?: string; }

async function time<T>(label: string, fn: () => Promise<T>): Promise<{ result: T; timing: Timing }> {
  const t0 = Date.now();
  const result = await fn();
  const ms = Date.now() - t0;
  return { result, timing: { label, ms } };
}

async function main() {
  const timings: Timing[] = [];

  // ─── 1. DB connect cost (cold) ──────────────────────────────────────────
  const t0 = Date.now();
  const db = await getDb();
  timings.push({ label: 'mongo connect (cold)', ms: Date.now() - t0 });

  const t1 = Date.now();
  const driver = getDriver();
  await driver.verifyConnectivity();
  timings.push({ label: 'neo4j connect+verify (cold)', ms: Date.now() - t1 });

  // ─── 2. Mongo serverStatus — connections + opcounters ───────────────────
  const ss: any = await db.command({ serverStatus: 1 });
  const connections = ss.connections;
  const opcounters  = ss.opcounters;
  const networkBytes = ss.network;
  console.log(`\n─── Mongo serverStatus ───`);
  console.log(`  connections.current:    ${connections.current}`);
  console.log(`  connections.available:  ${connections.available}`);
  console.log(`  connections.totalCreated:${connections.totalCreated}`);
  console.log(`  opcounters:             query=${opcounters.query} insert=${opcounters.insert} update=${opcounters.update}`);
  console.log(`  network bytesIn:         ${(networkBytes.bytesIn/1e9).toFixed(2)} GB`);
  console.log(`  uptime:                  ${(ss.uptime/3600).toFixed(1)} hours`);

  // ─── 3. Mongo currentOp — anything running > 1s ─────────────────────────
  const currentOp: any = await db.admin().command({ currentOp: 1, $all: false });
  const longOps = (currentOp.inprog as any[]).filter(o => (o.secs_running ?? 0) >= 1 && o.op !== 'none');
  console.log(`\n─── Mongo currentOp (active >= 1s) ───`);
  if (longOps.length === 0) console.log('  (no long-running ops)');
  for (const o of longOps.slice(0, 5)) console.log(`  ${o.op} ${o.ns} secs=${o.secs_running} desc=${(o.desc ?? '').slice(0,40)}`);

  // ─── 4. Mongo: slow queries from the system.profile if enabled ──────────
  try {
    const profileLevel = await db.command({ profile: -1 });
    console.log(`\n─── Mongo profiler ───`);
    console.log(`  level:                   ${profileLevel.was} (0=off, 1=slow, 2=all)`);
    console.log(`  slowms:                  ${profileLevel.slowms ?? 100}`);
    if (profileLevel.was > 0) {
      const slow = await db.collection('system.profile')
        .find({ ts: { $gte: new Date(Date.now() - 30 * 60_000) } })
        .sort({ ts: -1 }).limit(5).toArray();
      console.log(`  slow ops in last 30 min: ${slow.length}`);
      for (const s of slow) console.log(`    ${(s as any).ns} ${(s as any).op} ${(s as any).millis}ms`);
    } else {
      console.log(`  (profiler off — can't see historical slow queries; relying on live timings below)`);
    }
  } catch (e: any) {
    console.log(`  profiler probe failed: ${e?.message ?? e}`);
  }

  // ─── 5. Neo4j: db status + index health ─────────────────────────────────
  const session = driver.session();
  try {
    const dbInfo = await session.run('CALL dbms.queryJmx("org.neo4j:*") YIELD name, attributes RETURN name, attributes LIMIT 5');
    console.log(`\n─── Neo4j ${dbInfo.records.length} JMX entries (sample) ───`);
    const indexes = await session.run('SHOW INDEXES YIELD name, type, populationPercent, state, owningConstraint, labelsOrTypes WHERE state <> "ONLINE" OR populationPercent < 100 RETURN name, type, state, populationPercent, labelsOrTypes');
    if (indexes.records.length === 0) console.log(`  all indexes ONLINE @ 100%`);
    else for (const r of indexes.records) console.log(`  ⚠ ${r.get('name')}: state=${r.get('state')} pop=${r.get('populationPercent')}%`);
  } finally { await session.close(); }

  // ─── 6. PROFILE the actual Finance tool calls ────────────────────────────
  // Each tool invoked the way the Finance agent invokes it. Repeat each twice
  // — first call is "cold" (hits real backend), second exercises the in-memory
  // cache. The latency the user feels is the FIRST call when cache is empty.

  const today  = new Date();
  const week   = new Date(today.getTime() - 7 * 24 * 3600 * 1000);
  const yyyymmdd = (d: Date) => d.toISOString().slice(0, 10);

  console.log(`\n─── tool latency (cold then warm) ───`);

  // 6a. search_r365 — Voyage embedding + Neo4j vector query
  for (const pass of ['cold', 'warm']) {
    const r = await time(`search_r365 (${pass})`, () => searchR365('locations with high paidout last week', 10));
    timings.push({ ...r.timing, detail: `${(r.result as any[]).length} results` });
  }

  // 6b. generateQueryEmbedding alone — isolate Voyage cost
  for (const pass of ['cold', 'warm']) {
    const r = await time(`voyage embed (${pass})`, () => generateQueryEmbedding('locations with high paidout last week'));
    timings.push({ ...r.timing, detail: `${(r.result as number[]).length}d vector` });
  }

  // 6c. get_r365_window — Mongo aggregation across all locations for 7 days
  for (const pass of ['cold', 'warm']) {
    const r = await time(`get_r365_window 7d (${pass})`, () => getR365RowsInRange(yyyymmdd(week), yyyymmdd(today)));
    timings.push({ ...r.timing, detail: `${(r.result as any[]).length} rows` });
  }

  // 6d. get_reconciliation — full pipeline (Toast + R365 + match)
  for (const pass of ['cold', 'warm']) {
    const r = await time(`get_reconciliation 7d (${pass})`, () => runReconciliation(7));
    const cells = (r.result as any).records.length;
    timings.push({ ...r.timing, detail: `${cells} cells` });
  }

  // ─── 7. raw round-trip cost: simplest possible Mongo + Neo4j queries ────
  for (const pass of ['cold', 'warm']) {
    const r1 = await time(`mongo ping (${pass})`, () => db.command({ ping: 1 }));
    timings.push(r1.timing);
    const s2 = driver.session();
    try {
      const r2 = await time(`neo4j RETURN 1 (${pass})`, async () => { await s2.run('RETURN 1'); });
      timings.push(r2.timing);
    } finally { await s2.close(); }
  }

  // ─── 8. summary table ───────────────────────────────────────────────────
  console.log(`\n─── timing summary ───`);
  console.log('  ' + 'tool'.padEnd(36) + 'ms'.padStart(8) + '  detail');
  console.log('  ' + '-'.repeat(36) + ' ' + '-'.repeat(8) + '  ' + '-'.repeat(28));
  for (const t of timings) {
    console.log('  ' + t.label.padEnd(36) + String(t.ms).padStart(8) + '  ' + (t.detail ?? ''));
  }
}

main()
  .catch(e => { console.error('FAILED:', e); process.exitCode = 1; })
  .finally(async () => {
    await closeMongo().catch(() => {});
    await closeDriver().catch(() => {});
  });
