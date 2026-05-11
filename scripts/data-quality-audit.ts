// Data Quality Audit — runs end-to-end checks against the production
// data layer (Mongo + Neo4j) and emits a structured report.
//
// Sections:
//   1. Counts          — top-line volumes per source
//   2. Freshness       — last-update timestamp per source
//   3. R365 coherence  — DSS health across last 30 days, chain-wide and
//                        spotlight on Islamorada (chronic backlog)
//   4. Toast↔R365 reconciliation — match rate per location
//   5. Email pipeline  — accounts, embedded vs unembedded, reauth needs
//   6. Conversation graph — turn count, citation edges
//
// Usage:
//   MONGO_URI=$(gcloud secrets versions access latest --secret=cao-mongo-uri ...) \
//     npx tsx scripts/data-quality-audit.ts

import 'dotenv/config';
import { query } from '../src/graph/driver.js';
import { getDb } from '../src/db/mongo.js';
import { checkDataCoherence } from '../src/reconciliation/coherence.js';
import { runReconciliation } from '../src/reconciliation/engine.js';

const fmtUSD = (n: number) => `$${(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtPct = (n: number) => `${(n * 100).toFixed(1)}%`;
const today  = new Date().toISOString().slice(0, 10);
const daysAgo = (d: number) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);

function header(title: string): void {
  const bar = '═'.repeat(80);
  console.log('\n' + bar);
  console.log('  ' + title);
  console.log(bar);
}
function sub(title: string): void {
  console.log('\n── ' + title + ' ──');
}

async function section1Counts(): Promise<void> {
  header('1. COUNTS — top-line volumes per data source');
  const db = await getDb();

  // Mongo
  sub('MongoDB');
  const colls = await db.listCollections().toArray();
  const focus = ['users', 'emailAccounts', 'emails', 'oauth_tokens', 'r365_rows', 'winin_proposals', 'compliance_items'];
  const counts: Record<string, number> = {};
  await Promise.all(focus.map(async name => {
    if (colls.find(c => c.name === name)) {
      counts[name] = await db.collection(name).countDocuments();
    } else {
      counts[name] = -1;
    }
  }));
  for (const [name, n] of Object.entries(counts)) {
    console.log(`  ${name.padEnd(22)} ${n === -1 ? '(missing)' : n.toLocaleString()}`);
  }

  // Per-bakery R365 + labor + cash collections
  sub('Per-bakery collections');
  const allColls = colls.map(c => c.name).sort();
  const r365Colls  = allColls.filter(n => n.startsWith('r365_'));
  const laborColls = allColls.filter(n => n.startsWith('toast_labor_'));
  const cashColls  = allColls.filter(n => n.startsWith('toast_cash_'));
  console.log(`  r365_*     ${r365Colls.length} collections`);
  console.log(`  toast_labor_* ${laborColls.length} collections`);
  console.log(`  toast_cash_*  ${cashColls.length} collections`);

  // Neo4j node counts
  sub('Neo4j node labels');
  const labels = ['ToastOrder', 'MenuItem', 'R365DaySummary', 'Email', 'Conversation', 'ConversationTurn', 'LocationMention'];
  for (const label of labels) {
    const r = await query<{ n: any }>(`MATCH (n:${label}) RETURN count(n) AS n`);
    const n = Number(r[0]?.n?.toNumber?.() ?? r[0]?.n ?? 0);
    console.log(`  :${label.padEnd(20)} ${n.toLocaleString()}`);
  }

  // Neo4j relationship counts (the "noun graph")
  sub('Neo4j relationship types');
  const rels = ['HAS_TURN', 'CITES_EMAIL', 'CITES_ORDER', 'CITES_R365', 'MENTIONS_LOCATION', 'INCLUDES'];
  for (const t of rels) {
    const r = await query<{ n: any }>(`MATCH ()-[r:${t}]->() RETURN count(r) AS n`);
    const n = Number(r[0]?.n?.toNumber?.() ?? r[0]?.n ?? 0);
    console.log(`  [:${t.padEnd(20)}] ${n.toLocaleString()}`);
  }
}

async function section2Freshness(): Promise<void> {
  header('2. FRESHNESS — how stale is each source?');

  // Toast: latest businessDate from Neo4j
  sub('Toast POS');
  const toast = await query<{ d: any; c: any }>(`
    MATCH (o:ToastOrder)
    RETURN max(o.businessDate) AS d, count(o) AS c
  `);
  const toastDate  = Number(toast[0]?.d?.toNumber?.() ?? toast[0]?.d ?? 0);
  const toastCount = Number(toast[0]?.c?.toNumber?.() ?? toast[0]?.c ?? 0);
  console.log(`  latest businessDate: ${toastDate}`);
  console.log(`  total orders: ${toastCount.toLocaleString()}`);

  // R365: latest reportDate via Mongo
  sub('R365 (MongoDB r365_rows)');
  const db = await getDb();
  const latestR365 = await db.collection('r365_rows').find({}).sort({ date: -1 }).limit(1).toArray();
  if (latestR365.length > 0) {
    console.log(`  latest date: ${latestR365[0].date}`);
    console.log(`  total rows:  ${(await db.collection('r365_rows').countDocuments()).toLocaleString()}`);
  } else {
    console.log('  (empty)');
  }

  // Email: latest receivedAt
  sub('Email');
  const emails = await query<{ d: any; c: any; e: any }>(`
    MATCH (e:Email)
    RETURN max(e.receivedAt) AS d, count(e) AS c, count(CASE WHEN e.embedding IS NULL THEN 1 END) AS e
  `);
  const emailDate    = emails[0]?.d ?? null;
  const emailCount   = Number(emails[0]?.c?.toNumber?.() ?? emails[0]?.c ?? 0);
  const noEmbedCount = Number(emails[0]?.e?.toNumber?.() ?? emails[0]?.e ?? 0);
  console.log(`  latest receivedAt: ${emailDate}`);
  console.log(`  total emails: ${emailCount.toLocaleString()}`);
  console.log(`  unembedded:   ${noEmbedCount.toLocaleString()} ${noEmbedCount > 0 ? '⚠' : '✓'}`);
}

async function section3R365Coherence(): Promise<void> {
  header('3. R365 COHERENCE — DSS health, chain-wide + Islamorada spotlight');

  sub('Chain-wide, last 30 days');
  const chain = await checkDataCoherence({ dateFrom: daysAgo(30), dateTo: today });
  console.log(`  Date range:           ${chain.dateRange.from} → ${chain.dateRange.to}`);
  console.log(`  Total rows checked:   ${chain.summary.totalRows}`);
  console.log(`  Approved:             ${chain.summary.approvedRows} (${fmtPct(chain.summary.approvedRows / chain.summary.totalRows)})`);
  console.log(`  With deposit filled:  ${chain.summary.withDeposit} (${fmtPct(chain.summary.withDeposit / chain.summary.totalRows)})`);
  console.log(`  Toast-matched:        ${chain.summary.toastMatched} (${fmtPct(chain.summary.toastMatched / chain.summary.totalRows)})`);
  console.log(`  COHERENT ROWS:        ${chain.summary.coherentRows} (${fmtPct(chain.summary.coherenceRate)})`);
  console.log(`  Chain overShort sum:  ${fmtUSD(chain.summary.chainwideOverShort)}`);
  console.log(`  Locations w/ negative: ${chain.summary.locationsNegative}`);
  console.log(`  Locations w/ positive: ${chain.summary.locationsPositive}`);
  console.log(`  Pattern:              ${chain.summary.chainwidePattern.toUpperCase()}`);
  console.log('');
  console.log('  📋 INTERPRETATION:');
  for (const line of chain.summary.interpretation.match(/.{1,90}(\s|$)/g) || [chain.summary.interpretation]) {
    console.log('     ' + line.trim());
  }

  sub('Per-location health (worst coherence first)');
  console.log(`  ${'Location'.padEnd(16)} ${'Rows'.padStart(5)} ${'Coher%'.padStart(7)} ${'OverShort'.padStart(12)} ${'OS%'.padStart(6)}  Top flag counts`);
  for (const loc of chain.byLocation) {
    const flagSummary = Object.entries(loc.flags)
      .filter(([_, n]) => n > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([f, n]) => `${f}:${n}`)
      .join(' ');
    console.log(`  ${loc.location.padEnd(16)} ${String(loc.rowCount).padStart(5)} ${fmtPct(loc.coherenceRate).padStart(7)} ${fmtUSD(loc.overShort).padStart(12)} ${loc.overShortPct.toFixed(1).padStart(5)}%  ${flagSummary}`);
  }

  sub('Spotlight: Islamorada (chronic backlog)');
  const isla = await checkDataCoherence({ location: 'Islamorada', dateFrom: daysAgo(30), dateTo: today });
  console.log(`  Rows:                 ${isla.summary.totalRows}`);
  console.log(`  Coherence rate:       ${fmtPct(isla.summary.coherenceRate)}`);
  console.log(`  Approved:             ${isla.summary.approvedRows}`);
  console.log(`  With deposit:         ${isla.summary.withDeposit}`);
  console.log(`  Toast matched:        ${isla.summary.toastMatched}`);
  console.log(`  OverShort total:      ${fmtUSD(isla.summary.chainwideOverShort)}`);
  console.log('');
  console.log('  📋 ISLAMORADA INTERPRETATION:');
  for (const line of isla.summary.interpretation.match(/.{1,90}(\s|$)/g) || [isla.summary.interpretation]) {
    console.log('     ' + line.trim());
  }

  if (isla.rows.length > 0) {
    console.log('\n  Sample incoherent rows (top 5 by |overShort|):');
    const incoh = isla.rows.filter(r => !r.coherent).sort((a, b) => Math.abs(b.overShort) - Math.abs(a.overShort)).slice(0, 5);
    for (const r of incoh) {
      console.log(`    ${r.date}  ${r.status.padEnd(12)}  net=${fmtUSD(r.netSales).padStart(10)}  dep=${fmtUSD(r.totalDeposit).padStart(10)}  os=${fmtUSD(r.overShort).padStart(10)}  flags=[${r.flags.join(', ')}]`);
    }
  }
}

async function section4Reconciliation(): Promise<void> {
  header('4. TOAST↔R365 RECONCILIATION — sales-side match rate');

  const recon = await runReconciliation(30);
  sub(`Window: ${recon.dateRange.from} → ${recon.dateRange.to}`);
  console.log(`  matched:        ${recon.byStatus.matched}`);
  console.log(`  discrepancy:    ${recon.byStatus.discrepancy}`);
  console.log(`  r365_pending:   ${recon.byStatus.r365_pending}`);
  console.log(`  missing_r365:   ${recon.byStatus.missing_r365}`);
  console.log(`  missing_toast:  ${recon.byStatus.missing_toast}`);

  sub('Worst per-location match rates');
  for (const loc of recon.byLocation.slice(0, 20)) {
    const worst = loc.worstDelta != null ? ` worst: ${loc.worstDate} delta=${fmtUSD(loc.worstDelta)}` : '';
    console.log(`  ${loc.location.padEnd(16)} match=${fmtPct(loc.matchRate / 100)}  totalDelta=${fmtUSD(loc.totalDelta)}${worst}`);
  }
}

async function section5EmailPipeline(): Promise<void> {
  header('5. EMAIL PIPELINE — accounts, embeddings, reauth');

  const db = await getDb();
  const accounts = await db.collection('emailAccounts').find({}).toArray();

  sub(`Email accounts: ${accounts.length}`);
  for (const a of accounts) {
    const reauth = a.needsReauth ? '⚠ REAUTH NEEDED' : '✓';
    const lastErr = a.lastRefreshError ? `  err: ${a.lastRefreshError.slice(0, 50)}` : '';
    console.log(`  ${(a.label || '?').padEnd(30)} ${(a.address || '?').padEnd(40)} ${reauth}${lastErr}`);
  }

  sub('Embedding coverage');
  const total = await db.collection('emails').countDocuments();
  const embedQ = await query<{ c: any }>(`MATCH (e:Email) WHERE e.embedding IS NOT NULL RETURN count(e) AS c`);
  const embedded = Number(embedQ[0]?.c?.toNumber?.() ?? embedQ[0]?.c ?? 0);
  console.log(`  total emails: ${total.toLocaleString()}`);
  console.log(`  embedded:     ${embedded.toLocaleString()} ${total > 0 ? `(${fmtPct(embedded / total)})` : ''}`);
  if (total > embedded) {
    console.log(`  ⚠ ${(total - embedded).toLocaleString()} unembedded — run /api/admin/reembed-emails`);
  }
}

async function section6ConversationGraph(): Promise<void> {
  header('6. CONVERSATION GRAPH — semantic memory health');

  sub('Volume');
  const conv = await query<{ n: any }>(`MATCH (c:Conversation) RETURN count(c) AS n`);
  const turns = await query<{ n: any }>(`MATCH (t:ConversationTurn) RETURN count(t) AS n`);
  const userTurns = await query<{ n: any }>(`MATCH (t:ConversationTurn {role: 'user'}) RETURN count(t) AS n`);
  const asstTurns = await query<{ n: any }>(`MATCH (t:ConversationTurn {role: 'assistant'}) RETURN count(t) AS n`);
  const embedded = await query<{ n: any }>(`MATCH (t:ConversationTurn) WHERE t.embedding IS NOT NULL RETURN count(t) AS n`);
  console.log(`  conversations:    ${Number(conv[0]?.n?.toNumber?.() ?? 0)}`);
  console.log(`  turns:            ${Number(turns[0]?.n?.toNumber?.() ?? 0)}`);
  console.log(`    user:           ${Number(userTurns[0]?.n?.toNumber?.() ?? 0)}`);
  console.log(`    assistant:      ${Number(asstTurns[0]?.n?.toNumber?.() ?? 0)}`);
  console.log(`    embedded:       ${Number(embedded[0]?.n?.toNumber?.() ?? 0)} (assistant turns only)`);

  sub('Citation edges (assistant turns linked to operational nouns)');
  const citeEmail = await query<{ n: any }>(`MATCH ()-[:CITES_EMAIL]->() RETURN count(*) AS n`);
  const citeOrder = await query<{ n: any }>(`MATCH ()-[:CITES_ORDER]->() RETURN count(*) AS n`);
  const citeR365  = await query<{ n: any }>(`MATCH ()-[:CITES_R365]->() RETURN count(*) AS n`);
  const mentLoc   = await query<{ n: any }>(`MATCH ()-[:MENTIONS_LOCATION]->() RETURN count(*) AS n`);
  console.log(`  CITES_EMAIL:      ${Number(citeEmail[0]?.n?.toNumber?.() ?? 0)}`);
  console.log(`  CITES_ORDER:      ${Number(citeOrder[0]?.n?.toNumber?.() ?? 0)}`);
  console.log(`  CITES_R365:       ${Number(citeR365[0]?.n?.toNumber?.() ?? 0)}`);
  console.log(`  MENTIONS_LOCATION ${Number(mentLoc[0]?.n?.toNumber?.() ?? 0)}`);
}

async function main() {
  console.log(`\n  CAO Bakery — Data Quality Audit`);
  console.log(`  Run at: ${new Date().toISOString()}`);
  console.log(`  Primary window: ${daysAgo(30)} → ${today}`);

  try {
    await section1Counts();
    await section2Freshness();
    await section3R365Coherence();
    await section4Reconciliation();
    await section5EmailPipeline();
    await section6ConversationGraph();
  } catch (err: any) {
    console.error('\n[audit] FATAL:', err.stack || err.message);
    process.exit(1);
  }

  console.log('\n' + '═'.repeat(80));
  console.log('  ✓ Audit complete');
  console.log('═'.repeat(80) + '\n');
  process.exit(0);
}

main();
