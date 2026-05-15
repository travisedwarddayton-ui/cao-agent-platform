// Uber Eats Manager driver port.
//
// Travis 2026-05-14: read UEM by vision-scraping the merchant dashboard,
// matching the existing pattern that reads R365 the same way for DSS.
// No partner API. No email-parsing fallback.
//
// Three implementations live behind one interface:
//
//   - NotImplementedUemDriver: the fail-closed default. Refuses cleanly
//     with `driver_not_configured` so the graph never reaches R365 if
//     deployment forgot to wire a real driver.
//
//   - SimulatedUemDriver: a deterministic in-memory driver seeded with
//     fixtures (default: the canonical Quail Roost 2026-05-04 → 2026-05-10
//     walkthrough). Used by tests, by the dev simulator, and as the seed
//     for runbook-replay scenarios.
//
//   - PlaywrightVisionUemDriver: drives a Playwright Page over UEM and
//     hands off to the vision agent to read the Pay breakdown panel.
//     This class is the production driver; it lives below the
//     interface so the graph never depends on the implementation.
//
// Selection happens at runtime via UBER_RECON_UEM_DRIVER env var:
//     'not-implemented' (default) | 'simulated' | 'live'
// The default refuses unless an operator explicitly opts in — same
// pattern used for the Winin driver, so a misconfigured deploy fails
// loudly instead of mutating the wrong system.

import type { Page } from 'playwright';

import type { UberPayout } from './uber-commit-types.js';
import type { ScreenshotSink } from './vision-approve-agent.js';

// ─── Port ──────────────────────────────────────────────────────────────────

export interface UemDriver {
  /** Navigate UEM so that the named store is active in the global store
   *  selector. Idempotent — calling twice with the same id is a no-op.
   *  Throws UemDriverError on failure. */
  selectStore(args: { storeId: string; storeName: string }): Promise<void>;

  /** Open Payments → Payouts → set the date-range picker to the given
   *  Mon→Sun pay period. */
  openPayoutsForPeriod(args: { startIso: string; endIso: string }): Promise<void>;

  /** Read the Pay Breakdown panel (Earnings / Marketing / Uber Fees /
   *  NOE Adj / Net Taxes sub-lines / Total Payout) and return a typed
   *  UberPayout. Implementations capture screenshots into the supplied
   *  sink — the vision-agent driver writes one screenshot per agent
   *  step under tag `uem-payout-scrape`. */
  readPayBreakdown(args: { sink: ScreenshotSink; runId: string }): Promise<UberPayout>;
}

export class UemDriverError extends Error {
  constructor(readonly reasonCode: string, message: string) {
    super(message);
    this.name = 'UemDriverError';
  }
}

// ─── NotImplemented (fail-closed default) ──────────────────────────────────

export class NotImplementedUemDriver implements UemDriver {
  async selectStore(): Promise<void> {
    throw new UemDriverError('driver_not_configured',
      'UemDriver not configured. Set UBER_RECON_UEM_DRIVER=simulated|live to enable.');
  }
  async openPayoutsForPeriod(): Promise<void> {
    throw new UemDriverError('driver_not_configured',
      'UemDriver not configured. Set UBER_RECON_UEM_DRIVER=simulated|live to enable.');
  }
  async readPayBreakdown(): Promise<UberPayout> {
    throw new UemDriverError('driver_not_configured',
      'UemDriver not configured. Set UBER_RECON_UEM_DRIVER=simulated|live to enable.');
  }
}

// ─── Simulated (fixture-backed; deterministic) ─────────────────────────────

export interface SimulatedUemFixture {
  uemStoreId:     string;
  payPeriodStart: string;
  payPeriodEnd:   string;
  payout:         UberPayout;
}

/** Default fixture set — the canonical Quail Roost run from the 2026-05-14
 *  walkthrough. Add more fixtures here (or seed via constructor) for tests
 *  covering other locations / pay periods. */
export const DEFAULT_UEM_FIXTURES: SimulatedUemFixture[] = [
  {
    uemStoreId:     'quail-roost-uem-id',
    payPeriodStart: '2026-05-04',
    payPeriodEnd:   '2026-05-10',
    payout: {
      totalPayout:                    1718.87,
      earnings:                       2593.22,
      marketing:                      -214.57,
      uberFees:                       -635.33,
      netOrderErrorAdjustments:       -24.45,
      netTaxes:                       0.00,
      taxOnEarnings:                  179.18,
      taxOnNetOrderErrorAdjustments:  -1.72,
      marketplaceFacilitatorTax:      -177.46,
      settlementDate:                 '2026-05-12',
      transactionId:                  'A8F7NHKPOD8TQ5Y',
      readAt:                         '2026-05-14T20:43:00Z',
      // From UEM Daily-payout strip (frames 0006 + 0012 + 0018 of the 2026-05-14 walkthrough).
      dailyBreakdown: [
        { date: '2026-05-04', sales: 193.68, totalPayout: 107.76 },
        { date: '2026-05-05', sales: 299.18, totalPayout: 210.33 },
        { date: '2026-05-06', sales: 308.72, totalPayout: 215.21 },
        { date: '2026-05-07', sales: 176.25, totalPayout: 110.59 },
        { date: '2026-05-08', sales: 150.87, totalPayout:  73.14 },
        { date: '2026-05-09', sales: 539.03, totalPayout: 366.76 },
        { date: '2026-05-10', sales: 925.49, totalPayout: 635.08 },
      ],
    },
  },
];

