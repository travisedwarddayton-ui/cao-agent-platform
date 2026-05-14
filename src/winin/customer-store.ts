// Winin customer database — MongoDB-backed single source of truth.
//
// Travis 2026-05-13 directive: ONE collection (`winin_customers`), one
// document per customer (keyed by phone), with deposits embedded as a
// `transactions[]` array on the customer doc. No separate deposits
// collection.
//
// ── Architecture notes ───────────────────────────────────────────────────────
//
// • Identity, IWCS state, compliance, flags, and transactions all live on the
//   same document. No denormalization. No FK joins. No split brain.
//
// • There is no "customer status" field. Each TRANSACTION carries its own
//   status (pending/approved/rejected/executed/failed). A "customer-level
//   pause" lives on `compliance.verdict` ('block') or `flags[]`, not on the
//   customer doc as a whole.
//
// • Money: `transaction.extracted.amount` is a USD float (matching the
//   existing winin_deposits shape — Travis 2026-05-13: "don't convert, just
//   store what is there"). IWCS balances on `iwcs.*BalanceCents` are stored
//   in cents because they are NEW fields (no migration cost). The minor-units
//   rule applies to new financial fields, not to existing ones being moved.
//
// • Concurrency: low. The poller is single-flight and processes one email at
//   a time. The Citrix worker writes execution results via HTTP. Operator
//   approve/reject is human-paced. So we don't need multi-document
//   transactions or careful CAS — two-op updates (upsert-customer then
//   replace-or-push-transaction) are safe.
//
// ── History (2026-05-13) ─────────────────────────────────────────────────────
//
// We briefly planned a Phase 2 "dual-write" bridge between the legacy
// `winin_deposits` collection and this customer-centric one, with a Phase 3
// migration to drain the old collection. Then verification showed
// `winin_deposits` was empty in production (0 rows), so we collapsed to
// straight-cut single-write: every store.ts function now writes ONLY to
// this collection. The old collection is dropped.

import type { Collection, Filter } from 'mongodb';
import { getDb } from '../db/mongo.js';
import type {
  WininDepositStatus,
  WininExtractedFields,
  WininWalletLookup,
  WininMatch,
  WininExecutionResult,
  WininDepositDoc,
} from './store.js';
import type { DepositSource } from './types.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * One audit entry on a transaction. Append-only, one per state transition.
 * Travis 2026-05-14: the customer doc itself is the audit trail — operators
 * should see "approved at T1 by user, executed at T2 by graph runId=X"
 * inside the transaction without joining to winin_deposit_events.
 *
 * `fromStatus`/`toStatus` document the transition. `reasonCode` is the
 * structured code from the graph (e.g. 'saved', 'customer_audit_mismatch').
 * Optional fields are populated when relevant: ledgerRef for IWCS-side
 * transitions, screenshotUri for vision-typed actions, ledger pointers for
 * cross-system audit.
 */
export interface TransactionAudit {
  at:            Date;
  by:            string;                  // userId or 'graph:<runId>' or 'system'
  fromStatus:    WininDepositStatus | null;  // null on the initial 'pending' write
  toStatus:      WininDepositStatus;
  reasonCode:    string | null;           // from the graph; matches WininDepositReason union
  ledgerRef?:    string | null;           // IWCS ledger reference on execute/fail
  screenshotUri?: string | null;          // vision-typed evidence
  note?:         string | null;           // free-text context
}

/**
 * One deposit observation, embedded inside a customer document. Mirrors the
 * existing WininDepositDoc shape exactly so the migration is a pure
 * re-shaping (no field renames, no unit conversions).
 *
 * `_id` is the same value the standalone winin_deposits row used
 * (`winin-<emailId>`) — preserving it lets every existing reader keep working
 * during Phase 4 once we add a `findByTransactionId` helper.
 */
export interface WininTransaction {
  _id:           string;            // "winin-<emailId>"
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
  approvedBy:        string | null;
  approvedAmount:    number | null;
  approvedNote:      string | null;
  rejectedAt:        Date | null;
  rejectedBy:        string | null;
  rejectionReason:   string | null;

  execution:  WininExecutionResult | null;

  evidenceScreenshots:  string[];

  /** Cross-system idempotency key (format `WININ-yyyymmdd-<sha12>`) computed
   *  from (source, transaction_ref, amount_cents, customer_phone) and written
   *  into the IWCS deposit note. The deposit LangGraph's recoverOpenAttempts
   *  node uses this to short-circuit re-runs against the winin_deposit_events
   *  WAL. Persisted on the proposal itself so the UI can join inbox →
   *  proposal → WAL in one read. Absent on rows whose ingest predates Phase
   *  A+C; the deposit-graph backfills it on first re-touch. */
  idempotencyKey?: string | null;

