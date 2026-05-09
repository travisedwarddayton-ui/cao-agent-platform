// Winin deposit ledger — MongoDB-backed store for deposit reconciliation proposals.
//
// A "deposit proposal" is the unit of work: one customer-facing deposit email →
// one ledger row. The Winin worker agent (Python, on a dedicated VM) submits
// proposals via POST; Carlos reviews in the Sportsbook Finance tile; on approval
// the worker executes the deposit in IWCS via Citrix and records the result.
//
// All lifecycle transitions are recorded on the document itself — the ledger
// doubles as the audit trail. No separate event log collection is needed.

import type { Collection, Filter } from 'mongodb';
import { getDb } from '../db/mongo.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type WininDepositStatus =
  | 'pending'    // proposal submitted by worker, awaiting Carlos's review
  | 'approved'   // Carlos approved; execution queued
  | 'rejected'   // Carlos rejected; no deposit will occur
  | 'executed'   // worker completed the deposit in IWCS
  | 'failed';    // worker attempted execution but IWCS rejected/errored

export type WininMatchVerdict = 'match' | 'mismatch' | 'unverified';

export interface WininExtractedFields {
  customerName:    string;
  phone:           string;   // digits-only; never stored with formatting
  amount:          number;   // USD; rounded to 2 decimals on write
  promoCode:       string | null;
  isFirstDeposit:  boolean;
  rawMessage:      string;   // body of the email, preserved for audit
  // D-005: deposit source label that feeds the canonical IWCS Reason
  // ("ATH Movil <date> <time> <nickname>"). The Python parser sets it
  // per branch — "ATH Movil" today, "Cash App" once that parser lands.
  // Optional for backwards-compat with pre-D-005 ledger rows.
  source?:         string;
  // D-005: pre-rendered canonical Reason string the worker proposes on
  // every email. The ledger UI prefills the editable Note input from
  // this; Carlos accepts or overrides before clicking Approve. Whatever
  // ends up in approvedNote is what the bot types into IWCS — defaultReason
  // is the prefill, never the post (D3 human-in-the-loop).
  defaultReason?:  string;
}

export interface WininWalletLookup {
  phone:       string;            // same digits-only format as extracted.phone
  customer:    string | null;     // null when IWCS returned "not found"
  balance:     number | null;     // USD; null when not found
  lookedUpAt:  Date;
  // G-6 / G-7: customer-banner reads. All optional — older proposals
  // (pre-G-6) do not have these. Treat undefined as "not yet captured."
  accountStatus?:     string | null;
  canLogOn?:          boolean | null;
  excludedAreas?:     string | null;
  suspension?:        string | null;
  failedClawbacks?:   string | null;
  verificationState?: string | null;
  language?:          string | null;   // used by buildConfirmationBody (G-7)
}

export interface WininMatch {
  overall:     WininMatchVerdict;
  nameMatch:   boolean;           // case-insensitive, token-set compare
  phoneFound:  boolean;
  notes:       string | null;     // human-readable explanation when mismatch
}

export interface WininExecutionResult {
  txId:                string;                                      // worker-generated, unique
  balanceBefore:       number | null;
  balanceAfter:        number | null;
  voucherApplied:      { code: string; amount: number } | null;     // non-null when FIRST_DEP voucher was created
  executedAt:          Date;
  evidenceScreenshot:  string | null;                               // path on the worker VM or object-storage URL
  error:               string | null;                               // non-null when status='failed'
}

export interface WininDepositDoc {
  _id:           string;                // proposal ID: `winin-<emailId>` for idempotent submits
  emailId:       string;
  emailFrom:     string;
  emailSubject:  string;
  receivedAt:    Date;

  extracted:  WininExtractedFields;
  wallet:     WininWalletLookup;
  match:      WininMatch;

  status:      WininDepositStatus;
  createdAt:   Date;
  updatedAt:   Date;

