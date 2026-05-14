// Winin prod-readiness probe — read-only end-to-end smoke test against
// the deployed production system. Validates that every layer of the
// sidecar pipeline is alive and reports the activation-gate status.
//
// Usage:
//   tsx scripts/winin-readiness-probe.ts                  # default URLs
//   tsx scripts/winin-readiness-probe.ts --verbose        # full bodies
//
// Exits 0 when every checked layer reports green AND the activation-gate
// blockers are the EXPECTED ones (kill switches off pending Carlos's
// nickname + Citrix creds). Exits 1 when ANY unexpected state is observed
// — for CI / cron alerting.

import 'dotenv/config';

interface ProbeResult {
  layer:    string;
  status:   'pass' | 'fail' | 'expected-blocker';
  detail:   string;
  body?:    unknown;
}

const CLOUD_RUN_URL =
  process.env.WININ_CLOUD_RUN_URL ??
  'https://cao-agent-platform-932864517975.us-east4.run.app';

const VERBOSE = process.argv.includes('--verbose');

// ─── helpers ──────────────────────────────────────────────────────────────

function pass(layer: string, detail: string, body?: unknown): ProbeResult {
  return { layer, status: 'pass', detail, body };
}
function fail(layer: string, detail: string, body?: unknown): ProbeResult {
  return { layer, status: 'fail', detail, body };
}
function expected(layer: string, detail: string, body?: unknown): ProbeResult {
  return { layer, status: 'expected-blocker', detail, body };
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const resp = await fetch(url, init);
  const text = await resp.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: resp.status, body };
}

// ─── individual layer probes ──────────────────────────────────────────────

async function probeTsLiveness(): Promise<ProbeResult> {
  try {
    const r = await fetchJson(`${CLOUD_RUN_URL}/api/health`);
    if (r.status !== 200) return fail('TS service liveness', `HTTP ${r.status}`, r.body);
    return pass('TS service liveness', 'HTTP 200');
  } catch (err: any) {
    return fail('TS service liveness', `transport error: ${err?.message ?? err}`);
  }
}

async function probeWininHealth(): Promise<ProbeResult[]> {
  try {
    const r = await fetchJson(`${CLOUD_RUN_URL}/api/winin/health`);
    if (r.status !== 200) {
      return [fail('Winin module health', `HTTP ${r.status}`, r.body)];
    }
    const out: ProbeResult[] = [];
    const h = r.body;
    out.push(pass('Winin module health', `status=${h.status}, auditRows=${h.auditRowCount}`));

    // Driver mode
    if (h.driverMode === 'live') {
      out.push(pass('IWCS driver resolution', 'driverMode=live'));
    } else if (h.driverMode === 'misconfigured') {
      out.push(fail('IWCS driver resolution', `driverMode=misconfigured: ${h.driverError}`));
    } else {
      out.push(expected('IWCS driver resolution', `driverMode=${h.driverMode} (WININ_LIVE unset)`));
    }

    // Sidecar handshake (Cloud Run → VPC connector → VPN VM → uvicorn)
    if (h.sidecarHealth?.ok) {
      out.push(pass(
        'Sidecar handshake (Cloud Run → VM)',
        `session=${h.sidecarHealth.sessionState} executeEnabled=${h.sidecarHealth.executeEnabled} nickname=${h.sidecarHealth.operatorNickname}`,
      ));
    } else if (h.driverMode === 'live') {
      out.push(fail('Sidecar handshake (Cloud Run → VM)', h.sidecarHealth?.error ?? 'sidecar reported ok=false'));
    } else {
      out.push(expected('Sidecar handshake (Cloud Run → VM)', 'not attempted (driver not live)'));
    }

    // Activation gates — these are EXPECTED to block in current D9 posture.
    // We surface them as 'expected-blocker' rather than failure, but a CI
    // run that wants execute-mode-ready will check for empty array.
    for (const blocker of h.activationBlockers ?? []) {
      const isExpectedBlocker =
           /WININ_OPERATOR_MEMO env not set/.test(blocker)
        || /WININ_EXECUTE_ENABLED=false/.test(blocker)
        || /IWCS driver not yet implemented/.test(blocker);
      out.push(
        isExpectedBlocker
          ? expected('Activation gate', blocker)
          : fail('Activation gate', `unexpected blocker: ${blocker}`),
      );
    }
    return out;
  } catch (err: any) {
    return [fail('Winin module health', `transport error: ${err?.message ?? err}`)];
  }
}