  /** Append-only per-state-transition trail. Lives on the transaction itself
   *  so the customer doc is self-describing — no join to winin_deposit_events
   *  required to see the full lifecycle of one deposit. Populated by every
   *  state-mutating call (approve/reject/execute + graph nodes). */
  audit:  TransactionAudit[];

  confirmationEmail?: {
    sent:     boolean;
    sentAt:   Date;
    threadId: string | null;
    error:    string | null;
  };
}

export type ComplianceVerdict = 'ok' | 'block' | 'unknown';

export interface CustomerIdentity {
  /** Digits-only PR mobile. Primary key. */
  phone:          string;
  /** Best-known spelling. Defaults to first observed; can be edited. */
  canonicalName:  string;
  /** Every spelling seen across deposit emails (set semantics). */
  aliases:        string[];
  /** Customer email if captured from a deposit body. null until seen. */
  email:          string | null;
}

export interface CustomerIwcsState {
  iwcsCustomerId:      string | null;
  tradingBalanceCents: number | null;
  promoBalanceCents:   number | null;

  // G-6 compliance banner fields (per 2026-05-08 gap analysis).
  accountStatus:       string | null;
  canLogOn:            boolean | null;
  excludedAreas:       string | null;
  suspension:          string | null;
  failedClawbacks:     string | null;
  verificationState:   string | null;
  language:            string | null;

  lastReadAt:          Date | null;
}

export interface CustomerCompliance {
  verdict:    ComplianceVerdict;
  reasons:    string[];
  computedAt: Date;
}

export interface CustomerFlag {
  code:        'name_mismatch_recurring'
             | 'compliance_block'
             | 'suspected_duplicate'
             | 'high_value'
             | 'first_deposit'
             | 'kyc_pending';
  message:     string;
  raisedAt:    Date;
  raisedBy:    string;
  clearedAt:   Date | null;
  clearedBy:   string | null;
}

export interface WininCustomerDoc {
  _id:           string;            // "winin-cust-<phone>"
  identity:      CustomerIdentity;
  iwcs:          CustomerIwcsState;
  compliance:    CustomerCompliance;
  flags:         CustomerFlag[];
  transactions:  WininTransaction[];
  createdAt:     Date;
  updatedAt:     Date;
}

// ─── Collection accessor ─────────────────────────────────────────────────────

export const WININ_CUSTOMERS_COLLECTION = 'winin_customers';

export async function wininCustomersCol(): Promise<Collection<WininCustomerDoc>> {
  return (await getDb()).collection<WininCustomerDoc>(WININ_CUSTOMERS_COLLECTION);
}

// ─── Pure helpers ───────────────────────────────────────────────────────────

/** Stable, reversible customer _id from a phone number. */
export function customerIdFromPhone(phone: string): string {
  if (!/^\d{7,15}$/.test(phone)) {
    throw new Error(`customerIdFromPhone: phone must be 7-15 digits, got "${phone}"`);
  }
  return `winin-cust-${phone}`;
}

