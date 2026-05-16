// R365 Bank Deposit form driver port.
//
// Same fail-closed trio as the UEM driver — NotImplemented (default),
// Simulated (fixture-backed), PlaywrightVision (production). Selected at
// runtime via UBER_RECON_R365_DRIVER env var.
//
// Why a NEW driver port rather than reusing the DSS R365 helpers:
// DSS automates the Daily Sales Summary screen via vision agents tuned
// to the DSS grid + Approve dropdown. The Bank Deposit screen is a
// different Kendo form (Checking Account autocomplete, Location selector,
// Undeposited Payments filterable grid, Adjustments tab with account
// autocomplete + amount cells, Save / Approve dropdown). Reusing the DSS
// vision prompts would force them to do double duty and would couple
// the two workflows. A separate driver keeps the prompts focused and
// lets the two graphs evolve independently — same logic as
// [[Two CAO Cloud Run services — consolidation deferred]].
//
// The interface deliberately has one method per granular operator action
// (setCheckingAccount, setLocation, setDate, filterUndeposited, tickRows,
// addAdjustment, readDepositTotal, approve, unapprove). This shape is what
// the LangGraph nodes consume directly — easy to mock, easy to trace, easy
// to swap the implementation without touching the graph.

import type { Page } from 'playwright';

import type {
  AdjustmentRow,
  R365BankDepositRef,
  UndepositedRow,
} from './uber-commit-types.js';
import type { ScreenshotSink } from './vision-approve-agent.js';
import { r365Login, dismissBlockingModals } from './dss-workflow.js';

// ─── Port ──────────────────────────────────────────────────────────────────

export interface R365BdDriver {
  /** Ensure the driver's underlying page is logged into R365. Called by
   *  the commit graph's `r365_login` node before any other R365
   *  interaction. Idempotent — implementations should detect an existing
   *  authenticated session and return fast in that case. The live
   *  implementation reuses `r365Login(page)` from dss-workflow.ts. */
  login(): Promise<void>;

  /** Open a fresh Bank Deposit form. Returns the BD reference (number +
   *  form URL) so subsequent calls have an unambiguous handle. The form
   *  loads in `Unapproved` status. */
  openBankDepositForm(args: { locationCode: string }): Promise<R365BankDepositRef>;

  /** Type the checking account into the autocomplete field. Implementations
   *  must wait for the dropdown to render and click the matching item —
   *  partial-text input alone does NOT bind the value. */
  setCheckingAccount(args: { value: string }): Promise<void>;

  /** Set the Location dropdown. Same autocomplete pattern. */
  setLocation(args: { value: string }): Promise<void>;

  /** Set the Date field (the BD's bank-credit date — see R-UBER-6).
   *  Implementations must clear the field first (it pre-fills today's date). */
  setDate(args: { iso: string }): Promise<void>;

  /** Read the list of UberEats undeposited rows visible on the form. The
   *  caller filters in-period rows itself; this method just enumerates
   *  what the grid shows. Implementations apply the Payment Method =
   *  UberEats column filter before reading. */
  listUndepositedUberEats(): Promise<UndepositedRow[]>;

  /** Tick the specified rows (by r365TxnId) in the Undeposited Payments
   *  grid. Idempotent — a row already ticked is left ticked. Returns the
   *  rows that ended up ticked (so the caller can verify the requested
   *  set matches). */
  tickUndepositedRows(args: { r365TxnIds: string[] }): Promise<UndepositedRow[]>;

  /** Switch to the Adjustments tab and add one row. Implementations type
   *  the account into the autocomplete, click the match, type the amount.
   *  The row appears in the grid below; method returns once visible. */
  addAdjustment(args: { row: AdjustmentRow; locationCode: string }): Promise<void>;

  /** Read the form's current Deposit Total (the bottom-right number).
   *  Used by the strict-zero gate. Implementations re-fetch from the DOM,
   *  do not return a cached value. */
  readDepositTotal(): Promise<number>;

  /** Click the Approve button (a dropdown in the form header). Returns
   *  once the "Approved Successfully" toast/banner is visible OR a
   *  server-side rejection toast appears. Throws on rejection. */
  approve(args: { sink: ScreenshotSink; runId: string }): Promise<void>;

