// Scrape-until-stable helper.
//
// R365's grid + journal scrapers are flaky — same query returns 17 rows on
// one attempt and 0 on the next, or extracts journal D/C cleanly one moment
// and not at all the next. For accounting we cannot trust a single read.
//
// Pattern: read N times, require two CONSECUTIVE readings that agree on the
// fields we care about. That agreement is what we treat as truth. If readings
// never converge across maxAttempts, the caller gets a structured "unstable"
// result (with all readings captured for diagnostics) and decides what to do
// — for the approval gate, unstable === refuse to approve.

export interface StableReading<T> {
  stable:   true;
  value:    T;
  attempts: number;
}

export interface UnstableReading<T> {
  stable:    false;
  readings:  T[];
  attempts:  number;
  lastValue: T;
}

export type ScrapeResult<T> = StableReading<T> | UnstableReading<T>;

export interface ScrapeOptions<T> {
  /** Function deciding when two readings represent the same R365 state. */
  isEqual:        (a: T, b: T) => boolean;
  /** Cap on attempts. Default 4. */
  maxAttempts?:   number;
  /** Wait between attempts in ms. Default 1500. */
  delayMs?:       number;
  /**
   * Optional predicate that marks a reading as "fully discardable" — e.g.
   * an obviously empty result that should restart the comparison rather
   * than be matched against. Use sparingly: a stable empty IS a valid
   * negative answer in many cases (the row genuinely doesn't exist).
   */
  shouldDiscard?: (value: T) => boolean;
  /** Optional label for log lines. */
  label?:         string;
}

export async function scrapeUntilStable<T>(
  scrape: () => Promise<T>,
  opts:   ScrapeOptions<T>,
): Promise<ScrapeResult<T>> {
  const maxAttempts = opts.maxAttempts ?? 4;
  const delayMs     = opts.delayMs     ?? 1_500;
  const readings: T[] = [];
  let prev: T | null = null;

  for (let i = 1; i <= maxAttempts; i++) {
    let value: T;
    try {
      value = await scrape();
    } catch (err: any) {
      if (opts.label) {
        console.warn(`[stable:${opts.label}] attempt ${i} threw: ${err.message ?? err}`);
      }
      // A throw resets the comparison — treat as a discardable reading.
      readings.push(undefined as unknown as T);
      prev = null;
      if (i < maxAttempts) await wait(delayMs);
      continue;
    }

    if (opts.shouldDiscard && opts.shouldDiscard(value)) {
      if (opts.label) console.log(`[stable:${opts.label}] attempt ${i} discardable; resetting comparison`);
      readings.push(value);
      prev = null;
      if (i < maxAttempts) await wait(delayMs);
      continue;
    }

    if (prev !== null && opts.isEqual(prev, value)) {
      if (opts.label) console.log(`[stable:${opts.label}] stabilised after ${i} attempts`);
      return { stable: true, value, attempts: i };
    }

    readings.push(value);
    prev = value;
    if (i < maxAttempts) await wait(delayMs);
  }

  if (opts.label) {
    console.warn(`[stable:${opts.label}] never stabilised across ${maxAttempts} attempts`);
  }
  return { stable: false, readings, attempts: maxAttempts, lastValue: prev as T };
}

function wait(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}
