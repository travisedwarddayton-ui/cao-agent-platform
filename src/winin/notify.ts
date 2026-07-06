// Customer confirmation reply after a successful Winin deposit (D-006).
//
// Carlos's 2026-04-22 walkthrough showed that after submitting the cash
// adjustment in IWCS, he replies to the original email confirming the
// deposit is done (transcript lines 82-86). This module performs the
// same step programmatically.
//
// Design choices:
//   - Fire-and-forget after recordExecution returns. The worker does NOT
//     wait. A failed send must NEVER roll back a posted deposit — the two
//     are physically separate actions.
//   - Idempotent at the call-site: only attempt to send when the doc
//     does not already have `confirmationEmail.sent === true`. The
//     caller (server.ts recordExecution handler) decides when to fire.
//   - Templated Spanish reply matching the inbound style (ATH Móvil
//     emails are Spanish). Includes customer name, deposit amount, and
//     — when present — the FTDM voucher amount.
//   - Pulls the Gmail account credentials from the same WininDepositSource
//     singleton the inbox poller uses, so we reply from the same address
//     that received the original.
//
// Login safety: NO new OAuth flow is triggered here. We reuse the
// already-authenticated client via getAuthenticatedClient(userId,
// accountId), which auto-refreshes via the existing token-refresh code
// path — no risk of repeated consent prompts or rate-limit storms.

import { google } from 'googleapis';
import { getAuthenticatedClient } from '../email/oauth.js';
import { sendReply } from '../email/send.js';
import { getWininDepositSource } from './user_config.js';
// Note: confirmation-outcome writes go through customer-store now (post-2026-05-13
// refactor). recordConfirmationOutcome below dynamic-imports updateTransactionFields.
import type { WininDepositDoc } from './store.js';

export interface ConfirmationOutcome {
  sent:       boolean;
  sentAt:     Date;
  threadId:   string | null;
  error:      string | null;
}

export interface SendDepositConfirmationOpts {
  /** Override the deposit address used in the reply body (testing). */
  fromOverride?: string;
}

/**
 * Send a confirmation reply for an executed Winin deposit. Resolves to
 * an outcome object — never throws. Caller persists the result on the
 * doc (`confirmationEmail` field) so the operator can see whether the
 * notification went out.
 */
