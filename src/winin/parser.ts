// Deposit-email parser: subject/body → WininExtractedFields.
//
// Pure function. No I/O. Fully testable against fixtures.
//
// ── Evidence basis ─────────────────────────────────────────────────────────
// ATH Móvil subject format observed in the 2026-04-22 Zoom walkthrough
// (frame d15-035, accounting@wininpr.com inbox at 09:28 AM):
//
//   Pedro Ithier-(787) 503-4109 te pagó $50.00
//   Yamil Moreira-(787) 347-6976 te pagó $130.00
//   Christian Rivera-(787) 612-8307 te pagó $5.38
//   Dayaner Encarnacion-(787) 393-7712 te pagó $48.50
//   hector luis reyes roman-(939) 243-8366 te pagó $20.00
//   jose rodriguez-(787) 485-2930 te pagó $12.00
//
// Pattern: <NAME>-(<AREA>) <PREFIX>-<LINE> te pagó $<AMOUNT>
//
// Names may contain accents and the original case is preserved.
// Phone area codes observed: 787, 939 (both valid Puerto Rico).
// Amount is always USD with 2 decimals; comma thousand-separators are
// possible (defensive split) but not observed in the 8 sample subjects.
//
// Email senders observed (the source-router already classifies these):
//   notificaciones@athmovil.com
//   no-reply@athmovil.com
//   (Cash App equivalents — TBD, no fixture yet)
//
// ── Output contract ────────────────────────────────────────────────────────
// Returns the canonical WininExtractedFields shape consumed by
// `submitProposal` in src/winin/store.ts. Caller is responsible for the
// IWCS wallet lookup (phone → customer) that fills `WininWalletLookup`.

import type { WininExtractedFields } from './store.js';
import type { DepositSource } from './types.js';

export type TransactionType = 'deposit' | 'refund';

export interface ParseSuccess {
  ok:        true;
  /** Whether this is incoming money (deposit) or outgoing money (refund).
   *  Refund subjects don't carry a phone number, so the caller cannot
   *  FK them to a customer by phone — see deposit-ingest-graph for the
   *  refund-handling branch. */
  type:      TransactionType;
  extracted: WininExtractedFields;
  /** Set to the canonical source-router label so the caller doesn't need
   *  to double-route. ATH Móvil → 'ATH-Móvil', Cash App → 'Cash App'. */
  source:    DepositSource;
}

export interface ParseFailure {
  ok:     false;
  /** Stable code for analytics / parser-failure-rate dashboards.
   *   'subject_unrecognized'  — neither ATH-Móvil nor Cash App regex hit
   *   'amount_unparseable'    — matched a regex but couldn't extract a positive amount
   *   'name_missing'          — matched but the name capture is empty
   *   'cash_app_not_implemented' — Cash App routing matched but we have no parser yet
   */
  reason: 'subject_unrecognized' | 'amount_unparseable' | 'name_missing' | 'cash_app_not_implemented';
  detail: string;
}

export type ParseResult = ParseSuccess | ParseFailure;

export interface ParserInput {
  source:  DepositSource;        // from the source-router; we trust this label
  subject: string;
  body:    string;                // raw email body (used for rawMessage + defensive fallback)
  receivedAt: string;             // ISO; used by defaultReason
}

// ─── ATH Móvil ──────────────────────────────────────────────────────────────
//
// Three subject shapes observed in production (verified 2026-05-13 against
// real `accounting@wininpr.com` headers — see project_winin_real_email_headers):
//
//   1. INCOMING / Spanish:
//        "Pedro Ithier-(787) 503-4109 te pagó $50.00"
//   2. INCOMING / English:
//        "Julio Morales-(787) 452-7775 paid you $24.00"
//   3. REFUND (outgoing):
//        "You refunded $1.00 to Cristian Agosto"
//
// (1) and (2) share an identical name/phone/amount template differing only
// in the verb phrase, so one regex covers both via alternation. (3) is a
// different shape — no phone in the subject; caller must match the refunded-
// customer to an existing customer doc by name.
//
// Common-template breakdown for (1)+(2):
//   ^(.+?)              name (lazy, stops at first " -(" or " -")
//   \s*-\s*             separator
//   \(?(\d{3})\)?       area code, parens optional
//   \s*(\d{3})-(\d{4})  phone prefix-line
//   \s+(te\s+pag[óo]|paid\s+you)\s+   Spanish or English verb (capture so we know)
//   \$([\d,]+\.\d{2})   amount, USD, 2 decimals
//
// Refund shape:
//   ^You\s+refunded\s+\$([\d,]+\.\d{2})\s+to\s+(.+)$
//
// All anchored at start, case-insensitive on the verb so "Te Pagó" / "Paid You"
// also match.

const ATHMOVIL_DEPOSIT_SUBJECT = /^(.+?)\s*-\s*\(?(\d{3})\)?\s*(\d{3})-(\d{4})\s+(te\s+pag[óo]|paid\s+you)\s+\$([\d,]+\.\d{2})/i;
const ATHMOVIL_REFUND_SUBJECT  = /^You\s+refunded\s+\$([\d,]+\.\d{2})\s+to\s+(.+?)\s*$/i;

/** Pull the CUSTOMER's email from the ATH body ("*Email:* alamop64@gmail.com").
 *  A fallback identity signal used when the display name is absent. */