  approvedAt:        Date | null;
  approvedBy:        string | null;    // userId of the human who approved
  // Amount Carlos confirmed at approval time. Usually identical to
  // extracted.amount (the email); may differ if Carlos overrode the value
  // from the deposit-amount input field in the ledger UI before clicking
  // Approve. Null while pending. When executing, the worker MUST use this
  // if set, falling back to extracted.amount when null.
  approvedAmount:    number | null;
  // Free-text note Carlos confirmed at approval time. Mirrors the string
  // Carlos types into IWCS by hand today ("Customer Name M/D/YYYY h:MM AM")
  // — the executor pastes it into IWCS's deposit-note field so the audit
  // trail matches what a manual operator would have recorded.
  approvedNote:      string | null;
  rejectedAt:        Date | null;
  rejectedBy:        string | null;
  rejectionReason:   string | null;

  execution:  WininExecutionResult | null;

  evidenceScreenshots:  string[];      // verification shots from the worker

  // Customer confirmation reply state (D-006). Set by src/winin/notify.ts
  // after recordExecution transitions a row to 'executed'. Decoupled
  // from execution itself so a failed reply never rolls back the
  // posted deposit. Absent on rows whose ingest predates the feature
  // — treat undefined as "not yet attempted."
  confirmationEmail?: {
    sent:     boolean;
    sentAt:   Date;
    threadId: string | null;
    error:    string | null;
  };
}

// Input shape for POST /api/winin/deposits — what the worker sends.
export interface WininProposalInput {
  emailId:       string;
  emailFrom:     string;
  emailSubject:  string;
  receivedAt:    Date | string;        // ISO string accepted; coerced on write
  extracted:     WininExtractedFields;
  wallet:        Omit<WininWalletLookup, 'lookedUpAt'> & { lookedUpAt?: Date | string };
  evidenceScreenshots?: string[];
}

// Aggregation returned by /api/winin/deposits/summary — the Finance agent's
// orient context pulls this on first message.
export interface WininDailySummary {
  date:          string;                                // YYYY-MM-DD, local
  total:         number;                                // deposit count
  totalAmount:   number;                                // USD, approved+executed+pending
  byStatus:      Record<WininDepositStatus, number>;
  matchRate:     number;                                // pct of proposals with match.overall==='match'
  mismatchRate:  number;                                // pct mismatch
  phoneNotFoundRate: number;                            // pct with phoneFound === false
  largestPending:    number | null;                     // max amount where status==='pending'
  highValuePending:  WininDepositDoc[];                 // pending rows > $500
  recentMismatches:  WininDepositDoc[];                 // last 5 mismatches
}

// ─── Collection accessor ─────────────────────────────────────────────────────

export const WININ_DEPOSITS_COLLECTION = 'winin_deposits';

export async function wininDepositsCol(): Promise<Collection<WininDepositDoc>> {
  return (await getDb()).collection<WininDepositDoc>(WININ_DEPOSITS_COLLECTION);
}

// ─── Match computation ───────────────────────────────────────────────────────

/** Normalize a name for comparison — lowercase, collapse whitespace, strip punctuation. */
function normalizeName(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\s]/gu, ' ').split(/\s+/).filter(Boolean).join(' ');
}

/** Are two names the same human, tolerating word-order and extra middle names? */
function namesMatch(a: string, b: string): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const sa = new Set(na.split(' '));
  const sb = new Set(nb.split(' '));
  // Full token-set equality, OR one is a subset of the other (middle-name difference)
  if (sa.size === sb.size && [...sa].every(t => sb.has(t))) return true;
  const smaller = sa.size < sb.size ? sa : sb;
  const larger  = sa.size < sb.size ? sb : sa;
  return [...smaller].every(t => larger.has(t));
}

