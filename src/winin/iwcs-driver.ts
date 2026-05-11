// IWCS driver interface — the only seam between the deposit graph and
// the concrete Citrix/IWCS runtime.
//
// The graph (deposit-graph.ts) never imports a concrete driver. It
// receives one via DepositGraphInput.driver, or resolves the default
// at runtime via `resolveIwcsDriver()` below. This isolation is the
// reason the graph can be fully tested today against a mock driver
// while the real Citrix driver is blocked on:
//
//   1. Citrix Workspace credentials (NEW secrets: winin-citrix-username,
//      winin-citrix-password — architecture.md §4.2)
//   2. IWCS application credentials (NEW: winin-iwcs-username,
//      winin-iwcs-password)
//   3. Access to an IWCS sandbox to capture DOM samples
//   4. A real test customer phone (G-4) for synthetic probes
//
// Until all four land, the production default is `NotImplementedDriver`,
// which throws clearly with the exact unblock steps. NO best-guess
// selectors. NO partial implementation.

import type { IwcsCustomerRecord } from './types.js';

// ─── Method-result shapes ──────────────────────────────────────────────────

/** A neutral "could the thing happen" return — pairs cleanly with
 *  the graph's run-or-refuse routers. */
export type OkResult<T = unknown> =
  | { ok: true;  data?: T }
  | { ok: false; error: string };

// ─── The interface ────────────────────────────────────────────────────────
//
// Every method is async. The graph's 12 nodes call exactly these.
// Whether the implementation is a real Citrix HDX session, a mocked
// in-memory state machine (tests), or a vision-agent over a Citrix
// viewport (future), the contract is the same.

export interface IwcsDriver {
  // F.1 — connectivity
  connectVpn():    Promise<OkResult>;
  launchCitrix():  Promise<OkResult<{ session: string }>>;
  launchIwcs():    Promise<OkResult<{ page: string }>>;

  // F.2 — phone-only lookup (never by name; architecture.md §4.6.2).
  // Returns the FULL list of matches. The graph refuses on length > 1
  // (`multiple_matches`) rather than picking one — preventing the
  // shared-phone / family-account edge from crediting the wrong customer.
  findCustomerByPhone(page: string, phone: string): Promise<IwcsCustomerRecord[]>;
  readCustomerBalance(page: string, phone: string): Promise<number>;

  // F.4 — navigation guardrail (architecture.md §4.6.1: never Manage Payments)
  navigateAdjustFunds(page: string): Promise<OkResult>;
  openTopUpForm(page: string):       Promise<OkResult>;
  /** Reads the current screen title for the wrong_screen guardrail. */
  currentScreenTitle(page: string):  Promise<string>;

  // F.5–F.7 — form fill + submit + capture
  fillTopUpForm(page: string, fields: TopUpFormFields): Promise<OkResult>;
  submitTopUp(page: string): Promise<OkResult>;
  readLedgerRef(page: string): Promise<string | null>;
  captureScreenshot(page: string): Promise<string>;
}

export interface TopUpFormFields {
  amount:        number;            // dollars, not cents — IWCS form is in dollars
  source:        string;            // exact IWCS dropdown literal
  date:          string;            // IWCS-expected date format (TBD on first run)
  time:          string;            // IWCS-expected time format (TBD on first run)
  operatorMemo:  string;            // bot's assigned nickname, verbatim
}

// ─── The not-yet-implemented production default ────────────────────────────
//
// This is NOT a stub. It's a real implementation of the interface that
// refuses every call with a precise error message naming the exact
// unblock. The deposit graph's error handling treats these refusals as
// connectivity failures and routes them to the operator console.
//
// Why a real refusing implementation instead of throwing at import:
//   - Tests for the graph's failure paths can exercise this driver to
//     verify the graph itself doesn't crash when the driver refuses.
//   - The graph can be deployed and the audit collection populated
//     today; the only thing missing is the IWCS write capability.
//   - When the real driver lands, swapping it in is a one-line change
//     in `resolveIwcsDriver()`.