function extractCustomerEmail(body: string): string | undefined {
  const m = (body ?? '').match(/Email\*?\s*:?\s*\*?\s*([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i);
  return m ? m[1].toLowerCase() : undefined;
}

function parseAthMovil(input: ParserInput): ParseResult {
  // Try deposit (Spanish OR English) first — the common case (~21/25 in the
  // 2026-05-13 sample).
  const dep = input.subject.match(ATHMOVIL_DEPOSIT_SUBJECT);
  if (dep) {
    const [, rawName, area, prefix, line, /* verb */, rawAmount] = dep;
    // ATH renders a sender with no display name as the literal "null null".
    // Treat that as ABSENT (empty) — the phone (and the customer email below)
    // are the identity; downstream holds it for review rather than rejecting
    // it as a name mismatch.
    const trimmedName = rawName.trim().replace(/\s+/g, ' ');
    const customerName = /^(?:null\s+)*null$/i.test(trimmedName) ? '' : trimmedName;
    const phone = `${area}${prefix}${line}`;
    const amount = Number(rawAmount.replace(/,/g, ''));
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, reason: 'amount_unparseable', detail: `amount string "${rawAmount}" → ${amount}` };
    }
    const customerEmail = extractCustomerEmail(input.body);
    // Canonical IWCS reason: "ATH Movil M/D/YYYY h:MM AM/PM Devo".
    const defaultReason = buildDefaultReason('ATH Movil', input.receivedAt);
    return {
      ok:     true,
      type:   'deposit',
      source: 'ATH-Móvil',
      extracted: {
        customerName,
        phone,
        amount:         Math.round(amount * 100) / 100,
        promoCode:      null,
        isFirstDeposit: false,        // unknown from email alone; IWCS lookup decides
        rawMessage:     input.body,
        source:         'ATH Movil',  // literal label the IWCS Reason expects
        defaultReason,
        ...(customerEmail ? { customerEmail } : {}),
      },
    };
  }

  // Try refund shape next. Refunds carry name + amount, no phone — the
  // graph must attribute by name lookup against existing customers.
  const ref = input.subject.match(ATHMOVIL_REFUND_SUBJECT);
  if (ref) {
    const [, rawAmount, rawName] = ref;
    const customerName = rawName.trim().replace(/\s+/g, ' ');
    if (!customerName) {
      return { ok: false, reason: 'name_missing', detail: 'refund-target name capture empty' };
    }
    const amount = Number(rawAmount.replace(/,/g, ''));
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, reason: 'amount_unparseable', detail: `refund amount "${rawAmount}" → ${amount}` };
    }
    const defaultReason = buildDefaultReason('ATH Movil refund', input.receivedAt);
    return {
      ok:     true,
      type:   'refund',
      source: 'ATH-Móvil',
      extracted: {
        customerName,
        // Refunds have no phone in the email subject. The graph's
        // submit_proposal node attempts attribution by name match against
        // existing customer aliases. Empty string here signals "no phone";
        // downstream code must NOT validate this as a regular phone number.
        phone:          '',
        amount:         Math.round(amount * 100) / 100,
        promoCode:      null,
        isFirstDeposit: false,
        rawMessage:     input.body,
        source:         'ATH Movil',
        defaultReason,
      },
    };
  }

  return { ok: false, reason: 'subject_unrecognized', detail: `ATH-Móvil subject did not match deposit or refund pattern: "${input.subject.slice(0, 120)}"` };
}

// ─── Cash App ───────────────────────────────────────────────────────────────
//
// No subject fixture available yet — gap G-5 in the corpus findings
// (see /Users/travisdayton/winin-corpus/findings.md). Returns a typed
// failure so the dashboard can show how many emails we'd need a fixture
// for to close this gap. The source-router still routes Cash App emails
// correctly; this parser just declines.
function parseCashApp(_input: ParserInput): ParseResult {
  return {
    ok:     false,
    reason: 'cash_app_not_implemented',
    detail: 'Cash App body format fixture not yet collected (corpus gap G-5). Forward two real Cash App deposit emails and the regex can be added in ~30 min.',
  };
}

// ─── Public entry ──────────────────────────────────────────────────────────

export function parseDepositEmail(input: ParserInput): ParseResult {
  switch (input.source) {
    case 'ATH-Móvil': return parseAthMovil(input);
    case 'Cash App':  return parseCashApp(input);
    default:
      return { ok: false, reason: 'subject_unrecognized', detail: `unsupported source: ${String(input.source)}` };
  }
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/** Build the canonical IWCS Reason prefill string in Carlos's exact format
 *  ("ATH Movil 3/18/2026 1:27 PM Devo"). Localized to Puerto Rico time.
 *  Operator nickname comes from env, default 'Devo' (Carlos). */
export function buildDefaultReason(sourceLabel: string, receivedAtIso: string, operatorNickname?: string): string {
  const nickname = operatorNickname || process.env.WININ_OPERATOR_NICKNAME || 'Devo';
  const d = new Date(receivedAtIso);
  if (!Number.isFinite(d.getTime())) return `${sourceLabel} (unknown time) ${nickname}`;

  // Puerto Rico is AST (UTC-04) year-round, no DST. en-US locale produces
  // M/D/YYYY and h:MM AM/PM — exactly the formats Carlos types.
  const date = d.toLocaleDateString('en-US', { timeZone: 'America/Puerto_Rico', month: 'numeric', day: 'numeric', year: 'numeric' });
  const time = d.toLocaleTimeString('en-US', { timeZone: 'America/Puerto_Rico', hour: 'numeric', minute: '2-digit', hour12: true });
  return `${sourceLabel} ${date} ${time} ${nickname}`;
}