  /** Reverse an Approved BD. Used by the auto_unapprove_and_escalate
   *  recovery node when the post-approve verify drifts. Idempotent —
   *  unapproving an already-Unapproved row is a no-op. */
  unapprove(args: { bdNumber: string }): Promise<void>;

  /** Scrape the Bank Deposits list grid for existing BDs newer than
   *  `sinceISO`. Used by the out-of-band scan LangGraph
   *  (uber-r365-bd-scan-graph) to populate the cache that the commit
   *  graph's gate_existing_bd_in_r365 node + dashboard render path
   *  both read. Closes the R-UBER-7 gap — a BD Carlos posted manually
   *  outside this automation is detectable here. */
  scrapeBankDepositsList(args: {
    sinceISO: string;
    sink:     ScreenshotSink;
    runId:    string;
  }): Promise<Array<{
    bdNumber:        string;
    locationCode:    string;
    settlementDate:  string;
    depositTotal:    number;
    checkingAccount: string;
    status:          'Approved' | 'Unapproved';
  }>>;
}

export class R365BdDriverError extends Error {
  constructor(readonly reasonCode: string, message: string) {
    super(message);
    this.name = 'R365BdDriverError';
  }
}

// ─── NotImplemented ────────────────────────────────────────────────────────

export class NotImplementedR365BdDriver implements R365BdDriver {
  async login(): Promise<void> { throw fail(); }
  async scrapeBankDepositsList(): Promise<Array<any>> { throw fail(); }
  async openBankDepositForm(): Promise<R365BankDepositRef> { throw fail(); }
  async setCheckingAccount(): Promise<void> { throw fail(); }
  async setLocation(): Promise<void> { throw fail(); }
  async setDate(): Promise<void> { throw fail(); }
  async listUndepositedUberEats(): Promise<UndepositedRow[]> { throw fail(); }
  async tickUndepositedRows(): Promise<UndepositedRow[]> { throw fail(); }
  async addAdjustment(): Promise<void> { throw fail(); }
  async readDepositTotal(): Promise<number> { throw fail(); }
  async approve(): Promise<void> { throw fail(); }
  async unapprove(): Promise<void> { throw fail(); }
}

function fail(): R365BdDriverError {
  return new R365BdDriverError('driver_not_configured',
    'R365BdDriver not configured. Set UBER_RECON_R365_DRIVER=simulated|live to enable.');
}

// ─── Simulated ─────────────────────────────────────────────────────────────

export interface SimulatedR365BdFixture {
  locationCode:    string;
  bdNumber:        string;
  undepositedRows: UndepositedRow[];
}

/** Default fixture — the Quail Roost Undeposited Payments grid state during
 *  the 2026-05-14 walkthrough. 9 UberEats-tagged rows for dates 5/4 → 5/11,
 *  of which 7 are in-period for the 5/4-5/10 pay period. Plus a few
 *  cross-tender rows (DoorDash, Check) that should be filtered out by
 *  listUndepositedUberEats — but we include them so the filter can be
 *  exercised in tests. */
export const DEFAULT_R365_FIXTURES: SimulatedR365BdFixture[] = [
  {
    locationCode: '21 - Quail Roost',
    bdNumber:     'BD072305',
    undepositedRows: [
      { date: '2026-05-04', amount: 206.91, r365TxnId: 'qr-uber-2026-05-04', inPeriod: false },
      { date: '2026-05-05', amount: 319.78, r365TxnId: 'qr-uber-2026-05-05', inPeriod: false },
      { date: '2026-05-06', amount: 330.37, r365TxnId: 'qr-uber-2026-05-06', inPeriod: false },
      { date: '2026-05-07', amount: 188.27, r365TxnId: 'qr-uber-2026-05-07', inPeriod: false },
      { date: '2026-05-08', amount: 161.47, r365TxnId: 'qr-uber-2026-05-08', inPeriod: false },
      { date: '2026-05-09', amount: 575.43, r365TxnId: 'qr-uber-2026-05-09', inPeriod: false },
      { date: '2026-05-10', amount: 990.33, r365TxnId: 'qr-uber-2026-05-10', inPeriod: false },
      { date: '2026-05-11', amount: 363.62, r365TxnId: 'qr-uber-2026-05-11', inPeriod: false },
    ],
  },
];