const NOT_IMPLEMENTED_REASON = [
  'IWCS driver is intentionally not implemented in this release.',
  'To activate live deposit processing, all four must be true:',
  '  1. WININ_LIVE=true env var set on Cloud Run',
  '  2. Citrix creds in Secret Manager (winin-citrix-username, winin-citrix-password)',
  '  3. IWCS creds in Secret Manager (winin-iwcs-username, winin-iwcs-password)',
  '  4. WININ_OPERATOR_MEMO env set to the bot nickname Carlos assigns',
  'Until then, every deposit refuses at the connectivity stage —',
  'NO IWCS state is touched and NO customer balance can change.',
].join(' ');

export class NotImplementedDriver implements IwcsDriver {
  private refuse<T>(method: string): Promise<OkResult<T>> {
    return Promise.resolve({ ok: false, error: `${method}: ${NOT_IMPLEMENTED_REASON}` });
  }
  connectVpn()    { return this.refuse<unknown>('connectVpn'); }
  launchCitrix()  { return this.refuse<{ session: string }>('launchCitrix'); }
  launchIwcs()    { return this.refuse<{ page: string }>('launchIwcs'); }

  // Lookup / read methods throw rather than return [] / 0, because the
  // graph would interpret those as domain answers (customer_not_found /
  // valid balance) — not connectivity refusals. These should never be
  // reached if the graph correctly aborts on the connectVpn refusal above.
  findCustomerByPhone(): Promise<IwcsCustomerRecord[]> {
    throw new Error(`findCustomerByPhone called: ${NOT_IMPLEMENTED_REASON}`);
  }
  readCustomerBalance(): Promise<number> {
    throw new Error(`readCustomerBalance called: ${NOT_IMPLEMENTED_REASON}`);
  }
  navigateAdjustFunds() { return this.refuse('navigateAdjustFunds'); }
  openTopUpForm()       { return this.refuse('openTopUpForm'); }
  currentScreenTitle(): Promise<string> {
    throw new Error(`currentScreenTitle called: ${NOT_IMPLEMENTED_REASON}`);
  }
  fillTopUpForm() { return this.refuse('fillTopUpForm'); }
  submitTopUp()   { return this.refuse('submitTopUp'); }
  readLedgerRef(): Promise<string | null> {
    throw new Error(`readLedgerRef called: ${NOT_IMPLEMENTED_REASON}`);
  }
  captureScreenshot(): Promise<string> {
    throw new Error(`captureScreenshot called: ${NOT_IMPLEMENTED_REASON}`);
  }
}

// ─── Default resolver ──────────────────────────────────────────────────────
//
// Production callers MUST NOT instantiate a driver directly. They call
// `resolveIwcsDriver()`, which honors the WININ_LIVE flag. This is the
// single switch that flips live deposit processing on.

let _cachedDriver: IwcsDriver | null = null;

export function resolveIwcsDriver(): IwcsDriver {
  if (_cachedDriver) return _cachedDriver;
  if (process.env.WININ_LIVE === 'true') {
    // When the real driver ships, this becomes:
    //   _cachedDriver = new CitrixHdxIwcsDriver({ ... });
    // For now: explicitly refuse to claim "live" without an implementation.
    throw new Error(
      'WININ_LIVE=true is set but no real IWCS driver is wired in this release. ' +
      'Either (a) ship src/winin/iwcs-driver-citrix.ts and update resolveIwcsDriver(), ' +
      'or (b) unset WININ_LIVE.',
    );
  }
  _cachedDriver = new NotImplementedDriver();
  return _cachedDriver;
}

// ─── Module-level free-function exports ────────────────────────────────────
//
// The graph imports these. Tests vi.mock() the module to replace them
// with vi.fn() stubs. Production calls flow through to the resolved
// driver (NotImplementedDriver by default), which refuses cleanly.
//
// This is the same pattern dss-commit-graph.ts uses with
// runVisionApprove/runVisionTypeDeposit — free functions are simpler
// to mock than method dispatch, and the tests already assume this shape.

export const connectVpn   = () => resolveIwcsDriver().connectVpn();
export const launchCitrix = () => resolveIwcsDriver().launchCitrix();
export const launchIwcs   = () => resolveIwcsDriver().launchIwcs();
export const findCustomerByPhone = (page: string, phone: string) =>
  resolveIwcsDriver().findCustomerByPhone(page, phone);
export const readCustomerBalance = (page: string, phone: string) =>
  resolveIwcsDriver().readCustomerBalance(page, phone);