export class SimulatedUemDriver implements UemDriver {
  private currentStoreId:   string | null = null;
  private currentPeriod:    { startIso: string; endIso: string } | null = null;

  constructor(private readonly fixtures: SimulatedUemFixture[] = DEFAULT_UEM_FIXTURES) {}

  async selectStore({ storeId }: { storeId: string; storeName: string }): Promise<void> {
    if (!this.fixtures.some(f => f.uemStoreId === storeId)) {
      throw new UemDriverError('uem_store_not_found',
        `Simulated UEM has no fixture for storeId=${storeId}`);
    }
    this.currentStoreId = storeId;
  }

  async openPayoutsForPeriod(args: { startIso: string; endIso: string }): Promise<void> {
    if (!this.currentStoreId) {
      throw new UemDriverError('uem_store_not_found',
        'openPayoutsForPeriod called before selectStore');
    }
    this.currentPeriod = args;
  }

  async readPayBreakdown(): Promise<UberPayout> {
    if (!this.currentStoreId || !this.currentPeriod) {
      throw new UemDriverError('uem_breakdown_unreadable',
        'readPayBreakdown called before selectStore / openPayoutsForPeriod');
    }
    const fixture = this.fixtures.find(f =>
      f.uemStoreId === this.currentStoreId &&
      f.payPeriodStart === this.currentPeriod!.startIso &&
      f.payPeriodEnd   === this.currentPeriod!.endIso,
    );
    if (!fixture) {
      throw new UemDriverError('uem_no_payout_for_period',
        `Simulated UEM has no payout fixture for store=${this.currentStoreId} period=${this.currentPeriod.startIso}..${this.currentPeriod.endIso}`);
    }
    return { ...fixture.payout };
  }
}

// ─── Playwright-vision driver (production) ─────────────────────────────────

export interface PlaywrightVisionUemDriverOptions {
  page: Page;
}

/** Production driver. Each method composes Playwright nav with a vision-agent
 *  read step (mirroring the DSS approve pattern). The vision prompts and
 *  tool definitions live in `uber-vision-agents.ts`; this class is the
 *  thin orchestrator that maps driver-method calls onto vision-agent runs. */
export class PlaywrightVisionUemDriver implements UemDriver {
  constructor(private readonly opts: PlaywrightVisionUemDriverOptions) {}

  async selectStore({ storeId, storeName }: { storeId: string; storeName: string }): Promise<void> {
    const { page } = this.opts;
    // UEM dashboard lives at merchants.ubereats.com/manager/home/<uemStoreId>.
    // Direct navigation by id is the most reliable approach — falls back to
    // the global store-selector dropdown if the URL form changes.
    await page.goto(`https://merchants.ubereats.com/manager/home/${encodeURIComponent(storeId)}`, {
      waitUntil: 'load',
      timeout:   60_000,
    });
    // Verify the active store header matches storeName before we trust the
    // page. Done via DOM (no vision step) because the header is a known
    // stable selector — vision is only used for the breakdown read.
    const header = await page.locator('[data-testid="store-selector-active"]')
                              .first()
                              .innerText({ timeout: 30_000 })
                              .catch(() => '');
    if (!header || !header.includes(storeName.split(' (')[0])) {
      throw new UemDriverError('uem_store_not_found',
        `UEM active store header "${header}" does not match expected "${storeName}"`);
    }
  }

  async openPayoutsForPeriod(args: { startIso: string; endIso: string }): Promise<void> {
    const { page } = this.opts;
    await page.goto(`https://merchants.ubereats.com/manager/payments/payouts?start=${args.startIso}&end=${args.endIso}`, {
      waitUntil: 'load',
      timeout:   60_000,
    });
    // Wait for the Pay-period chip to render with the expected dates.
    await page.locator('[data-testid="payouts-period-chip"]')
              .filter({ hasText: args.startIso.slice(5) })
              .first()
              .waitFor({ timeout: 30_000 })
              .catch(() => { /* fall through; vision will catch absent breakdown */ });
  }

  async readPayBreakdown(args: { sink: ScreenshotSink; runId: string }): Promise<UberPayout> {
    const { runVisionScrapeUemPayout } = await import('./uber-vision-agents.js');
    const out = await runVisionScrapeUemPayout({
      page: this.opts.page,
      sink: args.sink,
      runId: args.runId,
    });
    if (out.status !== 'scraped') {
      throw new UemDriverError('uem_breakdown_unreadable',
        `Vision agent failed to read UEM Pay breakdown: ${out.reason}`);
    }
    return out.payout;
  }
}

// ─── Runtime selector ──────────────────────────────────────────────────────

export interface ResolveUemDriverOptions {
  page?: Page;
}

export function resolveUemDriver(opts: ResolveUemDriverOptions = {}): UemDriver {
  // Production runtime: only 'live' or 'not-implemented'. The simulated
  // driver remains in the module (used by vitest mocks via direct import)
  // but is not selectable at runtime — Travis's directive 2026-05-15:
  // no fake paths in production.
  const mode = (process.env.UBER_RECON_UEM_DRIVER || 'not-implemented').toLowerCase();
  if (mode === 'live') {
    if (!opts.page) {
      throw new UemDriverError('driver_not_configured',
        'UBER_RECON_UEM_DRIVER=live requires a Playwright page to be passed in');
    }
    return new PlaywrightVisionUemDriver({ page: opts.page });
  }
  return new NotImplementedUemDriver();
}