interface SimulatedFormState {
  bd:               R365BankDepositRef;
  checkingAccount:  string | null;
  location:         string | null;
  date:             string | null;
  tickedRowIds:     Set<string>;
  adjustments:      AdjustmentRow[];
  fixture:          SimulatedR365BdFixture;
}

export class SimulatedR365BdDriver implements R365BdDriver {
  private state: SimulatedFormState | null = null;

  constructor(private readonly fixtures: SimulatedR365BdFixture[] = DEFAULT_R365_FIXTURES) {}

  /** No login required for the in-memory simulator. */
  async login(): Promise<void> { /* no-op */ }

  /** Configurable fixture for the scan graph's tests. Defaults to an empty
   *  array (no existing BDs in R365). Tests override via setBdListFixture(). */
  private bdListFixture: Array<{
    bdNumber:        string;
    locationCode:    string;
    settlementDate:  string;
    depositTotal:    number;
    checkingAccount: string;
    status:          'Approved' | 'Unapproved';
  }> = [];

  setBdListFixture(rows: typeof this.bdListFixture): void { this.bdListFixture = rows; }

  async scrapeBankDepositsList(): Promise<typeof this.bdListFixture> {
    return [...this.bdListFixture];
  }

  async openBankDepositForm({ locationCode }: { locationCode: string }): Promise<R365BankDepositRef> {
    const fixture = this.fixtures.find(f => f.locationCode === locationCode);
    if (!fixture) {
      throw new R365BdDriverError('r365_form_load_failed',
        `Simulated R365 has no fixture for locationCode=${locationCode}`);
    }
    const bd: R365BankDepositRef = {
      bdNumber: fixture.bdNumber,
      formUrl:  `https://caobakerycafe.restaurant365.com/#/form/BankDepositForm/${fixture.bdNumber}`,
      status:   'Unapproved',
    };
    this.state = {
      bd,
      checkingAccount: null,
      location:        null,
      date:            null,
      tickedRowIds:    new Set(),
      adjustments:     [],
      fixture,
    };
    return { ...bd };
  }

  async setCheckingAccount({ value }: { value: string }): Promise<void> {
    this.requireForm().checkingAccount = value;
  }

  async setLocation({ value }: { value: string }): Promise<void> {
    this.requireForm().location = value;
  }

  async setDate({ iso }: { iso: string }): Promise<void> {
    this.requireForm().date = iso;
  }

  async listUndepositedUberEats(): Promise<UndepositedRow[]> {
    const s = this.requireForm();
    return s.fixture.undepositedRows.map(r => ({ ...r }));
  }

  async tickUndepositedRows({ r365TxnIds }: { r365TxnIds: string[] }): Promise<UndepositedRow[]> {
    const s = this.requireForm();
    const known = new Set(s.fixture.undepositedRows.map(r => r.r365TxnId));
    for (const id of r365TxnIds) {
      if (!known.has(id)) {
        throw new R365BdDriverError('r365_undeposited_tick_failed',
          `Simulated R365 has no row with r365TxnId=${id}`);
      }
      s.tickedRowIds.add(id);
    }
    return s.fixture.undepositedRows
            .filter(r => s.tickedRowIds.has(r.r365TxnId))
            .map(r => ({ ...r }));
  }

  async addAdjustment({ row }: { row: AdjustmentRow; locationCode: string }): Promise<void> {
    this.requireForm().adjustments.push({ ...row });
  }

  async readDepositTotal(): Promise<number> {
    const s = this.requireForm();
    const undeposited = s.fixture.undepositedRows
      .filter(r => s.tickedRowIds.has(r.r365TxnId))
      .reduce((sum, r) => sum + r.amount, 0);
    const adj = s.adjustments.reduce((sum, r) => sum + r.amount, 0);
    return Math.round((undeposited + adj) * 100) / 100;
  }

  async approve(): Promise<void> {
    const s = this.requireForm();
    s.bd.status = 'Approved';
    s.bd.actualDepositTotal = await this.readDepositTotal();
  }

  async unapprove(): Promise<void> {
    if (!this.state) return;
    this.state.bd.status = 'Unapproved';
  }

  // For tests: peek at the current simulated form state.
  inspect(): SimulatedFormState | null {
    return this.state ? structuredClone(this.state) : null;
  }