export function computeMatch(extracted: WininExtractedFields, wallet: WininWalletLookup): WininMatch {
  if (!wallet.customer) {
    return { overall: 'mismatch', nameMatch: false, phoneFound: false, notes: 'phone not found in IWCS' };
  }
  const ok = namesMatch(extracted.customerName, wallet.customer);
  if (ok) {
    return { overall: 'match', nameMatch: true, phoneFound: true, notes: null };
  }
  return {
    overall: 'mismatch',
    nameMatch: false,
    phoneFound: true,
    notes: `name mismatch: email says "${extracted.customerName}" but IWCS says "${wallet.customer}"`,
  };
}

// ─── Write operations ────────────────────────────────────────────────────────

function round2(n: number): number { return Math.round(n * 100) / 100; }

function coerceDate(d: Date | string): Date {
  if (d instanceof Date) return d;
  const parsed = new Date(d);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date value: ${d}`);
  }
  return parsed;
}

function validateProposal(input: WininProposalInput): void {
  if (!input.emailId)     throw new Error('emailId is required');
  if (!input.emailFrom)   throw new Error('emailFrom is required');
  if (!input.receivedAt)  throw new Error('receivedAt is required');
  if (!input.extracted)   throw new Error('extracted is required');
  if (!input.extracted.customerName)       throw new Error('extracted.customerName is required');
  if (!input.extracted.phone)              throw new Error('extracted.phone is required');
  if (!/^\d{7,15}$/.test(input.extracted.phone)) {
    throw new Error(`extracted.phone must be 7-15 digits, got: ${input.extracted.phone}`);
  }
  if (typeof input.extracted.amount !== 'number' || !isFinite(input.extracted.amount)) {
    throw new Error('extracted.amount must be a finite number');
  }
  if (input.extracted.amount <= 0) {
    throw new Error(`extracted.amount must be positive, got: ${input.extracted.amount}`);
  }
  if (!input.wallet) throw new Error('wallet is required');
  if (!input.wallet.phone) throw new Error('wallet.phone is required');
  if (input.wallet.phone !== input.extracted.phone) {
    throw new Error('wallet.phone must match extracted.phone (digits only, same number)');
  }
}

/**
 * Submit a new proposal or update an existing one (idempotent on emailId).
 * Returns the full stored document.
 *
 * Re-submitting a proposal for the same emailId while it is already approved/executed/rejected
 * is rejected to prevent accidental re-work. The worker must explicitly reset status first
 * (not supported in API — manual DB op). pending rows can be safely updated.
 */
export async function submitProposal(input: WininProposalInput): Promise<WininDepositDoc> {
  validateProposal(input);

  const col = await wininDepositsCol();
  const _id = `winin-${input.emailId}`;
  const now = new Date();

  const existing = await col.findOne({ _id });
  // In autonomous mode, a fresh ingest can land on an existing 'approved'
  // row that hasn't been executed yet (the same email re-fetched before
  // the worker drained the execute queue). Update in place. Terminal
  // states (executed / failed / rejected) still refuse re-submit so the
  // audit trail of completed actions is immutable.
  const RESUBMITTABLE: WininDepositStatus[] = ['pending', 'approved'];
  if (existing && !RESUBMITTABLE.includes(existing.status)) {
    throw new Error(
      `Cannot re-submit proposal ${_id}: it is already in status "${existing.status}". ` +
      `Delete the record manually if a genuine re-do is intended.`,
    );
  }

  const extracted: WininExtractedFields = {
    customerName:    input.extracted.customerName.trim(),
    phone:           input.extracted.phone,
    amount:          round2(input.extracted.amount),
    promoCode:       input.extracted.promoCode ? input.extracted.promoCode.toUpperCase() : null,
    isFirstDeposit:  Boolean(input.extracted.isFirstDeposit),
    rawMessage:      input.extracted.rawMessage ?? '',
    // D-005: forward the worker's source label and pre-rendered canonical
    // Reason verbatim. The UI prefills the editable Note input from
    // defaultReason; the bot ultimately types whatever ends up in
    // approvedNote (D3 human-in-the-loop).
    ...(input.extracted.source        ? { source:        input.extracted.source        } : {}),
    ...(input.extracted.defaultReason ? { defaultReason: input.extracted.defaultReason } : {}),
  };

  const wallet: WininWalletLookup = {
    phone:       input.wallet.phone,
    customer:    input.wallet.customer ?? null,
    balance:     input.wallet.balance === null || input.wallet.balance === undefined ? null : round2(input.wallet.balance),
    lookedUpAt:  input.wallet.lookedUpAt ? coerceDate(input.wallet.lookedUpAt) : now,
  };

  const match = computeMatch(extracted, wallet);

  // Autonomous-mode disposition (per 2026-05-09 architectural directive).
  // The bot's job is mechanical: copy email amount → paste into IWCS. No
  // human-in-the-loop on the deposit path; Carlos's surface for the
  // system is the chat agent. Match → auto-approve; mismatch → auto-
  // reject. The strict-zero coherence gate (post-deposit, in the worker)
  // catches any divergence between email_amount and the actual IWCS
  // balance change, flipping the row to 'failed' if books don't close.
  let status:           WininDepositStatus;
  let approvedAt:       Date | null = null;
  let approvedBy:       string | null = null;
  let approvedAmount:   number | null = null;
  let approvedNote:     string | null = null;
  let rejectedAt:       Date | null = null;
  let rejectedBy:       string | null = null;
  let rejectionReason:  string | null = null;

  if (match.overall === 'match') {
    status         = 'approved';
    approvedAt     = now;
    approvedBy     = 'auto';
    approvedAmount = extracted.amount;
    // Worker pre-renders the canonical Reason in extracted.defaultReason
    // (D-005). Use it verbatim when present; null otherwise so the
    // executor falls through to the agent's note-empty branch (which
    // skips the Reason step rather than typing the wrong string).
    approvedNote   = extracted.defaultReason ?? null;
  } else if (match.overall === 'mismatch') {
    status          = 'rejected';
    rejectedAt      = now;
    rejectedBy      = 'auto';
    rejectionReason = match.notes ?? 'auto: name/phone mismatch';
  } else {
    // 'unverified' — defensive branch; computeMatch does not currently
    // produce this, but the type allows it. Treat as pending: leave the
    // row visible for chat-agent inspection rather than auto-rejecting.
    status = 'pending';
  }

  const doc: WininDepositDoc = existing
    ? {
        ...existing,
        extracted,
        wallet,
        match,
        // A re-submit may flip a previously-pending row to approved or
        // rejected (e.g. the first ingest landed before IWCS had the
        // customer; the re-ingest finds them). Update lifecycle fields
        // so the new disposition takes effect.
        status,
        approvedAt, approvedBy, approvedAmount, approvedNote,
        rejectedAt, rejectedBy, rejectionReason,
        evidenceScreenshots: input.evidenceScreenshots ?? existing.evidenceScreenshots,
        updatedAt: now,
      }
    : {
        _id,
        emailId:              input.emailId,
        emailFrom:            input.emailFrom,
        emailSubject:         input.emailSubject ?? '',
        receivedAt:           coerceDate(input.receivedAt),
        extracted,
        wallet,
        match,
        status,
        createdAt:            now,
        updatedAt:            now,
        approvedAt,
        approvedBy,
        approvedAmount,
        approvedNote,
        rejectedAt,
        rejectedBy,
        rejectionReason,
        execution:            null,
        evidenceScreenshots:  input.evidenceScreenshots ?? [],
      };

  await col.replaceOne({ _id }, doc, { upsert: true });
  return doc;
}

export async function approveProposal(
  id: string,
  approvedBy: string,
  approvedAmount: number | null = null,
  approvedNote:   string | null = null,
): Promise<WininDepositDoc> {
  // approvedAmount === null means "use extracted.amount as-is" (the happy path).
  // A non-null value means Carlos overrode the deposit amount in the ledger UI
  // before clicking Approve — the worker must use this on execute.
  if (approvedAmount !== null) {
    if (!isFinite(approvedAmount) || approvedAmount <= 0) {
      throw new Error(`approvedAmount must be a positive finite number, got ${approvedAmount}`);
    }
    approvedAmount = round2(approvedAmount);
  }
  // approvedNote is the text Carlos will have pasted into IWCS's deposit-note
  // field. Free text; trim whitespace. Empty string → treat as null.
  if (approvedNote !== null) {
    approvedNote = approvedNote.trim();
    if (approvedNote.length === 0) approvedNote = null;
    else if (approvedNote.length > 500) {
      throw new Error(`approvedNote exceeds 500 char limit (got ${approvedNote.length})`);
    }
  }
  const col = await wininDepositsCol();
  const now = new Date();
  const result = await col.findOneAndUpdate(
    { _id: id, status: 'pending' },
    { $set: {
        status:         'approved',
        approvedAt:     now,
        approvedBy,
        approvedAmount,
        approvedNote,
        updatedAt:      now,
      } },
    { returnDocument: 'after' },
  );
  if (!result) {
    const existing = await col.findOne({ _id: id });
    if (!existing) throw new Error(`Deposit ${id} not found`);
    throw new Error(`Deposit ${id} cannot be approved — status is "${existing.status}"`);
  }
  return result;
}

export async function rejectProposal(
  id: string,
  rejectedBy: string,
  reason: string | null = null,
): Promise<WininDepositDoc> {
  const col = await wininDepositsCol();
  const now = new Date();
  const result = await col.findOneAndUpdate(
    { _id: id, status: { $in: ['pending', 'approved'] } },   // allow rejecting a mistakenly-approved row before execution
    { $set: { status: 'rejected', rejectedAt: now, rejectedBy, rejectionReason: reason, updatedAt: now } },
    { returnDocument: 'after' },
  );
  if (!result) {
    const existing = await col.findOne({ _id: id });
    if (!existing) throw new Error(`Deposit ${id} not found`);
    throw new Error(`Deposit ${id} cannot be rejected — status is "${existing.status}"`);
  }
  return result;
}

/** Record the worker's execution result. Transitions approved → executed (or failed). */
export async function recordExecution(
  id: string,
  result: Omit<WininExecutionResult, 'executedAt'> & { executedAt?: Date | string },
): Promise<WininDepositDoc> {
  if (!result.txId) throw new Error('execution.txId is required');

  const col = await wininDepositsCol();
  const now = new Date();
  const execution: WininExecutionResult = {
    txId:                result.txId,
    balanceBefore:       result.balanceBefore === null || result.balanceBefore === undefined ? null : round2(result.balanceBefore),
    balanceAfter:        result.balanceAfter  === null || result.balanceAfter  === undefined ? null : round2(result.balanceAfter),
    voucherApplied:      result.voucherApplied ?? null,
    executedAt:          result.executedAt ? coerceDate(result.executedAt) : now,
    evidenceScreenshot:  result.evidenceScreenshot ?? null,
    error:               result.error ?? null,
  };
  // A deposit that POSTED but had its voucher fail is NOT a failed
  // deposit — the customer's cash landed in their wallet; only the
  // FTDM voucher needs manual issuance. The orchestrator surfaces
  // this case by prefixing the error with "[voucher]". Treat such
  // rows as 'executed' so the operator's source-of-truth matches
  // the financial reality (customer was funded). Anything else with
  // a non-empty error is a real deposit failure.
  const isVoucherOnlyError =
    typeof execution.error === 'string' && execution.error.startsWith('[voucher]');
  const finalStatus: WininDepositStatus =
    execution.error && !isVoucherOnlyError ? 'failed' : 'executed';

  const updated = await col.findOneAndUpdate(
    { _id: id, status: 'approved' },
    { $set: { status: finalStatus, execution, updatedAt: now } },
    { returnDocument: 'after' },
  );
  if (!updated) {
    const existing = await col.findOne({ _id: id });
    if (!existing) throw new Error(`Deposit ${id} not found`);
    throw new Error(`Deposit ${id} cannot record execution — status is "${existing.status}", must be "approved"`);
  }
  return updated;
}

// ─── Read operations ─────────────────────────────────────────────────────────

export interface ListProposalsOpts {
  status?:     WininDepositStatus | WininDepositStatus[];
  limit?:      number;
  sinceDate?:  Date;       // filter by createdAt >= sinceDate
  untilDate?:  Date;       // filter by createdAt < untilDate
  minAmount?:  number;
  phone?:      string;     // exact digits match
}

export async function listProposals(opts: ListProposalsOpts = {}): Promise<WininDepositDoc[]> {
  const col = await wininDepositsCol();
  const filter: Filter<WininDepositDoc> = {};
  if (opts.status) {
    filter.status = Array.isArray(opts.status) ? { $in: opts.status } : opts.status;
  }
  if (opts.sinceDate || opts.untilDate) {
    filter.createdAt = {};
    if (opts.sinceDate) (filter.createdAt as any).$gte = opts.sinceDate;
    if (opts.untilDate) (filter.createdAt as any).$lt = opts.untilDate;
  }
  if (opts.minAmount !== undefined) {
    filter['extracted.amount'] = { $gte: opts.minAmount } as any;
  }
  if (opts.phone) {
    filter['extracted.phone'] = opts.phone as any;
  }
  return col.find(filter).sort({ createdAt: -1 }).limit(opts.limit ?? 200).toArray();
}

export async function getProposal(id: string): Promise<WininDepositDoc | null> {
  const col = await wininDepositsCol();
  return col.findOne({ _id: id });
}

/**
 * Daily summary scoped to calendar day in the server's timezone.
 * Used by the Finance agent's orient context so the first message lands with
 * a populated ledger snapshot instead of requiring a tool call round-trip.
 */
export async function summarizeDay(day: Date = new Date()): Promise<WininDailySummary> {
  const startOfDay = new Date(day);
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(startOfDay);
  endOfDay.setDate(endOfDay.getDate() + 1);

  const rows = await listProposals({ sinceDate: startOfDay, untilDate: endOfDay, limit: 10_000 });

  const byStatus: Record<WininDepositStatus, number> = {
    pending: 0, approved: 0, rejected: 0, executed: 0, failed: 0,
  };
  let totalAmount = 0;
  let matchCount = 0;
  let mismatchCount = 0;
  let phoneNotFound = 0;
  let largestPending: number | null = null;
  const highValuePending: WininDepositDoc[] = [];
  const recentMismatches: WininDepositDoc[] = [];

  for (const r of rows) {
    byStatus[r.status]++;
    if (r.status !== 'rejected' && r.status !== 'failed') {
      totalAmount += r.extracted.amount;
    }
    if (r.match.overall === 'match')      matchCount++;
    if (r.match.overall === 'mismatch')   mismatchCount++;
    if (!r.match.phoneFound)              phoneNotFound++;
    if (r.status === 'pending') {
      if (largestPending === null || r.extracted.amount > largestPending) {
        largestPending = r.extracted.amount;
      }
      if (r.extracted.amount > 500) highValuePending.push(r);
    }
    if (r.match.overall === 'mismatch' && recentMismatches.length < 5) {
      recentMismatches.push(r);
    }
  }

  const total = rows.length;
  const pct = (n: number): number => total === 0 ? 0 : Math.round((n / total) * 1000) / 10;

  return {
    date:               startOfDay.toISOString().slice(0, 10),
    total,
    totalAmount:        round2(totalAmount),
    byStatus,
    matchRate:          pct(matchCount),
    mismatchRate:       pct(mismatchCount),
    phoneNotFoundRate:  pct(phoneNotFound),
    largestPending,
    highValuePending,
    recentMismatches,
  };
}
