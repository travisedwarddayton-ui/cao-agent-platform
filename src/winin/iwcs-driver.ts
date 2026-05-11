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

  // F.2 — phone-only lookup (never by name; architecture.md §4.6.2)
  findCustomerByPhone(page: string, phone: string): Promise<IwcsCustomerRecord | null>;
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

  // Lookup / read methods throw rather than return null, because the
  // graph would interpret null as customer_not_found — a domain answer,
  // not a connectivity refusal. These should never be reached if the
  // graph correctly aborts on the connectVpn refusal above.
  findCustomerByPhone(): Promise<IwcsCustomerRecord | null> {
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