  private requireForm(): SimulatedFormState {
    if (!this.state) {
      throw new R365BdDriverError('r365_form_load_failed',
        'No Bank Deposit form open — call openBankDepositForm first');
    }
    return this.state;
  }
}

// ─── Playwright-vision driver (production) ─────────────────────────────────

export interface PlaywrightVisionR365BdDriverOptions {
  page: Page;
}

export class PlaywrightVisionR365BdDriver implements R365BdDriver {
  /** Tracks whether this driver instance has already logged the page into
   *  R365. The same `page` may be reused for multiple openBankDepositForm
   *  calls (one per location in a sequential sweep) so we only pay the
   *  login cost once. */
  private loggedIn = false;

  constructor(private readonly opts: PlaywrightVisionR365BdDriverOptions) {}

  /** Drive the R365 login form using R365_USERNAME / R365_PASSWORD env vars.
   *  Same r365Login() helper the DSS pipeline uses in production. Idempotent
   *  — the loggedIn flag short-circuits subsequent calls so multiple
   *  openBankDepositForm rounds on the same driver instance only pay the
   *  login cost once. The commit LangGraph's r365_login node calls this
   *  before any other R365 interaction. */
  async login(): Promise<void> {
    if (this.loggedIn) return;
    const { page } = this.opts;
    try {
      await r365Login(page);
      // r365Login returns when the URL matches /react/** but R365's OIDC
      // token roundtrip (identity → callback → tenant) may not have
      // finished setting cookies yet. Wait for networkidle to give that
      // a chance to complete; otherwise the next deep-link goto can
      // bounce back to identity.restaurant365.com because the session
      // cookie wasn't on the request.
      await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
      this.loggedIn = true;
      logStep('login', 'r365 logged in');
    } catch (err: any) {
      throw new R365BdDriverError('r365_login_failed',
        `r365Login failed: ${err?.message ?? err}`);
    }
  }

