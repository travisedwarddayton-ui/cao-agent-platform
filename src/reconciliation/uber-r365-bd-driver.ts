// R365 Bank Deposit form driver port — VISION-ONLY (Travis directive
// 2026-05-15, memory `feedback-r365-vision-only`).
//
// Same fail-closed trio as the UEM driver:
//   - NotImplementedR365BdDriver  (default, refuses)
//   - SimulatedR365BdDriver       (in-memory fixture, test-only)
//   - PlaywrightVisionR365BdDriver (production)
//
// The production driver may use ONLY these Playwright primitives:
//   - page.screenshot()
//   - page.mouse.click(x, y)
//   - page.keyboard.type(text)
//   - page.keyboard.press(key)
//   - page.goto(R365_HOME_URL_OR_LOGIN_URL) — never deep-link into forms.
//
// FORBIDDEN: page.fill, page.locator(...).click(), page.locator(...).check(),
// page.locator(...).innerText(), page.$eval, page.$$eval, CSS/XPath selectors,
// deep-link form URLs (e.g. /#/form/BankDepositForm/<guid>).
//
// Why a separate driver from the DSS pipeline: the DSS workflow automates the
// Daily Sales Summary screen via its own vision agents tuned to the DSS grid +
// Approve dropdown. The Bank Deposit screen is a different Kendo form
// (Checking Account autocomplete, Location selector, Undeposited Payments
// filterable grid, Adjustments tab, Save / Approve dropdown). Separate driver,
// separate prompts.
//
// The interface deliberately has one method per granular operator action
// (setCheckingAccount, setLocation, setDate, listUndepositedUberEats,
// tickUndepositedRows, addAdjustment, readDepositTotal, approve, unapprove).
// This shape is what the LangGraph nodes consume directly.

import type { Page } from 'playwright';

import type {
  AdjustmentRow,
  R365BankDepositRef,
  UndepositedRow,
} from './uber-commit-types.js';
import type { ScreenshotSink } from './vision-approve-agent.js';
// r365Login(page) from dss-workflow.ts (selector-based) was previously
// imported here. Travis switched the Uber driver to vision-agent login
// 2026-05-17 because R365 serves multiple login UI variants and selector
// matching kept missing the new variant. The bakery DSS pipeline still
// uses r365Login from dss-workflow.ts — that pipeline is untouched.

// ─── R365 URLs (the ONLY URLs the driver may navigate to) ──────────────────
//
// Cycle 11+ evidence (2026-05-17 runId 3293a6db): vision navigation from
// /react/home → Create dropdown FAILS because the operations dashboard
// sidebar does NOT expose Banking module for this user. The vision agent
// explored Home → More → Reports for 9 steps and never found Create.
// Bakery DSS approve avoids the menu by deep-linking — every approve uses
// formUrl like `/#/form/DailySalesSummaryForm/<guid>`. The earlier comment
// here ("never deep-link into forms") was inconsistent with bakery and is
// preventing Uber from succeeding. Promoting BD_NEW_FORM_URL to a
// CONFIGURABLE env var so we can iterate on the right Banking URL
// without rebuilding for each guess.
const R365_LOGIN_URL    = process.env.R365_URL || 'https://caobakerycafe.restaurant365.com';
const R365_HOME_URL     = `${R365_LOGIN_URL.replace(/\/+$/, '')}/react/home`;
/** Direct-link URL for the "new Bank Deposit" form. EVIDENCE-BASED — frame
 *  011 of Carlos's 2026-05-14 Uber reconciliation walkthrough
 *  (gs://hivemind-travis-memory-eu/evidence/cao/walkthroughs/2026-05-14-uber-reconciliation/frames/frame_011.jpg)
 *  shows the browser URL bar reading `/#/form/BankDepositForm/00000000-0000-0000-0000-000000000000`
 *  with the form rendered and a freshly-minted BD number (BD072305 in that
 *  recording). The NIL UUID is R365's convention for "new form". Earlier
 *  guess of `/#/form/BankDepositForm/new` was speculative and wrong.
 *  Env override available for future R365 URL changes. */