export async function sendDepositConfirmation(
  doc:  WininDepositDoc,
  opts: SendDepositConfirmationOpts = {},
): Promise<ConfirmationOutcome> {
  const sentAt = new Date();

  // Guard: only send for executed rows. A defensive check — caller is
  // already supposed to gate on this, but a misuse would result in
  // sending a confirmation for a deposit that never landed.
  if (doc.status !== 'executed') {
    return { sent: false, sentAt, threadId: null, error: `doc status is ${doc.status}, not executed — confirmation suppressed` };
  }
  if (doc.execution?.error) {
    return { sent: false, sentAt, threadId: null, error: `deposit execution had error, refusing to send confirmation: ${doc.execution.error}` };
  }

  const source = await getWininDepositSource();
  if (!source) {
    return { sent: false, sentAt, threadId: null, error: 'no Winin deposit source configured (set up the inbox first)' };
  }
  if (source.provider !== 'gmail') {
    return { sent: false, sentAt, threadId: null, error: `Winin source provider is ${source.provider}; confirmation reply currently supports gmail only` };
  }

  // ── Composio-backed source ──────────────────────────────────────────────
  // Composio holds the tokens; reply via its Gmail tool, no googleapis client.
  // (Only fires post-execution, so it's exercised in the live confirmation
  // dry-run. Gmail threads on a message id: GMAIL_REPLY_TO_THREAD resolves the
  // thread from the message/thread id — passed as emailId here.)
  if (source.backend === 'composio') {
    const replyBody = buildConfirmationBody(doc, { language: (doc.wallet as any)?.language ?? null });
    try {
      const { replyToThread } = await import('../integrations/composio/gmail.js');
      const res = await replyToThread(source.userId, {
        thread_id:       (doc as any).threadId ?? doc.emailId,
        recipient_email: doc.emailFrom,
        message_body:    replyBody,
      });
      return { sent: true, sentAt, threadId: res.threadId, error: null };
    } catch (err: any) {
      return { sent: false, sentAt, threadId: null, error: `composio reply failed: ${err?.message ?? err}` };
    }
  }

  // Resolve threadId + RFC-822 Message-ID from the original email so the
  // reply threads correctly in the customer's inbox.
  let threadId: string;
  let rfcMessageId: string | undefined;
  try {
    const auth  = await getAuthenticatedClient(source.userId, source.accountId);
    const gmail = google.gmail({ version: 'v1', auth });
    const resp  = await gmail.users.messages.get({
      userId: 'me',
      id:     doc.emailId,
      format: 'metadata',
      metadataHeaders: ['Message-ID', 'From', 'Subject'],
    });
    threadId = resp.data.threadId ?? doc.emailId;
    const headers = resp.data.payload?.headers ?? [];
    const mid = headers.find(h => h.name?.toLowerCase() === 'message-id')?.value;
    rfcMessageId = mid ?? undefined;
  } catch (err: any) {
    return { sent: false, sentAt, threadId: null, error: `gmail.get failed: ${err?.message ?? err}` };
  }

  // Body content. G-7: pick template language from the customer banner's
  // Language field if the worker captured it; default to Spanish otherwise.
  const replyBody = buildConfirmationBody(doc, {
    language: (doc.wallet as any)?.language ?? null,
  });

  // Send.
  try {
    await sendReply(source.userId, source.accountId, doc.emailId, source.provider, {
      to:        doc.emailFrom,
      subject:   doc.emailSubject,
      threadId,
      messageId: rfcMessageId,
      replyBody,
      fromEmail: opts.fromOverride ?? source.address,
    });
    return { sent: true, sentAt, threadId, error: null };
  } catch (err: any) {
    return { sent: false, sentAt, threadId, error: `sendReply failed: ${err?.message ?? err}` };
  }
}

/**
 * Render the reply body. Pure function — exported separately so unit
 * tests can pin its exact phrasing without sending real email.
 *
 * Default is Spanish to match the inbound ATH-Móvil notification style.
 * G-7: when the caller passes the customer's IWCS `Language` preference
 * (read off the customer banner — see citrix_client._VERIFY_RESULT_SCHEMA),
 * an English template is used for English-preferring customers; Spanish
 * for everyone else. Unknown languages fall back to Spanish (the safer
 * default since the inbound was Spanish).
 *
 * We use the EXECUTED amount (the value actually credited to the
 * customer's wallet) rather than the email amount, so any approver-side
 * override is reflected accurately in the reply.
 */
export interface BuildConfirmationOpts {
  /** Customer language preference, e.g. "USA English", "Spanish".
   *  Case-insensitive. Unknown / unset → Spanish. */
  language?: string | null;
}

export function buildConfirmationBody(
  doc:  WininDepositDoc,
  opts: BuildConfirmationOpts = {},
): string {
  const customer = doc.extracted?.customerName?.trim() || 'cliente';
  // Prefer balance delta; fall back to approvedAmount; fall back to email amount.
  let amount: number;
  const before = doc.execution?.balanceBefore;
  const after  = doc.execution?.balanceAfter;
  if (typeof before === 'number' && typeof after === 'number') {
    amount = Math.max(0, Math.round((after - before) * 100) / 100);
  } else if (typeof doc.approvedAmount === 'number') {
    amount = doc.approvedAmount;
  } else {
    amount = Number(doc.extracted?.amount ?? 0);
  }
  const amountStr = `$${amount.toFixed(2)}`;

  const isEnglish = isEnglishLanguagePref(opts.language);
  return isEnglish
    ? buildEnglishBody(customer, amountStr, doc)
    : buildSpanishBody(customer, amountStr, doc);
}