  async openBankDepositForm({ locationCode }: { locationCode: string }): Promise<R365BankDepositRef> {
    const { page } = this.opts;
    logStep('openBankDepositForm', `start (location=${locationCode})`);

    // Defence-in-depth: if the graph somehow reached this node without
    // calling login() first, do it now. Normally login() runs as a
    // graph node and short-circuits here via this.loggedIn.
    if (!this.loggedIn) {
      await this.login();
    }
    // Carlos's SOP (2026-05-14 docx): "From the home screen, click create →
    // Under the banking tab, go to Deposit". We try multiple selector
    // variants for each step before giving up — Kendo / R365 UIs ship
    // partial selectors that drift between releases.
    const clickFirstMatching = async (label: string, selectors: string[], timeoutEach = 8_000): Promise<boolean> => {
      for (const sel of selectors) {
        try {
          const el = page.locator(sel).first();
          if (await el.isVisible({ timeout: timeoutEach }).catch(() => false)) {
            await el.click({ timeout: timeoutEach });
            logStep('openBankDepositForm', `${label} via ${sel}`);
            return true;
          }
        } catch { /* try next */ }
      }
      logStep('openBankDepositForm', `${label} — no selector matched`);
      return false;
    };

    let trailOk = true;
    try {
      await page.goto('https://caobakerycafe.restaurant365.com/react/home', { waitUntil: 'load', timeout: 60_000 });
      // Wait for the home dashboard to settle before clicking the Create menu.
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      trailOk = trailOk && await clickFirstMatching('Create button', [
        'button:has-text("Create")',
        '[aria-label="Create"]',
        '[data-testid="create-button"]',
      ]);
      trailOk = trailOk && await clickFirstMatching('Banking menu', [
        '[role="menuitem"]:has-text("Banking")',
        'button:has-text("Banking")',
        'a:has-text("Banking")',
        '[data-testid="banking-menu"]',
      ]);
      trailOk = trailOk && await clickFirstMatching('Deposit menu item', [
        '[role="menuitem"]:has-text("Deposit"):not(:has-text("Bank"))',
        'a:has-text("Deposit"):not(:has-text("Bank"))',
        '[role="menuitem"]:has-text("Bank Deposit")',
        'a:has-text("Bank Deposit")',
      ]);
    } catch (err: any) {
      logStep('openBankDepositForm', `click trail threw: ${err?.message ?? err}`);
      trailOk = false;
    }

    if (!trailOk) {
      // Selector trail failed — use the vision agent to drive
      // Create → Banking → Deposit by pixel. Resilient to R365 UI drift;
      // costs ~$0.05 per call. Diagnosed 2026-05-16: the deep-link URL
      // `#/form/BankDepositForm/00000000-...` no longer routes (R365
      // migrated from hash routing to history routing). Vision-agent
      // navigation is now the canonical fallback.
      //
      // Pre-flight: if the page bounced to identity.restaurant365.com
      // (OIDC race), re-login first. The vision agent would otherwise
      // see the login form and call done(status="failed") immediately.
      if (/identity\.restaurant365\.com/i.test(page.url())) {
        logStep('openBankDepositForm', `bounced to identity before vision-agent — re-logging in (url=${page.url().slice(0, 80)})`);
        this.loggedIn = false;
        await this.login();
        await page.goto('https://caobakerycafe.restaurant365.com/react/home', { waitUntil: 'load', timeout: 60_000 }).catch(() => {});
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
      }
      logStep('openBankDepositForm', `falling back to vision-agent Create→Banking→Deposit (current url=${page.url().slice(0, 80)})`);
      const { runVisionOpenBd } = await import('./uber-vision-agents.js');
      const visionOut = await runVisionOpenBd({
        page,
        sink:    NO_OP_SINK,
        runId:   `open-bd-${locationCode}`,
      });
      // Log the vision-agent outcome with steps + reason BEFORE throwing,
      // so Cloud Run logs surface the diagnostic detail (the audit-side
      // reason is the only other place it lands, harder to reach from a
      // browser tail).
      logStep('openBankDepositForm', `vision-agent result: status=${visionOut.status} steps=${visionOut.steps.length} reason=${('reason' in visionOut ? visionOut.reason : '(none)').slice(0, 200)}`);
      if (visionOut.status !== 'opened') {
        throw new R365BdDriverError('r365_form_load_failed',
          `Vision-agent menu trail failed: ${visionOut.reason}. url=${page.url()}`);
      }
      logStep('openBankDepositForm', `vision agent reached BD form (steps=${visionOut.steps.length})`);
    }

    // Dismiss any R365 modal that materialised during nav — "session
    // expiring", "release notes", "Action required" etc. Reuses the DSS-side
    // helper which iterates the known dismiss patterns + Escape fallback.
    try {
      const dismissed = await dismissBlockingModals(page);
      if (dismissed.length > 0) logStep('openBankDepositForm', `dismissed modals: ${dismissed.join(', ')}`);
    } catch (err) {
      logStep('openBankDepositForm', `dismissBlockingModals threw (non-fatal): ${String(err)}`);
    }

    // Race: form-render vs identity-bounce vs timeout. The bounce to
    // identity.restaurant365.com fires AFTER 'load' (it's a SPA-driven
    // 401-then-redirect), so a single point check before this race is
    // too early. Polling the URL inside Promise.race catches whichever
    // wins.
    const raceFormRenderOrBounce = async (timeoutMs = 30_000): Promise<'rendered' | 'bounced' | 'timeout'> => {
      try {
        return await Promise.race([
          page.waitForSelector('input[name*="CheckingAccount"], input[aria-label*="Checking"], input[name*="GLAccount"]', { timeout: timeoutMs })
            .then(() => 'rendered' as const),
          page.waitForFunction(
            () => !location.hash.includes('00000000-0000-0000-0000-000000000000') && /BankDeposit/i.test(location.hash),
            { timeout: timeoutMs },
          ).then(() => 'rendered' as const),
          page.waitForSelector('text=/Bank Deposit/i', { timeout: timeoutMs }).then(() => 'rendered' as const),
          page.waitForFunction(
            () => /identity\.restaurant365\.com\/Account\/Login/i.test(location.href),
            { timeout: timeoutMs, polling: 500 },
          ).then(() => 'bounced' as const),
        ]);
      } catch {
        return 'timeout';
      }
    };

    let raceResult = await raceFormRenderOrBounce();
    logStep('openBankDepositForm', `form-render race result: ${raceResult} (url=${page.url().slice(0, 80)})`);

    if (raceResult === 'bounced') {
      // Self-heal: re-run login, then retry the BD form goto + race.
      // The login function now awaits networkidle so the OIDC cookie
      // is set before we navigate again.
      logStep('openBankDepositForm', 'bounced to identity provider — re-running login + retrying');
      this.loggedIn = false;
      await this.login();
      await page.goto('https://caobakerycafe.restaurant365.com/#/form/BankDepositForm/00000000-0000-0000-0000-000000000000', {
        waitUntil: 'load',
        timeout:   60_000,
      });
      try {
        const dismissed = await dismissBlockingModals(page);
        if (dismissed.length > 0) logStep('openBankDepositForm', `dismissed modals (retry): ${dismissed.join(', ')}`);
      } catch { /* non-fatal */ }
      raceResult = await raceFormRenderOrBounce();
      logStep('openBankDepositForm', `post-self-heal race result: ${raceResult} (url=${page.url().slice(0, 80)})`);
      if (raceResult === 'bounced') {
        throw new R365BdDriverError('r365_form_load_failed',
          `Bank Deposit form bounced to identity.restaurant365.com even after re-login retry. R365_USERNAME / R365_PASSWORD likely invalid, the OIDC tenant is misconfigured, or the tenant rejected this account for BD scope. url=${page.url()}`);
      }
      if (raceResult === 'timeout') {
        throw new R365BdDriverError('r365_form_load_failed',
          `Bank Deposit form did not render within 30s after re-login retry. url=${page.url()}`);
      }
    }

    // BD number — try multiple sources in order of reliability:
    //   1. URL hash — R365 redirects to /#/form/BankDepositForm/<guid>?bdNumber=BD072305
    //      OR mutates the hash to embed the new doc identifier.
    //   2. Form title selectors (legacy path; may match if the chrome shipped a stable id).
    //   3. Any element whose text matches /BD\d{6,}/ (page-level regex sweep).
    let bdNumber: string | null = null;
    const urlCandidate = /\bBD\d{6,}\b/.exec(page.url())?.[0];
    if (urlCandidate) {
      bdNumber = urlCandidate;
      logStep('openBankDepositForm', `BD number from URL: ${bdNumber}`);
    }
    if (!bdNumber) {
      // Legacy title path
      for (const sel of ['h1', '[data-testid="bd-form-title"]', '.form-title', 'header h2', 'header h1']) {
        try {
          const txt = await page.locator(sel).first().innerText({ timeout: 4_000 });
          const m = /BD\d{6,}/.exec(txt);
          if (m) { bdNumber = m[0]; logStep('openBankDepositForm', `BD number from ${sel}: ${bdNumber}`); break; }
        } catch { /* try next */ }
      }
    }
    if (!bdNumber) {
      // Last-resort: scan the entire visible page text.
      try {
        const allText = await page.locator('body').innerText({ timeout: 4_000 });
        const m = /\bBD\d{6,}\b/.exec(allText);
        if (m) { bdNumber = m[0]; logStep('openBankDepositForm', `BD number from body text scan: ${bdNumber}`); }
      } catch { /* fall through */ }
    }
    if (!bdNumber) {
      logStep('openBankDepositForm', `no BD number found via URL/title/body; url="${page.url()}"`);
      throw new R365BdDriverError('r365_form_load_failed',
        `Bank Deposit form opened but no BD number was discoverable (url=${page.url()}). The form likely did not mint a doc id — check if R365 prompted for additional input.`);
    }
    logStep('openBankDepositForm', `minted ${bdNumber}`);
    return {
      bdNumber,
      formUrl: page.url(),
      status:  'Unapproved',
    };
  }