async function probePendingProposals(): Promise<ProbeResult> {
  const token = process.env.WININ_WORKER_TOKEN;
  if (!token) {
    return expected(
      'Pending proposals view',
      'WININ_WORKER_TOKEN not set locally — skipping (set it to enable this probe)',
    );
  }
  try {
    const r = await fetchJson(`${CLOUD_RUN_URL}/api/winin/deposits?status=pending&limit=5`, {
      headers: { 'X-Winin-Worker-Token': token },
    });
    if (r.status !== 200) return fail('Pending proposals view', `HTTP ${r.status}`, r.body);
    const count = Array.isArray(r.body?.deposits) ? r.body.deposits.length : -1;
    return pass('Pending proposals view', `${count} pending row(s) reachable`);
  } catch (err: any) {
    return fail('Pending proposals view', `transport error: ${err?.message ?? err}`);
  }
}

async function probeStuckApprovedRows(): Promise<ProbeResult> {
  // Surfaces stuck-approved rows — proposals that flipped to 'approved'
  // but never reached executed/failed. Before the 2026-05-14 preflight
  // fix, this could happen when the graph's gate failed mid-flow. With
  // the preflight in place, this count should stay at 0; any rows here
  // are either pre-fix legacy or genuine in-flight runs.
  const token = process.env.WININ_WORKER_TOKEN;
  if (!token) {
    return expected(
      'Stuck-approved row count',
      'WININ_WORKER_TOKEN not set locally — skipping',
    );
  }
  try {
    const r = await fetchJson(`${CLOUD_RUN_URL}/api/winin/deposits?status=approved&limit=200`, {
      headers: { 'X-Winin-Worker-Token': token },
    });
    if (r.status !== 200) return fail('Stuck-approved row count', `HTTP ${r.status}`);
    const count = Array.isArray(r.body?.deposits) ? r.body.deposits.length : -1;
    if (count === 0) return pass('Stuck-approved row count', '0 (clean)');
    if (count > 0) return fail(
      'Stuck-approved row count',
      `${count} row(s) stuck at 'approved' — graph never reached terminal state. Investigate or /reject them.`,
    );
    return fail('Stuck-approved row count', 'unexpected response shape');
  } catch (err: any) {
    return fail('Stuck-approved row count', `transport error: ${err?.message ?? err}`);
  }
}

async function probeAuditCollection(): Promise<ProbeResult> {
  // We can't read Mongo directly from outside the VPC, but the auditRowCount
  // in the health response confirms reachability + index integrity.
  try {
    const r = await fetchJson(`${CLOUD_RUN_URL}/api/winin/health`);
    const n = r.body?.auditRowCount;
    if (typeof n !== 'number') return fail('Audit collection', 'auditRowCount missing from health');
    return pass('Audit collection', `winin_deposit_events reachable, count=${n}`);
  } catch (err: any) {
    return fail('Audit collection', `transport error: ${err?.message ?? err}`);
  }
}

// ─── main ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('Winin prod-readiness probe');
  console.log(`Target: ${CLOUD_RUN_URL}`);
  console.log(`Started: ${new Date().toISOString()}`);
  console.log('');

  const results: ProbeResult[] = [];
  results.push(await probeTsLiveness());
  results.push(...await probeWininHealth());
  results.push(await probeAuditCollection());
  results.push(await probePendingProposals());
  results.push(await probeStuckApprovedRows());

  const padLayer = Math.max(...results.map(r => r.layer.length));
  for (const r of results) {
    const icon = r.status === 'pass'    ? '✅'
              :  r.status === 'fail'    ? '❌'
              :                            '⚠️ ';
    const tag = r.status === 'expected-blocker' ? 'EXPECTED' : r.status.toUpperCase();
    console.log(`${icon} ${tag.padEnd(8)}  ${r.layer.padEnd(padLayer)}  ${r.detail}`);
    if (VERBOSE && r.body !== undefined) {
      console.log('   body:', JSON.stringify(r.body, null, 2).replace(/\n/g, '\n   '));
    }
  }

  console.log('');
  const fails    = results.filter(r => r.status === 'fail').length;
  const passes   = results.filter(r => r.status === 'pass').length;
  const blockers = results.filter(r => r.status === 'expected-blocker').length;
  console.log(`Summary: ${passes} pass · ${blockers} expected-blocker · ${fails} fail`);

  if (fails > 0) {
    console.log('');
    console.log('Activation-gate next steps (in order):');
    console.log('  1. Set WININ_OPERATOR_MEMO on Cloud Run (bot nickname from Carlos).');
    console.log('  2. Replace placeholder STOREFRONT_URL/USERNAME/PASSWORD on the VM,');
    console.log('     restart winin-worker.service.');
    console.log('  3. Flip WININ_EXECUTE_ENABLED=true on the VM, restart service.');
    console.log('  4. Run POST /role-check with a known-good test phone — must return ok=true.');
    console.log('  5. Re-run this probe; the expected-blocker rows should disappear.');
    process.exit(1);
  }
  if (blockers === 0) {
    console.log('🟢 Pipeline is execute-mode ready.');
  } else {
    console.log('⚠️  Pipeline is wired but kill switches are on (expected D9 posture).');
  }
  process.exit(0);
}

main().catch(err => {
  console.error('Probe crashed:', err);
  process.exit(2);
});