export const navigateAdjustFunds = (page: string) =>
  resolveIwcsDriver().navigateAdjustFunds(page);
export const openTopUpForm  = (page: string) => resolveIwcsDriver().openTopUpForm(page);
export const currentScreenTitle = (page: string) => resolveIwcsDriver().currentScreenTitle(page);
export const fillTopUpForm  = (page: string, fields: TopUpFormFields) =>
  resolveIwcsDriver().fillTopUpForm(page, fields);
export const submitTopUp    = (page: string) => resolveIwcsDriver().submitTopUp(page);
export const readLedgerRef  = (page: string) => resolveIwcsDriver().readLedgerRef(page);
export const captureScreenshot = (page: string) =>
  resolveIwcsDriver().captureScreenshot(page);

// ─── Mitigation 3 — stable balance read ────────────────────────────────────
//
// A SINGLE balance read can be stale (DOM caching, async refresh from a
// websocket update, etc.). If `balanceBefore` reads stale and
// `balanceAfter` reads fresh, the computed delta is wrong — `balance_drift`
// fires falsely AND the audit row reports a customer balance that doesn't
// match reality.
//
// Mitigation: read twice with a configurable gap. Require the two reads
// to MATCH within the strict-zero epsilon. If they disagree, the caller
// refuses with `balance_read_unstable` rather than reporting a delta
// computed from inconsistent reads.
//
// Env knobs (defaults sized to be invisible at activation time but
// tunable if the real IWCS DOM proves noisier than expected):
//   WININ_BALANCE_READ_RETRIES   = 2      (number of reads required to agree)
//   WININ_BALANCE_READ_DELAY_MS  = 500    (gap between reads)
//   WININ_BALANCE_READ_EPSILON   = 0.005  (max delta between reads — strict-zero)

export interface StableBalanceResult {
  /** Numerical balance when the reads agreed. Null when they disagreed. */
  balance: number | null;
  /** Every read taken — useful for the operator console on instability. */
  reads:   number[];
}

export async function readBalanceStable(page: string, phone: string): Promise<StableBalanceResult> {
  const retries  = Math.max(2, parseInt(process.env.WININ_BALANCE_READ_RETRIES ?? '2', 10));
  const delayMs  = Math.max(0, parseInt(process.env.WININ_BALANCE_READ_DELAY_MS ?? '500', 10));
  const epsilon  = Number(process.env.WININ_BALANCE_READ_EPSILON ?? '0.005');

  const reads: number[] = [];
  for (let i = 0; i < retries; i++) {
    if (i > 0 && delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
    reads.push(await readCustomerBalance(page, phone));
  }
  // All reads must agree within epsilon. min/max compare is sufficient
  // because if min and max agree, every value in between does too.
  const min = Math.min(...reads);
  const max = Math.max(...reads);
  if (max - min > epsilon) return { balance: null, reads };
  return { balance: reads[reads.length - 1], reads };
}

// ─── Mitigation 5 — env-driven IWCS literals ───────────────────────────────
//
// Hardcoded "Adjust Funds" / source dropdown strings will likely false-
// refuse on the real IWCS DOM (whisper rendered "ATH-Móvil" as "actual
// movies" — the real label is some specific Unicode string we haven't
// seen). Defaults are the values from the canonical memo; operator can
// override without redeploy when the real DOM is observed.

export const IWCS_LITERALS = {
  screenAdjustFunds: () => process.env.WININ_SCREEN_ADJUST_FUNDS    ?? 'Adjust Funds',
  screenManagePayments: () => process.env.WININ_SCREEN_MANAGE_PAYMENTS ?? 'Manage Payments',
  /** Map a typed DepositSource to the exact IWCS dropdown label.
   *  Defaults to the source string verbatim. Override via env when the
   *  real IWCS dropdown literals are observed on first activation. */
  sourceDropdown: (source: 'ATH-Móvil' | 'Cash App'): string => {
    if (source === 'ATH-Móvil') return process.env.WININ_SOURCE_DROPDOWN_ATH_MOVIL ?? 'ATH-Móvil';
    return process.env.WININ_SOURCE_DROPDOWN_CASH_APP ?? 'Cash App';
  },
};