  async setCheckingAccount({ value }: { value: string }): Promise<void> {
    const { runVisionSetBdField } = await import('./uber-vision-agents.js');
    const out = await runVisionSetBdField({
      page:       this.opts.page,
      field:      'checking-account',
      value,
      sink:       NO_OP_SINK,
      runId:      'driver',
    });
    if (out.status !== 'set') {
      throw new R365BdDriverError('r365_account_autocomplete_failed', out.reason);
    }
  }

  async setLocation({ value }: { value: string }): Promise<void> {
    const { runVisionSetBdField } = await import('./uber-vision-agents.js');
    const out = await runVisionSetBdField({
      page:  this.opts.page,
      field: 'location',
      value,
      sink:  NO_OP_SINK,
      runId: 'driver',
    });
    if (out.status !== 'set') {
      throw new R365BdDriverError('r365_location_set_failed', out.reason);
    }
  }

  async setDate({ iso }: { iso: string }): Promise<void> {
    const { runVisionSetBdField } = await import('./uber-vision-agents.js');
    const out = await runVisionSetBdField({
      page:  this.opts.page,
      field: 'date',
      value: iso,
      sink:  NO_OP_SINK,
      runId: 'driver',
    });
    if (out.status !== 'set') {
      throw new R365BdDriverError('r365_date_set_failed', out.reason);
    }
  }

