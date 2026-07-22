// Winin autonomous deposit executor — the missing drainer.
//
// Auto-approved (or human-approved) deposits sit at status='approved' and the
// UI labels them "queued for Citrix execution…". Nothing was ever built to
// drain that queue, so they never posted. This poller is that drainer: every
// tick it finds approved rows and runs the SAME deposit graph the /execute
// endpoint runs (all money-safety gates — amount cap, idempotency/double-post,
// name match, compliance — are enforced inside the graph). Requires
// WININ_EXECUTE_ENABLED=true on the sidecar or every post fail-closes.
//
// Single-user Citrix session → strictly SEQUENTIAL, one deposit at a time, with
// single-flight so ticks never overlap. Mirrors poller.ts / reconcile-poller.ts.
import { wininCustomersCol } from './customer-store.js';
import { runDepositGraphForProposal, preflightCheck } from './approve-and-execute.js';
import type { WininDepositDoc } from './store.js';

const INTERVAL_MS = Number(process.env.WININ_EXECUTOR_INTERVAL_MS) || 60_000;
const FIRST_RUN_DELAY_MS = 25_000;   // let the ingest poller + session settle first

// The graph stamps the audit with who triggered the run.
const EXECUTOR_ACTOR = {
  userId: 'winin-executor',
  name:   'Winin Auto-Executor',
  email:  'winin-executor@system.local',
};

let _timer: NodeJS.Timeout | null = null;
let _inFlight = false;
let _last: {
  at: string; found: number; posted: number; failed: number; skipped: number; notes: string[];
} | null = null;

async function approvedDocs(): Promise<WininDepositDoc[]> {
  const col = await wininCustomersCol();
  const custs = await col.find({ 'transactions.status': 'approved' }).toArray();
  const out: WininDepositDoc[] = [];
  for (const c of custs) {
    for (const t of (c.transactions ?? [])) {
      if (t.status === 'approved') out.push(t as unknown as WininDepositDoc);
    }
  }
  // Oldest first — drain in receive order.
  out.sort((a, b) => new Date(a.receivedAt as any).getTime() - new Date(b.receivedAt as any).getTime());
  return out;
}

async function tick(): Promise<void> {
  if (_inFlight) return;
  // Operator pause switch (no restart needed): a flag file on the shared
  // /monitor mount lets an engineer freeze autonomous posting while
  // calibrating/testing the deposit write path, then resume by deleting it.
  try {
    const { existsSync } = await import('fs');
    if (existsSync('/monitor/executor.paused')) {
      console.log('[winin-executor] paused (/monitor/executor.paused present) — skipping tick');
      return;
    }
  } catch { /* fs unavailable — proceed */ }
  _inFlight = true;
  const at = new Date().toISOString();
  let posted = 0, failed = 0, skipped = 0;
  const notes: string[] = [];
  try {
    const docs = await approvedDocs();
    for (const doc of docs) {
      // Same preflight the /execute endpoint runs — refuse before burning a graph run.
      const pre = preflightCheck(doc);
      if (!pre.ok) { skipped++; notes.push(`${doc._id}: preflight ${pre.reasonCode}`); continue; }
      try {
        const r: any = await runDepositGraphForProposal(doc, EXECUTOR_ACTOR);
        if (r?.outcome === 'saved') {
          posted++;
          console.log(`[winin-executor] POSTED ${doc._id} $${doc.extracted?.amount} → ledgerRef=${r?.ledgerRef ?? '?'}`);
        } else {
          failed++;
          notes.push(`${doc._id}: ${r?.reasonCode ?? r?.outcome ?? 'unknown'}`);
        }
      } catch (err: any) {
        failed++;
        notes.push(`${doc._id}: threw ${err?.message ?? err}`);
      }
    }
    if (docs.length) {
      console.log(`[winin-executor] tick: found=${docs.length} posted=${posted} failed=${failed} skipped=${skipped}`);
    }
    _last = { at, found: docs.length, posted, failed, skipped, notes: notes.slice(0, 12) };
  } catch (err: any) {
    console.error('[winin-executor] tick error:', err?.message ?? err);
    _last = { at, found: 0, posted, failed, skipped, notes: [`tick error: ${err?.message ?? err}`] };
  } finally {
    _inFlight = false;
  }
}

/** Start the autonomous executor. Idempotent. */
export function startExecutor(): void {
  if (_timer) return;
  console.log(`[winin-executor] scheduled — every ${INTERVAL_MS / 1000}s, first run in ${FIRST_RUN_DELAY_MS / 1000}s`);
  setTimeout(() => { void tick(); }, FIRST_RUN_DELAY_MS);
  _timer = setInterval(() => { void tick(); }, INTERVAL_MS);
}

export function getExecutorStatus() { return _last; }