function isEnglishLanguagePref(language: string | null | undefined): boolean {
  if (!language) return false;
  const norm = language.trim().toLowerCase();
  // Treat any "english" substring as English. "USA English", "English",
  // "British English" all qualify. Unknown / Spanish / Klingon stay Spanish.
  return norm.includes('english');
}

function buildSpanishBody(customer: string, amountStr: string, doc: WininDepositDoc): string {
  const lines: string[] = [
    `Hola ${customer},`,
    ``,
    `Tu depósito de ${amountStr} ha sido procesado exitosamente y acreditado a tu cuenta.`,
  ];
  const voucher = doc.execution?.voucherApplied;
  if (voucher && typeof voucher.amount === 'number' && voucher.amount > 0) {
    lines.push(
      ``,
      `Adicionalmente, hemos aplicado un voucher de bono por $${voucher.amount.toFixed(2)} (${voucher.code}).`,
    );
  }
  if (doc.execution?.txId) {
    lines.push(``, `Referencia de transacción: ${doc.execution.txId}`);
  }
  lines.push(
    ``,
    `Gracias por jugar con nosotros.`,
    ``,
    `Saludos,`,
    `Equipo Winin Sportsbook`,
  );
  return lines.join('\n');
}

function buildEnglishBody(customer: string, amountStr: string, doc: WininDepositDoc): string {
  const lines: string[] = [
    `Hello ${customer},`,
    ``,
    `Your deposit of ${amountStr} has been processed successfully and credited to your account.`,
  ];
  const voucher = doc.execution?.voucherApplied;
  if (voucher && typeof voucher.amount === 'number' && voucher.amount > 0) {
    lines.push(
      ``,
      `Additionally, a bonus voucher of $${voucher.amount.toFixed(2)} (${voucher.code}) has been applied to your account.`,
    );
  }
  if (doc.execution?.txId) {
    lines.push(``, `Transaction reference: ${doc.execution.txId}`);
  }
  lines.push(
    ``,
    `Thank you for playing with us.`,
    ``,
    `Regards,`,
    `Winin Sportsbook Team`,
  );
  return lines.join('\n');
}

/**
 * Persist the confirmation outcome on the doc's `confirmationEmail`
 * field. Idempotent: subsequent successful retries overwrite an
 * earlier failure. The doc's `status` is NOT changed — it remains
 * 'executed'; the email is metadata, not a state transition.
 */
export async function recordConfirmationOutcome(
  proposalId: string,
  outcome:    ConfirmationOutcome,
): Promise<void> {
  const { updateTransactionFields } = await import('./customer-store.js');
  await updateTransactionFields(proposalId, {
    confirmationEmail: {
      sent:     outcome.sent,
      sentAt:   outcome.sentAt,
      threadId: outcome.threadId,
      error:    outcome.error,
    },
    updatedAt: new Date(),
  });
}

/**
 * One-shot fire-and-forget convenience used by the recordExecution
 * server route. Sends the confirmation, persists the outcome, and
 * swallows any uncaught throwables — the caller (the server route)
 * has already responded to the worker; an exception bubbling out of a
 * detached promise would crash the Node process.
 */
export async function sendAndRecordConfirmation(doc: WininDepositDoc): Promise<void> {
  try {
    const outcome = await sendDepositConfirmation(doc);
    await recordConfirmationOutcome(doc._id, outcome);
    if (outcome.sent) {
      console.log(`[winin-notify] ${doc._id} → confirmation reply sent (thread=${outcome.threadId})`);
    } else {
      console.warn(`[winin-notify] ${doc._id} → confirmation NOT sent: ${outcome.error}`);
    }
  } catch (err: any) {
    console.error(`[winin-notify] ${doc._id} unexpected failure: ${err?.message ?? err}`);
    try {
      await recordConfirmationOutcome(doc._id, {
        sent: false, sentAt: new Date(), threadId: null,
        error: `unexpected: ${err?.message ?? err}`,
      });
    } catch { /* best-effort */ }
  }
}