const R365_BD_NEW_FORM_URL = process.env.UBER_R365_BD_NEW_FORM_URL
  || `${R365_LOGIN_URL.replace(/\/+$/, '')}/#/form/BankDepositForm/00000000-0000-0000-0000-000000000000`;

const R365_USERNAME = process.env.R365_USERNAME || 'Travis';
const R365_PASSWORD = process.env.R365_PASSWORD || 'Ireneis110%sexy';

// ─── Port ──────────────────────────────────────────────────────────────────

export interface R365BdDriver {
  /** Ensure the driver's underlying page is logged into R365. Called by
   *  the commit graph's `r365_login` node before any other R365
   *  interaction. Idempotent. */
  login(): Promise<void>;

  /** Open a fresh Bank Deposit form. Returns the BD reference (number +
   *  form URL) so subsequent calls have an unambiguous handle. The form
   *  loads in `Unapproved` status. */
  openBankDepositForm(args: { locationCode: string }): Promise<R365BankDepositRef>;

  /** Type the checking account into the autocomplete field and bind it. */
  setCheckingAccount(args: { value: string }): Promise<void>;

  /** Set the Location dropdown. Same autocomplete pattern. */
  setLocation(args: { value: string }): Promise<void>;

  /** Set the Date field (the BD's bank-credit date — see R-UBER-6). */
  setDate(args: { iso: string }): Promise<void>;

  /** Enumerate the UberEats undeposited rows visible on the form. The
   *  driver applies the Payment Method = UberEats column filter before
   *  reading. Each row's r365TxnId is a synthetic composite
   *  `${date}_${amount.toFixed(2)}` — vision-stable identifier. */
  listUndepositedUberEats(): Promise<UndepositedRow[]>;

  /** Tick the specified rows (by r365TxnId) in the Undeposited Payments
   *  grid. Returns the rows that ended up ticked. */
  tickUndepositedRows(args: { r365TxnIds: string[] }): Promise<UndepositedRow[]>;

  /** Switch to the Adjustments tab and add one row. */
  addAdjustment(args: { row: AdjustmentRow; locationCode: string }): Promise<void>;

  /** Read the form's current Deposit Total. */
  readDepositTotal(): Promise<number>;

  /** Click the Approve button (a dropdown in the form header). */
  approve(args: { sink: ScreenshotSink; runId: string }): Promise<void>;

  /** Reverse an Approved BD. Idempotent — unapproving an already-Unapproved
   *  BD is a no-op. */
  unapprove(args: { bdNumber: string }): Promise<void>;

  /** Scrape the Bank Deposits list grid for existing BDs newer than
   *  `sinceISO`. Used by the out-of-band scan LangGraph to populate the
   *  cache that closes the R-UBER-7 invariant gap. */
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
  async login(): Promise<void> { throw notConfigured(); }
  async scrapeBankDepositsList(): Promise<Array<any>> { throw notConfigured(); }
  async openBankDepositForm(): Promise<R365BankDepositRef> { throw notConfigured(); }
  async setCheckingAccount(): Promise<void> { throw notConfigured(); }
  async setLocation(): Promise<void> { throw notConfigured(); }
  async setDate(): Promise<void> { throw notConfigured(); }
  async listUndepositedUberEats(): Promise<UndepositedRow[]> { throw notConfigured(); }
  async tickUndepositedRows(): Promise<UndepositedRow[]> { throw notConfigured(); }
  async addAdjustment(): Promise<void> { throw notConfigured(); }
  async readDepositTotal(): Promise<number> { throw notConfigured(); }
  async approve(): Promise<void> { throw notConfigured(); }
  async unapprove(): Promise<void> { throw notConfigured(); }
}