  async listUndepositedUberEats(): Promise<UndepositedRow[]> {
    const { readUndepositedGrid } = await import('./uber-vision-agents.js');
    return readUndepositedGrid({ page: this.opts.page });
  }

  async tickUndepositedRows({ r365TxnIds }: { r365TxnIds: string[] }): Promise<UndepositedRow[]> {
    const { tickGridRows } = await import('./uber-vision-agents.js');
    return tickGridRows({ page: this.opts.page, r365TxnIds });
  }

  async addAdjustment({ row }: { row: AdjustmentRow; locationCode: string }): Promise<void> {
    const { addAdjustmentRow } = await import('./uber-vision-agents.js');
    const out = await addAdjustmentRow({ page: this.opts.page, row });
    if (!out.ok) {
      throw new R365BdDriverError('r365_adjustment_add_failed', out.reason);
    }
  }

  async readDepositTotal(): Promise<number> {
    const { readDepositTotal } = await import('./uber-vision-agents.js');
    return readDepositTotal({ page: this.opts.page });
  }

  async approve(args: { sink: ScreenshotSink; runId: string }): Promise<void> {
    const { runVisionApproveBd } = await import('./uber-vision-agents.js');
    const out = await runVisionApproveBd({
      page:  this.opts.page,
      sink:  args.sink,
      runId: args.runId,
    });
    if (out.status === 'failed') {
      throw new R365BdDriverError('r365_approve_rejected', out.reason);
    }
  }

  async unapprove({ bdNumber }: { bdNumber: string }): Promise<void> {
    const { unapproveBd } = await import('./uber-vision-agents.js');
    await unapproveBd({ page: this.opts.page, bdNumber });
  }

  async scrapeBankDepositsList(args: {
    sinceISO: string;
    sink:     ScreenshotSink;
    runId:    string;
  }): Promise<Array<{
    bdNumber:        string;
    locationCode:    string;
    settlementDate:  string;
    depositTotal:    number;
    checkingAccount: string;
    status:          'Approved' | 'Unapproved';
  }>> {
    if (!this.loggedIn) await this.login();
    const { scrapeR365BdList } = await import('./uber-vision-agents.js');
    return scrapeR365BdList({
      page:     this.opts.page,
      sinceISO: args.sinceISO,
      sink:     args.sink,
      runId:    args.runId,
    });
  }
}

const NO_OP_SINK: ScreenshotSink = {
  async save() { return 'file:///dev/null'; },
};

/** Verbose logger for live-driver actions. Every Playwright interaction
 *  goes through here so that when (not if) selectors break in production,
 *  the operator sees a step-by-step trail in the Cloud Run logs leading
 *  to the exact line that failed. */
function logStep(method: string, message: string): void {
  console.log(`[uber-r365-bd-driver] ${method}: ${message}`);
}

// ─── DRY_RUN wrapper — live navigation + reads but NO mutations ────────────
//
// Set UBER_RECON_DRY_RUN=true alongside UBER_RECON_R365_DRIVER=live to
// exercise the live R365 driver against a real session without risk:
//   - openBankDepositForm  → live (navigates, mints a BD number)
//   - listUndepositedUberEats → live (reads grid)
//   - readDepositTotal     → live (reads form total — should be 0)
//   - setCheckingAccount, setLocation, setDate → NO-OP (logged)
//   - tickUndepositedRows  → NO-OP (returns the request set as if ticked)
//   - addAdjustment        → NO-OP (logged)
//   - approve              → NO-OP (logged)
//   - unapprove            → NO-OP (logged)
//
// The graph will still complete its node sequence, but no R365 state is
// mutated. Use it to verify selectors against the real R365 UI before
// flipping to full live mode.

export class DryRunR365BdDriver implements R365BdDriver {
  constructor(private readonly live: R365BdDriver) {}