function normalizeName(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

/** Derive a compliance verdict from the current IWCS banner state. Pure. */
export function deriveCompliance(iwcs: CustomerIwcsState, now: Date): CustomerCompliance {
  if (iwcs.lastReadAt === null) {
    return { verdict: 'unknown', reasons: [], computedAt: now };
  }
  const reasons: string[] = [];
  if (iwcs.accountStatus && iwcs.accountStatus.toLowerCase() !== 'open') {
    reasons.push(`accountStatus="${iwcs.accountStatus}" (must be Open)`);
  }
  if (iwcs.canLogOn === false) {
    reasons.push('canLogOn=false');
  }
  if (iwcs.suspension && iwcs.suspension.toLowerCase() !== 'no' && iwcs.suspension.trim() !== '') {
    reasons.push(`suspension="${iwcs.suspension}"`);
  }
  if (iwcs.excludedAreas && iwcs.excludedAreas.trim() !== '' && iwcs.excludedAreas.toLowerCase() !== 'none') {
    reasons.push(`excludedAreas="${iwcs.excludedAreas}"`);
  }
  return reasons.length > 0
    ? { verdict: 'block', reasons, computedAt: now }
    : { verdict: 'ok',    reasons: [], computedAt: now };
}

/** Project an existing winin_deposits row into the embedded-transaction shape.
 *  Used by both the dual-write hook and the migration script — exactly one
 *  place defines how a deposit becomes a transaction. */
export function depositToTransaction(d: WininDepositDoc): WininTransaction {
  return {
    _id:                  d._id,
    emailId:              d.emailId,
    emailFrom:            d.emailFrom,
    emailSubject:         d.emailSubject,
    receivedAt:           d.receivedAt,
    extracted:            d.extracted,
    wallet:               d.wallet,
    match:                d.match,
    status:               d.status,
    createdAt:            d.createdAt,
    updatedAt:            d.updatedAt,
    approvedAt:           d.approvedAt,
    approvedBy:           d.approvedBy,
    approvedAmount:       d.approvedAmount,
    approvedNote:         d.approvedNote,
    rejectedAt:           d.rejectedAt,
    rejectedBy:           d.rejectedBy,
    rejectionReason:      d.rejectionReason,
    execution:            d.execution,
    evidenceScreenshots:  d.evidenceScreenshots ?? [],
    // Initial-write audit row. fromStatus is null because nothing existed
    // before; toStatus is whatever the autonomous-disposition path
    // (submitProposal) or deferred-lookup path (submitProposalAwaitingLookup)
    // set. by='system' since this is the auto-ingest path.
    audit: [
      {
        at:         d.createdAt,
        by:         'system',
        fromStatus: null,
        toStatus:   d.status,
        reasonCode: 'ingested',
        note:       'transaction created from deposit-ingest graph',
      },
    ],
    ...(d.confirmationEmail ? { confirmationEmail: d.confirmationEmail } : {}),
    ...(d.idempotencyKey ? { idempotencyKey: d.idempotencyKey } : {}),
  };
}

// ─── Write: customer + transaction upsert ────────────────────────────────────

export interface UpsertWithTransactionInput {
  /** Customer-identity fields, taken from the deposit observation. */
  phone:         string;
  customerName:  string;
  source:        DepositSource;
  /** The transaction to embed. If a transaction with this `_id` already
   *  exists in `transactions[]`, it is replaced; otherwise it is pushed. */
  transaction:   WininTransaction;
}

/**
 * Atomically: ensure a customer doc exists for this phone, AND ensure the
 * given transaction is present inside its `transactions[]` array (replacing
 * any existing transaction with the same `_id`).
 *
 * Implemented as two updateOne calls:
 *   1. Upsert the customer doc with `$setOnInsert` (creates an empty
 *      transactions[] if it didn't exist), `$min`/`$max`/`$addToSet` for
 *      activity-style fields like aliases / sources / firstSeenAt.
 *   2. Pull any existing transaction with the same _id, then push the new one.
 *      (Pull+push happens in two separate ops because Mongo disallows pulling
 *      and pushing the same field in one update document.)
 *
 * The two-step write is safe under our single-flight poller and human-paced
 * operator actions — there is no contention scenario where step 2 races
 * itself for the same transaction _id.
 */
export async function upsertCustomerWithTransaction(input: UpsertWithTransactionInput): Promise<WininCustomerDoc | null> {
  if (!/^\d{7,15}$/.test(input.phone)) {
    throw new Error(`upsertCustomerWithTransaction: phone must be 7-15 digits, got "${input.phone}"`);
  }
  const name = normalizeName(input.customerName);
  if (!name) {
    throw new Error('upsertCustomerWithTransaction: customerName is empty after normalization');
  }

  const col = await wininCustomersCol();
  const _id = customerIdFromPhone(input.phone);
  const now = new Date();

  // ── Step 1: upsert customer skeleton ─────────────────────────────────────
  // Each field is owned by exactly ONE update operator (Mongo rejects shared
  // paths). Sub-paths in $setOnInsert + accumulator operators on different
  // paths is the conflict-free recipe.
  await col.updateOne(
    { _id },
    {
      $setOnInsert: {
        _id,
        'identity.phone':            input.phone,
        'identity.canonicalName':    name,
        'identity.email':            null,

        'iwcs.iwcsCustomerId':       null,
        'iwcs.tradingBalanceCents':  null,
        'iwcs.promoBalanceCents':    null,
        'iwcs.accountStatus':        null,
        'iwcs.canLogOn':             null,
        'iwcs.excludedAreas':        null,
        'iwcs.suspension':           null,
        'iwcs.failedClawbacks':      null,
        'iwcs.verificationState':    null,
        'iwcs.language':             null,
        'iwcs.lastReadAt':           null,

        compliance:    { verdict: 'unknown', reasons: [], computedAt: now } as CustomerCompliance,
        flags:         [] as CustomerFlag[],
        transactions:  [] as WininTransaction[],
        createdAt:     now,
      } as any,
      $set: { updatedAt: now },
      $addToSet: { 'identity.aliases': name },
    },
    { upsert: true },
  );

  // ── Step 2: replace-or-push the transaction ──────────────────────────────
  // Pull any existing transaction with this _id (no-op if absent) then push
  // the new one. Idempotent across re-runs.
  await col.updateOne(
    { _id },
    { $pull: { transactions: { _id: input.transaction._id } as any } },
  );
  await col.updateOne(
    { _id },
    {
      $push: { transactions: input.transaction },
      $set:  { updatedAt: now },
    },
  );

  return col.findOne({ _id });
}

// ─── Write: targeted transaction-field updates ───────────────────────────────

/**
 * Update specific fields on a single transaction (matched by transaction `_id`)
 * inside whichever customer doc owns it.
 *
 * Patch keys are field names on `WininTransaction`; this function prefixes
 * them with the positional `transactions.$.` operator for the update.
 *
 * `requireStatus` adds an atomic precondition: the update only fires if the
 * matched transaction is in one of the listed statuses. Used by
 * `approveProposal` ("only approve if status was pending"), `rejectProposal`,
 * and `recordExecution` to preserve the lifecycle invariants without a
 * race-prone read-then-write.
 *
 * Returns the updated customer doc, or null if no transaction with that id
 * was found OR (when requireStatus is set) the transaction's current status
 * doesn't match. Callers should disambiguate "not found" vs "wrong status"
 * with a follow-up read if the difference matters.
 */
export async function updateTransactionFields(
  transactionId: string,
  patch: Partial<Pick<WininTransaction,
    | 'status' | 'approvedAt' | 'approvedBy' | 'approvedAmount' | 'approvedNote'
    | 'rejectedAt' | 'rejectedBy' | 'rejectionReason'
    | 'execution' | 'updatedAt' | 'confirmationEmail' | 'evidenceScreenshots'
    | 'wallet' | 'match' | 'extracted' | 'idempotencyKey'>>,
  opts?: {
    requireStatus?: WininDepositStatus | WininDepositStatus[];
    /** Append an audit entry in the SAME atomic update. Use this whenever the
     *  patch changes status — keeps the audit trail consistent with the state
     *  transition (no observer can see status=X without the matching audit row). */
    audit?: TransactionAudit;
  },
): Promise<WininCustomerDoc | null> {
  const col = await wininCustomersCol();
  const $set: Record<string, any> = {};
  for (const [k, v] of Object.entries(patch)) {
    $set[`transactions.$.${k}`] = v;
  }
  if (!('transactions.$.updatedAt' in $set)) {
    $set['transactions.$.updatedAt'] = new Date();
  }
  $set['updatedAt'] = new Date();

  // Filter: with status guard we use $elemMatch so both conditions must be
  // true on the SAME array element (otherwise Mongo would match a doc whose
  // tx[A] has the right id and tx[B] has the right status, then position-$
  // operates on tx[A]). Without guard, plain `transactions._id` is fine.
  const filter: any = opts?.requireStatus !== undefined
    ? {
        transactions: {
          $elemMatch: {
            _id: transactionId,
            status: Array.isArray(opts.requireStatus)
              ? { $in: opts.requireStatus }
              : opts.requireStatus,
          },
        },
      }
    : { 'transactions._id': transactionId };

  const update: any = { $set };
  if (opts?.audit) {
    // Atomic: $set the new fields AND $push the audit row in one op. If the
    // status change persists, so does its audit row — no observer window.
    update.$push = { 'transactions.$.audit': opts.audit };
  }

  const result = await col.findOneAndUpdate(filter, update, { returnDocument: 'after' });
  return result ?? null;
}

/** Append-only audit row on a specific transaction. Used by the deposit-graph
 *  for transitions that DON'T also change status fields (e.g. recording a
 *  verify-step outcome that didn't alter state). For status-changing
 *  transitions, prefer `updateTransactionFields(..., { audit })` so the
 *  push is atomic with the status set.
 *
 *  Returns the updated customer doc, or null if no transaction matched. */
export async function appendTransactionAudit(
  transactionId: string,
  audit: TransactionAudit,
): Promise<WininCustomerDoc | null> {
  const col = await wininCustomersCol();
  const result = await col.findOneAndUpdate(
    { 'transactions._id': transactionId } as any,
    {
      $push: { 'transactions.$.audit': audit } as any,
      $set:  { 'transactions.$.updatedAt': new Date(), updatedAt: new Date() } as any,
    },
    { returnDocument: 'after' },
  );
  return result ?? null;
}

/** Pluck a transaction out of a customer doc by its `_id`. Convenience for
 *  store.ts callers that need to return a transaction-shaped doc after a
 *  customer-doc-level write. */
export function pluckTransaction(customer: WininCustomerDoc | null, transactionId: string): WininTransaction | null {
  if (!customer) return null;
  return customer.transactions.find(t => t._id === transactionId) ?? null;
}

// ─── Write: IWCS state refresh ───────────────────────────────────────────────

export interface IwcsRefreshInput {
  phone:                string;
  iwcsCustomerId:       string;
  tradingBalanceCents:  number | null;
  promoBalanceCents:    number | null;
  accountStatus:        string | null;
  canLogOn:             boolean | null;
  excludedAreas:        string | null;
  suspension:           string | null;
  failedClawbacks:      string | null;
  verificationState:    string | null;
  language:             string | null;
}

/** Write a fresh IWCS Customer Services read into the customer doc and
 *  recompute compliance verdict in the same atomic write. Returns null if
 *  the customer doc doesn't exist yet (caller should land a deposit first). */
export async function applyIwcsRead(input: IwcsRefreshInput): Promise<WininCustomerDoc | null> {
  const col = await wininCustomersCol();
  const _id = customerIdFromPhone(input.phone);
  const now = new Date();

  const newIwcs: CustomerIwcsState = {
    iwcsCustomerId:      input.iwcsCustomerId,
    tradingBalanceCents: input.tradingBalanceCents,
    promoBalanceCents:   input.promoBalanceCents,
    accountStatus:       input.accountStatus,
    canLogOn:            input.canLogOn,
    excludedAreas:       input.excludedAreas,
    suspension:          input.suspension,
    failedClawbacks:     input.failedClawbacks,
    verificationState:   input.verificationState,
    language:            input.language,
    lastReadAt:          now,
  };
  const newCompliance = deriveCompliance(newIwcs, now);

  const result = await col.findOneAndUpdate(
    { _id },
    { $set: { iwcs: newIwcs, compliance: newCompliance, updatedAt: now } },
    { returnDocument: 'after' },
  );
  return result ?? null;
}

// ─── Flag management ─────────────────────────────────────────────────────────

export async function raiseFlag(
  customerId: string,
  flag: Omit<CustomerFlag, 'raisedAt' | 'clearedAt' | 'clearedBy'>,
): Promise<void> {
  const col = await wininCustomersCol();
  const now = new Date();
  // Don't double-raise the same open flag.
  const existing = await col.findOne({
    _id: customerId,
    flags: { $elemMatch: { code: flag.code, clearedAt: null } },
  } as any);
  if (existing) return;
  await col.updateOne(
    { _id: customerId },
    { $push: { flags: { ...flag, raisedAt: now, clearedAt: null, clearedBy: null } }, $set: { updatedAt: now } } as any,
  );
}

export async function clearFlag(customerId: string, code: CustomerFlag['code'], clearedBy: string): Promise<void> {
  const col = await wininCustomersCol();
  const now = new Date();
  await col.updateOne(
    { _id: customerId, 'flags.code': code, 'flags.clearedAt': null } as any,
    { $set: { 'flags.$.clearedAt': now, 'flags.$.clearedBy': clearedBy, updatedAt: now } } as any,
  );
}

// ─── Read operations ─────────────────────────────────────────────────────────

export async function getCustomer(id: string): Promise<WininCustomerDoc | null> {
  const col = await wininCustomersCol();
  return col.findOne({ _id: id });
}

export async function getCustomerByPhone(phone: string): Promise<WininCustomerDoc | null> {
  return getCustomer(customerIdFromPhone(phone));
}

/** Find the customer whose transactions[] contains the given transaction id. */
export async function getCustomerByTransactionId(transactionId: string): Promise<WininCustomerDoc | null> {
  const col = await wininCustomersCol();
  return col.findOne({ 'transactions._id': transactionId } as any);
}

export interface ListCustomersOpts {
  limit?:           number;
  withOpenFlag?:    boolean;
  complianceBlock?: boolean;
}

export async function listCustomers(opts: ListCustomersOpts = {}): Promise<WininCustomerDoc[]> {
  const col = await wininCustomersCol();
  const filter: Filter<WininCustomerDoc> = {};
  if (opts.withOpenFlag)    filter.flags = { $elemMatch: { clearedAt: null } } as any;
  if (opts.complianceBlock) filter['compliance.verdict'] = 'block' as any;
  return col.find(filter).sort({ updatedAt: -1 }).limit(opts.limit ?? 200).toArray();
}
