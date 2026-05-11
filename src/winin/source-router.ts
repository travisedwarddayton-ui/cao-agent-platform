// Component B — source router.
//
// Routes an inbound DepositEmail to the appropriate parser (C1
// ATH-Móvil, C2 Cash App) or to quarantine, based on the From: header.
//
// Pure function. No I/O. No state. Fully testable in isolation. The
// architecture deliberately separates this from the parsers themselves
// (anti-requirement §4.6.4: "Never collapse the two sources into one
// parser") so a regex change in one parser cannot affect routing for
// the other.

import type { DepositEmail, DepositSource, QuarantineReason } from './types.js';

export interface RouteResult {
  /** Where to send this email. `source` is set iff the router could
   *  match. `quarantine` is the reason for quarantine if not. */
  source:     DepositSource | null;
  quarantine: QuarantineReason | null;
  /** Human-readable explanation — written to the operator console row
   *  on quarantine, useful for debugging the From: regex. */
  reason:     string;
}

// Routing table. Order matters only for performance — the matchers are
// disjoint. Update with care: every change is a behavioral change to
// what reaches the ledger. Adding a third source requires:
//
//   1. New DepositSource union member in types.ts
//   2. New entry here with its own matcher
//   3. New parser file (C3) with its own regex
//   4. New IWCS dropdown literal verified against the form
//
// Anti-requirement §4.6.4 (architecture.md): "Never collapse the two
// sources into one parser." This applies to the router too — we never
// unify matchers behind a single `from === '*@money.*'` heuristic.

// All matchers anchor on `$` (end of address) AFTER normalizeFrom has
// stripped any display-name wrapper. This blocks the phishing class
// `attacker@athmovil.com.evil-phisher.ru` — `\b` would let it through.
const ROUTES: Array<{ source: DepositSource; match: (from: string) => boolean }> = [
  {
    source: 'ATH-Móvil',
    // ATH-Móvil sender addresses observed from Carlos's description in
    // findings.md (G-5 unverified — actual .eml samples will tighten
    // this regex). Evertec operates the ATH network.
    match: (from) =>
      /@athmovil\.com$/i.test(from) || /@evertec\.com$/i.test(from),
  },
  {
    source: 'Cash App',
    // Cash App is operated by Block / Square. Senders observed in the
    // wild are `cash@square.com`, `noreply@cash.app`. Same G-5 caveat
    // applies — tighten on real samples.
    match: (from) =>
      /@cash\.app$/i.test(from) || /@square\.com$/i.test(from),
  },
];

/** Normalize a From: header. Some inbound emails wrap with display
 *  names like `"ATH Móvil" <notification@athmovil.com>`; strip to just
 *  the angle-bracket address when present. */
export function normalizeFrom(from: string): string {
  const m = /<([^>]+)>/.exec(from);
  return (m ? m[1] : from).trim();
}

/** Pure routing function. Never throws. Always returns a verdict. */
export function routeDepositEmail(email: DepositEmail): RouteResult {
  const from = normalizeFrom(email.from);
  if (from === '') {
    return {
      source:     null,
      quarantine: 'unknown_sender',
      reason:     'From: header is empty after normalization',
    };
  }
  for (const route of ROUTES) {
    if (route.match(from)) {
      return { source: route.source, quarantine: null, reason: `matched ${route.source}` };
    }
  }
  return {
    source:     null,
    quarantine: 'unknown_sender',
    reason:     `From: "${from}" matched no known payment source (expected @athmovil.com / @evertec.* / @cash.app / @square.com)`,
  };
}