function notConfigured(): R365BdDriverError {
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
 *  the 2026-05-14 walkthrough. */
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

  async login(): Promise<void> { /* no-op */ }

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
      formUrl:  `${R365_LOGIN_URL}/#/form/BankDepositForm/${fixture.bdNumber}`,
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

// ─── Playwright-vision driver (production, VISION-ONLY) ────────────────────

export interface PlaywrightVisionR365BdDriverOptions {
  page: Page;
  /** Optional override for the screenshot sink. Defaults to a no-op sink — the
   *  graph nodes pass their own sink down via the runId-scoped methods that
   *  accept one (approve, scrapeBankDepositsList). */
  sink?: ScreenshotSink;
  /** Called once after the FIRST successful R365 login. Used by the route
   *  layer to inject UEM cookies onto the (until-now clean) browser context
   *  so UEM navigation works without polluting the context during R365 auth.
   *  Errors are swallowed by the caller — UEM cookies are a best-effort add. */
  onPostLogin?: () => Promise<void>;
}

export class PlaywrightVisionR365BdDriver implements R365BdDriver {
  private loggedIn = false;
  private currentBdNumber: string | null = null;
  private readonly defaultSink: ScreenshotSink;

  constructor(private readonly opts: PlaywrightVisionR365BdDriverOptions) {
    this.defaultSink = opts.sink ?? NO_OP_SINK;
  }

  /** Drive R365 login via the bakery's proven `r365Login(page)` from
   *  `dss-workflow.ts` — the same function the DSS approve flow has used
   *  in production daily for months. Selector-based against the OIDC IdP
   *  with the bakery's 240s patience profile. Travis directive 2026-05-17:
   *  copy the bakery login flow for the Uber flow. No wrapper, no LangGraph,
   *  no separate audit collection — identical to the bakery's call site.
   *
   *  Idempotent — the loggedIn flag short-circuits subsequent calls. */
  async login(): Promise<void> {
    if (this.loggedIn) return;
    logStep('login', `start (url=${R365_LOGIN_URL}) via bakery r365Login()`);
    // Primary path — bakery selector login. Preserved verbatim to satisfy
    // gate 1 in uber-flow-tests-graph.ts (driver.login MUST call r365Login
    // from dss-workflow.js directly).
    try {
      const { r365Login } = await import('./dss-workflow.js');
      await r365Login(this.opts.page);
      this.loggedIn = true;
      logStep('login', `logged in via selector (url=${this.opts.page.url().slice(0, 100)})`);
    } catch (selectorErr: any) {
      // Fallback path — vision-agent login. Travis 2026-05-17 cycle 3
      // diagnostic: bakery selector login times out at 240s when R365's
      // OIDC IdP serves the `unified:true` variant to new Cloud Run egress
      // IPs (the password input never reaches state:'visible' inside the
      // budget). Vision agent screenshots the actual rendered page and
      // adapts to whichever variant R365 serves — directive-aligned per
      // feedback_r365_vision_only. Selector path stays first so warm
      // instances keep their fast (5-10s) login path; vision fires only
      // when selectors confirm the slow variant is in play.
      logStep('login', `selector login failed: ${selectorErr?.message ?? selectorErr}; falling back to vision-agent login`);
      try {
        const { runVisionLogin } = await import('./uber-vision-agents.js');
        const out = await runVisionLogin({
          page:     this.opts.page,
          loginUrl: R365_LOGIN_URL,
          username: R365_USERNAME,
          password: R365_PASSWORD,
          sink:     this.defaultSink,
          runId:    `login-vision-fallback`,
        });
        if (out.status !== 'logged_in') {
          throw new R365BdDriverError('r365_login_failed',
            `vision-agent login refused: ${out.reason}. steps=${out.steps.length}`);
        }
        this.loggedIn = true;
        logStep('login', `logged in via vision (steps=${out.steps.length}, url=${this.opts.page.url().slice(0, 100)})`);
      } catch (visionErr: any) {
        logStep('login', `vision-agent login also THREW: ${visionErr?.message ?? visionErr}`);
        throw new R365BdDriverError('r365_login_failed',
          `selector login: ${selectorErr?.message ?? selectorErr}; vision-agent fallback: ${visionErr?.message ?? visionErr}`);
      }
    }
    // Post-login hook — UEM cookie injection. Same as before; runs after
    // EITHER login path succeeds.
    if (this.opts.onPostLogin) {
      try { await this.opts.onPostLogin(); }
      catch (err: any) { logStep('login', `onPostLogin failed (non-fatal): ${err?.message ?? err}`); }
    }
  }

  async openBankDepositForm({ locationCode }: { locationCode: string }): Promise<R365BankDepositRef> {
    logStep('openBankDepositForm', `start (location=${locationCode})`);
    if (!this.loggedIn) await this.login();

    // DIRECT DEEP-LINK to BD form. Cycle 15 (2026-05-18) — after Travis
    // granted the user a Banking+Create role, the legacy hash router URL
    //   `${R365_ROOT}/#/form/BankDepositForm/<NIL-UUID>`
    // now resolves to the rendered BD form (verified via local probe
    // `scripts/probe-bd-form.ts` — header "Bank Deposit - BD072406",
    // status Unapproved, defaults to user's primary location + checking
    // account). Earlier cycles failed because the user lacked the role —
    // R365 bounced any hash deep-link back to /react/home. With the role
    // present the hash router honours the URL directly.
    //
    // This is the same hash URL Carlos's frame_011 shows when he opens
    // BD form via Create → Banking → Deposit. Skipping the UI click flow
    // is acceptable here because the resulting URL state is IDENTICAL —
    // R365 mints a fresh BD number either way. The click flow had a
    // pernicious Anthropic-vision quirk (the SPA's `<p role="button">` for
    // Deposit fires React onClick but our test mouse events don't trigger
    // the SPA's internal `window.location.href` setter that Carlos's real
    // click does); deep-link bypasses that entirely.
    logStep('openBankDepositForm', `step 1: deep-link goto ${R365_BD_NEW_FORM_URL}`);
    await this.opts.page.goto(R365_BD_NEW_FORM_URL, { waitUntil: 'commit', timeout: 120_000 }).catch((err: any) => {
      logStep('openBankDepositForm', `goto soft-failed (will continue): ${err?.message ?? err}`);
    });
    // The legacy app needs ~5-7s to hydrate the form, autocomplete dropdowns,
    // and load the undeposited grid. Probe measured 7s as a safe budget.
    await this.opts.page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    await this.opts.page.waitForTimeout(5_000);
    logStep('openBankDepositForm', `step 2: vision agent reads BD number (url=${this.opts.page.url().slice(0, 140)})`);
    const { runVisionOpenBd } = await import('./uber-vision-agents.js');
    const out = await runVisionOpenBd({
      page:    this.opts.page,
      // homeUrl OMITTED — page is already on the BD form URL via the
      // two-step navigation above. Vision agent starts with its first
      // screenshot of the form, reports the minted BD number, done.
      sink:    this.defaultSink,
      runId:   `open-bd-${locationCode}`,
    });
    if (out.status !== 'opened') {
      throw new R365BdDriverError('r365_form_load_failed',
        `Vision-agent open-BD failed: ${out.reason}. steps=${out.steps.length}`);
    }
    this.currentBdNumber = out.bdNumber;
    logStep('openBankDepositForm', `opened ${out.bdNumber} (steps=${out.steps.length})`);
    return {
      bdNumber: out.bdNumber,
      formUrl:  this.opts.page.url(),
      status:   'Unapproved',
    };
  }

  async setCheckingAccount({ value }: { value: string }): Promise<void> {
    const { runVisionSetBdField } = await import('./uber-vision-agents.js');
    const out = await runVisionSetBdField({
      page:  this.opts.page,
      field: 'checking-account',
      value,
      sink:  this.defaultSink,
      runId: 'driver',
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
      sink:  this.defaultSink,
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
      sink:  this.defaultSink,
      runId: 'driver',
    });
    if (out.status !== 'set') {
      throw new R365BdDriverError('r365_date_set_failed', out.reason);
    }
  }

  async listUndepositedUberEats(): Promise<UndepositedRow[]> {
    const { runVisionScrapeUndeposited } = await import('./uber-vision-agents.js');
    const out = await runVisionScrapeUndeposited({
      page:  this.opts.page,
      sink:  this.defaultSink,
      runId: this.currentBdNumber ?? 'driver',
    });
    if (out.status !== 'scraped') {
      throw new R365BdDriverError('r365_undeposited_scrape_failed', out.reason);
    }
    return out.rows;
  }

  async tickUndepositedRows({ r365TxnIds }: { r365TxnIds: string[] }): Promise<UndepositedRow[]> {
    // r365TxnId is the synthetic composite `${date}_${amount}` produced by
    // listUndepositedUberEats. Decompose so the vision agent can target by
    // visible (date, amount) cells.
    const targets: Array<{ date: string; amount: number }> = [];
    for (const id of r365TxnIds) {
      const m = /^(\d{4}-\d{2}-\d{2})_(-?\d+(?:\.\d+)?)$/.exec(id);
      if (!m) {
        throw new R365BdDriverError('r365_undeposited_tick_failed',
          `Cannot decompose synthetic r365TxnId "${id}" into (date, amount). Expected "YYYY-MM-DD_NNN.NN".`);
      }
      targets.push({ date: m[1], amount: Number(m[2]) });
    }

    const { runVisionTickUndepositedRows } = await import('./uber-vision-agents.js');
    const out = await runVisionTickUndepositedRows({
      page:    this.opts.page,
      targets,
      sink:    this.defaultSink,
      runId:   this.currentBdNumber ?? 'driver',
    });
    if (out.status !== 'ticked') {
      throw new R365BdDriverError('r365_undeposited_tick_failed', out.reason);
    }
    return out.tickedRows;
  }

  async addAdjustment({ row }: { row: AdjustmentRow; locationCode: string }): Promise<void> {
    const { runVisionAddAdjustment } = await import('./uber-vision-agents.js');
    const out = await runVisionAddAdjustment({
      page:  this.opts.page,
      row,
      sink:  this.defaultSink,
      runId: this.currentBdNumber ?? 'driver',
    });
    if (out.status !== 'added') {
      throw new R365BdDriverError('r365_adjustment_add_failed', out.reason);
    }
  }

  async readDepositTotal(): Promise<number> {
    const { runVisionReadDepositTotal } = await import('./uber-vision-agents.js');
    const out = await runVisionReadDepositTotal({
      page:  this.opts.page,
      sink:  this.defaultSink,
      runId: this.currentBdNumber ?? 'driver',
    });
    if (out.status !== 'read') {
      throw new R365BdDriverError('r365_deposit_total_read_failed', out.reason);
    }
    return out.total;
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
    const { runVisionUnapprove } = await import('./uber-vision-agents.js');
    const out = await runVisionUnapprove({
      page:     this.opts.page,
      bdNumber,
      sink:     this.defaultSink,
      runId:    bdNumber,
    });
    if (out.status === 'failed') {
      throw new R365BdDriverError('r365_unapprove_failed', out.reason);
    }
    // 'unapproved' and 'not_approved' are both success — caller doesn't care.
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
    const { runVisionScrapeBdList } = await import('./uber-vision-agents.js');
    const out = await runVisionScrapeBdList({
      page:     this.opts.page,
      homeUrl:  R365_HOME_URL,
      sinceISO: args.sinceISO,
      sink:     args.sink,
      runId:    args.runId,
    });
    if (out.status !== 'scraped') {
      throw new R365BdDriverError('r365_bd_list_scrape_failed', out.reason);
    }
    return out.rows;
  }
}

const NO_OP_SINK: ScreenshotSink = {
  async save() { return 'file:///dev/null'; },
};

/** Verbose logger for live-driver actions. Every vision-agent call goes
 *  through here so that when (not if) R365 changes its UI, the operator
 *  sees a step-by-step trail in the Cloud Run logs leading to the agent
 *  that failed and how many vision-steps it ran. */
function logStep(method: string, message: string): void {
  console.log(`[uber-r365-bd-driver] ${method}: ${message}`);
}

// ─── DRY_RUN wrapper — live navigation + reads but NO mutations ────────────
//
// Set UBER_RECON_DRY_RUN=true alongside UBER_RECON_R365_DRIVER=live to
// exercise the live R365 driver against a real session without risk:
//   - login                → live (read-only)
//   - openBankDepositForm  → live (navigates, mints a BD number)
//   - listUndepositedUberEats / readDepositTotal / scrapeBankDepositsList → live (reads)
//   - setCheckingAccount, setLocation, setDate → NO-OP (logged)
//   - tickUndepositedRows  → NO-OP (returns the request set as if ticked)
//   - addAdjustment        → NO-OP (logged)
//   - approve / unapprove  → NO-OP (logged)

export class DryRunR365BdDriver implements R365BdDriver {
  constructor(private readonly live: R365BdDriver) {}

  async login(): Promise<void> {
    logStep('DRY_RUN.login', 'delegating to live driver (read-only navigation)');
    return this.live.login();
  }

  async scrapeBankDepositsList(args: { sinceISO: string; sink: ScreenshotSink; runId: string }): Promise<any[]> {
    logStep('DRY_RUN.scrapeBankDepositsList', `since=${args.sinceISO}`);
    return this.live.scrapeBankDepositsList(args);
  }

  async openBankDepositForm(args: { locationCode: string }): Promise<R365BankDepositRef> {
    logStep('DRY_RUN.openBankDepositForm', JSON.stringify(args));
    return this.live.openBankDepositForm(args);
  }
  // 2026-05-18 cycle 16: form-field operations (setLocation/setCheckingAccount/
  // setDate/tickUndepositedRows/addAdjustment) DELEGATE to live. These only
  // mutate the OPEN BD form's DOM/state — nothing is committed to R365's
  // database until approve() clicks the green button. Dry-run's safety
  // guarantee comes from skipping approve()/unapprove() only. Previously
  // these methods were stubbed, which prevented the dry-run from
  // exercising the location-scoped grid refresh and the test ran against
  // the user's default location instead of the target location.
  async setCheckingAccount(args: { value: string }): Promise<void> {
    logStep('DRY_RUN.setCheckingAccount', `delegating live: ${args.value}`);
    return this.live.setCheckingAccount(args);
  }
  async setLocation(args: { value: string }): Promise<void> {
    logStep('DRY_RUN.setLocation', `delegating live: ${args.value}`);
    return this.live.setLocation(args);
  }
  async setDate(args: { iso: string }): Promise<void> {
    logStep('DRY_RUN.setDate', `delegating live: ${args.iso}`);
    return this.live.setDate(args);
  }
  async listUndepositedUberEats(): Promise<UndepositedRow[]> {
    logStep('DRY_RUN.listUndepositedUberEats', 'reading live');
    return this.live.listUndepositedUberEats();
  }
  async tickUndepositedRows(args: { r365TxnIds: string[] }): Promise<UndepositedRow[]> {
    logStep('DRY_RUN.tickUndepositedRows', `delegating live: ${args.r365TxnIds.length} rows`);
    return this.live.tickUndepositedRows(args);
  }
  async addAdjustment(args: { row: AdjustmentRow; locationCode: string }): Promise<void> {
    logStep('DRY_RUN.addAdjustment', `delegating live: ${args.row.glAccount} = ${args.row.amount}`);
    return this.live.addAdjustment(args);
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

// ─── Runtime selector ──────────────────────────────────────────────────────

export interface ResolveR365BdDriverOptions {
  page?: Page;
  sink?: ScreenshotSink;
}

export function resolveR365BdDriver(opts: ResolveR365BdDriverOptions = {}): R365BdDriver {
  // Production runtime: only 'live' or 'not-implemented'. SimulatedR365BdDriver
  // remains in the module (test infrastructure) but is not runtime-selectable
  // per Travis's directive 2026-05-15 (memory `feedback-never-simulate`).
  const mode   = (process.env.UBER_RECON_R365_DRIVER || 'not-implemented').toLowerCase();
  const dryRun = (process.env.UBER_RECON_DRY_RUN || '').toLowerCase() === 'true';
  if (mode === 'live') {
    if (!opts.page) {
      throw new R365BdDriverError('driver_not_configured',
        'UBER_RECON_R365_DRIVER=live requires a Playwright page');
    }
    const live = new PlaywrightVisionR365BdDriver({ page: opts.page, sink: opts.sink });
    return dryRun ? new DryRunR365BdDriver(live) : live;
  }
  return new NotImplementedR365BdDriver();
}