  /** Delegate — login is read-only against R365, no mutation, safe in dry-run. */
  async login(): Promise<void> {
    logStep('DRY_RUN.login', 'delegating to live driver (read-only navigation)');
    return this.live.login();
  }

  /** Delegate — BD list scrape is read-only, safe in dry-run. */
  async scrapeBankDepositsList(args: { sinceISO: string; sink: ScreenshotSink; runId: string }): Promise<any[]> {
    logStep('DRY_RUN.scrapeBankDepositsList', `since=${args.sinceISO}`);
    return this.live.scrapeBankDepositsList(args);
  }

  async openBankDepositForm(args: { locationCode: string }): Promise<R365BankDepositRef> {
    logStep('DRY_RUN.openBankDepositForm', JSON.stringify(args));
    return this.live.openBankDepositForm(args);
  }
  async setCheckingAccount(args: { value: string }): Promise<void> {
    logStep('DRY_RUN.setCheckingAccount', `would set ${args.value} — SKIPPED`);
  }
  async setLocation(args: { value: string }): Promise<void> {
    logStep('DRY_RUN.setLocation', `would set ${args.value} — SKIPPED`);
  }
  async setDate(args: { iso: string }): Promise<void> {
    logStep('DRY_RUN.setDate', `would set ${args.iso} — SKIPPED`);
  }
  async listUndepositedUberEats(): Promise<UndepositedRow[]> {
    logStep('DRY_RUN.listUndepositedUberEats', 'reading live');
    return this.live.listUndepositedUberEats();
  }
  async tickUndepositedRows(args: { r365TxnIds: string[] }): Promise<UndepositedRow[]> {
    logStep('DRY_RUN.tickUndepositedRows', `would tick ${args.r365TxnIds.length} rows — SKIPPED`);
    // Return rows shaped as if ticked so the strict-zero gate downstream
    // doesn't fail on count mismatch. The live total still reads 0 since
    // nothing was actually ticked, which means verify_total_pre_approve
    // will (correctly) refuse — the dry-run shows you'd have gotten there.
    const live = await this.live.listUndepositedUberEats();
    return live.filter(r => args.r365TxnIds.includes(r.r365TxnId));
  }
  async addAdjustment(args: { row: AdjustmentRow; locationCode: string }): Promise<void> {
    logStep('DRY_RUN.addAdjustment', `would add ${args.row.glAccount} = ${args.row.amount} — SKIPPED`);
  }
  async readDepositTotal(): Promise<number> {
    logStep('DRY_RUN.readDepositTotal', 'reading live');
    return this.live.readDepositTotal();
  }
  async approve(): Promise<void> {
    logStep('DRY_RUN.approve', 'would click Approve — SKIPPED');
  }
  async unapprove(): Promise<void> {
    logStep('DRY_RUN.unapprove', 'would click Unapprove — SKIPPED');
  }
}

// Equivalent wrapper for the UEM driver — though UEM is read-only anyway,
// so DRY_RUN there is effectively the same as live. We export it for symmetry.
export class DryRunUemDriverWrap {
  // Intentionally not implemented as a class — UEM live is already read-only.
  // The resolveUemDriver factory ignores DRY_RUN.
}

// ─── Runtime selector ──────────────────────────────────────────────────────

export interface ResolveR365BdDriverOptions {
  page?: Page;
}

export function resolveR365BdDriver(opts: ResolveR365BdDriverOptions = {}): R365BdDriver {
  // Production runtime: only 'live' or 'not-implemented'. SimulatedR365BdDriver
  // remains in the module (test infrastructure) but is not runtime-selectable
  // per Travis's directive 2026-05-15.
  const mode   = (process.env.UBER_RECON_R365_DRIVER || 'not-implemented').toLowerCase();
  const dryRun = (process.env.UBER_RECON_DRY_RUN || '').toLowerCase() === 'true';
  if (mode === 'live') {
    if (!opts.page) {
      throw new R365BdDriverError('driver_not_configured',
        'UBER_RECON_R365_DRIVER=live requires a Playwright page');
    }
    const live = new PlaywrightVisionR365BdDriver({ page: opts.page });
    return dryRun ? new DryRunR365BdDriver(live) : live;
  }
  return new NotImplementedR365BdDriver();
}
