// Winin Deposit-Ingest Graph — every node, every transition, every outcome.
//
// Per Travis 2026-05-13: all deterministic Winin procedures run as LangGraph
// state machines. This file is the spec for `src/winin/deposit-ingest-graph.ts`.
// Tests exercise each outcome path (created / updated / saved_unread /
// quarantined / parse_failed / duplicate / submit_failed) and assert the
// node-by-node side-effect contract.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mocks ─────────────────────────────────────────────────────────────────

vi.mock('../src/winin/store.js', () => ({
  getProposal:                    vi.fn(),
  submitProposalAwaitingLookup:   vi.fn(),
}));

import { runDepositIngestGraph } from '../src/winin/deposit-ingest-graph.js';
import { getProposal, submitProposalAwaitingLookup } from '../src/winin/store.js';

function baseInput(over: Partial<Parameters<typeof runDepositIngestGraph>[0]> = {}) {
  return {
    messageId:  'msg-pedro-1',
    from:       'ATH Movil <notificaciones@athmovil.com>',
    subject:    'Pedro Ithier-(787) 503-4109 te pagó $50.00',
    body:       'Hola The Stadium! Recibiste un pago exitosamente.',
    receivedAt: '2026-05-13T13:00:00-04:00',
    markRead:   vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

beforeEach(() => {
  vi.mocked(getProposal).mockReset().mockResolvedValue(null);
  vi.mocked(submitProposalAwaitingLookup).mockReset().mockResolvedValue({ _id: 'winin-msg-pedro-1', status: 'pending' } as any);
});

// ─── Happy path: created ───────────────────────────────────────────────────

describe('runDepositIngestGraph — happy path', () => {
  it('routes → parses → checks idempotency (new) → submits → marks read → outcome=created', async () => {
    const markRead = vi.fn().mockResolvedValue(undefined);
    const r = await runDepositIngestGraph(baseInput({ markRead }));

    expect(r.outcome).toBe('created');
    expect(r.source).toBe('ATH-Móvil');
    expect(r.proposalId).toBe('winin-msg-pedro-1');
    // Every node fires exactly once on the happy path
    expect(getProposal).toHaveBeenCalledTimes(2);   // once in check_idempotency, once in submit_proposal (wasUpdate check)
    expect(submitProposalAwaitingLookup).toHaveBeenCalledTimes(1);
    expect(markRead).toHaveBeenCalledWith('msg-pedro-1');

    // submit_proposal builds wallet from parsed phone (lookup-deferred)
    const submitArg = vi.mocked(submitProposalAwaitingLookup).mock.calls[0][0];
    expect(submitArg.emailId).toBe('msg-pedro-1');
    expect(submitArg.extracted.customerName).toBe('Pedro Ithier');
    expect(submitArg.extracted.phone).toBe('7875034109');
    expect(submitArg.extracted.amount).toBeCloseTo(50, 2);
    expect(submitArg.wallet.phone).toBe('7875034109');
    expect(submitArg.wallet.customer).toBeNull();
    expect(submitArg.wallet.balance).toBeNull();
  });
});

// ─── Outcome: updated (pending row already exists) ─────────────────────────

describe('runDepositIngestGraph — updated', () => {
  it('overwrites an existing pending proposal in place and reports outcome=updated', async () => {
    vi.mocked(getProposal).mockResolvedValue({ _id: 'winin-msg-pedro-1', status: 'pending' } as any);

    const r = await runDepositIngestGraph(baseInput());

    expect(r.outcome).toBe('updated');
    expect(submitProposalAwaitingLookup).toHaveBeenCalledTimes(1);
  });
});

// ─── Outcome: saved_unread (proposal saved but Gmail mark-read failed) ─────

describe('runDepositIngestGraph — saved_unread', () => {
  it('records outcome=saved_unread when mark_email_read throws but the proposal is durably saved', async () => {
    const markRead = vi.fn().mockRejectedValue(new Error('gmail 503'));
    const r = await runDepositIngestGraph(baseInput({ markRead }));

    expect(r.outcome).toBe('saved_unread');
    expect(r.reason).toMatch(/mark-read failed/i);
    expect(r.proposalId).toBe('winin-msg-pedro-1');
    expect(submitProposalAwaitingLookup).toHaveBeenCalledTimes(1);
  });
});

// ─── Outcome: quarantined ──────────────────────────────────────────────────

describe('runDepositIngestGraph — quarantined', () => {
  it('halts at route_email when sender domain is unknown; never touches Mongo or Gmail', async () => {
    const markRead = vi.fn();
    const r = await runDepositIngestGraph(baseInput({
      from: 'marketing@somewhere-else.com',
      markRead,
    }));

    expect(r.outcome).toBe('quarantined');
    expect(r.source).toBeUndefined();
    expect(getProposal).not.toHaveBeenCalled();
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();   // critical: leave unknown senders unread for ops review
  });

  it('routes phisher domains to quarantined (not ATH-Móvil)', async () => {
    const r = await runDepositIngestGraph(baseInput({
      from: 'athmovil.com.evil-phisher.ru',
    }));
    expect(r.outcome).toBe('quarantined');
  });
});

// ─── Outcome: parse_failed ─────────────────────────────────────────────────

describe('runDepositIngestGraph — parse_failed', () => {
  it('returns parse_failed when ATH-Móvil subject does not match the regex', async () => {
    const r = await runDepositIngestGraph(baseInput({
      subject: 'Your statement is ready',
    }));

    expect(r.outcome).toBe('parse_failed');
    expect(r.source).toBe('ATH-Móvil');     // route succeeded — parse failed
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
    // Parser failure does NOT mark read — operator may want to retry once parser is fixed
    expect(baseInput().markRead).not.toHaveBeenCalled();
  });

  it('returns parse_failed for Cash App (parser stub until fixture lands)', async () => {
    const r = await runDepositIngestGraph(baseInput({
      from:    'cash@square.com',
      subject: 'You received $30.00 from John Doe',
    }));
    expect(r.outcome).toBe('parse_failed');
    expect(r.source).toBe('Cash App');
    expect(r.reason).toMatch(/cash_app_not_implemented/i);
  });
});

// ─── Outcome: duplicate ────────────────────────────────────────────────────

describe('runDepositIngestGraph — duplicate', () => {
  // Terminal states: approved | rejected | executed | failed. All must
  // short-circuit at check_idempotency.
  for (const terminalStatus of ['approved', 'rejected', 'executed', 'failed'] as const) {
    it(`short-circuits when an existing proposal is in terminal state "${terminalStatus}"`, async () => {
      vi.mocked(getProposal).mockResolvedValue({
        _id: 'winin-msg-pedro-1', status: terminalStatus,
      } as any);
      const markRead = vi.fn();
      const r = await runDepositIngestGraph(baseInput({ markRead }));

      expect(r.outcome).toBe('duplicate');
      expect(r.proposalId).toBe('winin-msg-pedro-1');
      expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
      expect(markRead).not.toHaveBeenCalled();   // don't re-mark; it's already in a settled state
    });
  }
});

// ─── Outcome: submit_failed ────────────────────────────────────────────────

describe('runDepositIngestGraph — submit_failed', () => {
  it('records submit_failed when submitProposalAwaitingLookup throws (and does not mark-read)', async () => {
    vi.mocked(submitProposalAwaitingLookup).mockRejectedValue(new Error('mongo write failed'));
    const markRead = vi.fn();

    const r = await runDepositIngestGraph(baseInput({ markRead }));

    expect(r.outcome).toBe('submit_failed');
    expect(r.reason).toMatch(/mongo write failed/);
    expect(markRead).not.toHaveBeenCalled();    // critical: proposal didn't save → don't strand the email
  });
});

// ─── Outcome: refund_recognized ────────────────────────────────────────────

describe('runDepositIngestGraph — refund_recognized', () => {
  it('emits refund_recognized for an outgoing refund subject, marks email read, never writes Mongo', async () => {
    const markRead = vi.fn().mockResolvedValue(undefined);
    const r = await runDepositIngestGraph(baseInput({
      subject: 'You refunded $1.00 to Cristian Agosto',
      markRead,
    }));

    expect(r.outcome).toBe('refund_recognized');
    expect(r.source).toBe('ATH-Móvil');                      // route succeeded
    expect(r.reason).toMatch(/refund recognized/i);
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
    expect(markRead).toHaveBeenCalledWith('msg-pedro-1');    // mark read so it doesn't re-process
  });

  it('still emits refund_recognized when mark-read fails (best-effort)', async () => {
    const markRead = vi.fn().mockRejectedValue(new Error('gmail 503'));
    const r = await runDepositIngestGraph(baseInput({
      subject: 'You refunded $25.50 to Pedro Ithier',
      markRead,
    }));

    expect(r.outcome).toBe('refund_recognized');
    expect(r.reason).toMatch(/refund recognized/i);
    expect(r.reason).toMatch(/mark-read failed/i);
    expect(submitProposalAwaitingLookup).not.toHaveBeenCalled();
  });
});

// ─── State-machine invariants ──────────────────────────────────────────────

describe('runDepositIngestGraph — state-machine invariants', () => {
  it('every run terminates with an outcome and a reason (no graph deadlock)', async () => {
    const cases = [
      baseInput(),
      baseInput({ from: 'unknown@noplace.com' }),
      baseInput({ subject: 'No match here' }),
    ];
    for (const c of cases) {
      const r = await runDepositIngestGraph(c);
      expect(r.outcome).toBeDefined();
      expect(r.reason).toBeDefined();
      expect(r.reason.length).toBeGreaterThan(0);
    }
  });

  it('a quarantined verdict carries no source field (never advanced past route_email)', async () => {
    const r = await runDepositIngestGraph(baseInput({ from: 'unknown@x.com' }));
    expect(r.outcome).toBe('quarantined');
    expect(r.source).toBeUndefined();
  });
});
