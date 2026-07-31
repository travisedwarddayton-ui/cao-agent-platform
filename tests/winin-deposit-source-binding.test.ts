// Tests for the login → deposit-source binding decision
// (src/winin/deposit_source_binding.ts).
//
// This decides which mailbox the money path reads, so it is a pure function and
// tested as one — same treatment as the source router. Every case below is
// written from the 2026-07-31 incident: a legitimate user signed in, the connect
// flow bound the money path to their personal Gmail, and the poller spent three
// days quarantining 25 of every 25 messages it fetched behind a green UI.

import { describe, it, expect } from 'vitest';
import {
  decideDepositSourceBinding,
  readDesignatedMailboxes,
  normalizeAddress,
  bindingIsCurrent,
} from '../src/winin/deposit_source_binding.js';

const DEPOSIT   = 'accounting@wininpr.com';
const PERSONAL  = 'cdevarona5@gmail.com';

describe('deposit-source binding — the designated mailbox may claim the money path', () => {
  it('binds when the designated mailbox signs in with a full-scope grant', () => {
    const d = decideDepositSourceBinding({
      loginEmail: DEPOSIT, persisted: true, currentAddress: null, designated: [DEPOSIT],
    });
    expect(d.bind).toBe(true);
    expect(d.reason).toBe('designated_mailbox');
  });

  it('binds even when the source currently points at the WRONG mailbox — that is the repair', () => {
    const d = decideDepositSourceBinding({
      loginEmail: DEPOSIT, persisted: true, currentAddress: PERSONAL, designated: [DEPOSIT],
    });
    expect(d.bind).toBe(true);
    expect(d.reason).toBe('designated_mailbox');
  });

  it('matches case-insensitively and ignores surrounding whitespace', () => {
    const d = decideDepositSourceBinding({
      loginEmail: '  Accounting@WininPR.com ', persisted: true, currentAddress: null, designated: [DEPOSIT],
    });
    expect(d.bind).toBe(true);
  });

  it('supports more than one designated mailbox', () => {
    const d = decideDepositSourceBinding({
      loginEmail: 'deposits@example.com', persisted: true, currentAddress: null,
      designated: [DEPOSIT, 'deposits@example.com'],
    });
    expect(d.bind).toBe(true);
  });
});

describe('deposit-source binding — every other path is a refusal', () => {
  it('REFUSES a non-designated address, even a fully-authorised one (the 07-31 incident)', () => {
    const d = decideDepositSourceBinding({
      loginEmail: PERSONAL, persisted: true, currentAddress: DEPOSIT, designated: [DEPOSIT],
    });
    expect(d.bind).toBe(false);
    expect(d.reason).toBe('not_designated');
  });

  it('REFUSES when the login carried no full-scope Gmail token', () => {
    // Binding to an account with nothing readable behind it is how a green UI
    // gets painted over a dead poller.
    const d = decideDepositSourceBinding({
      loginEmail: DEPOSIT, persisted: false, currentAddress: null, designated: [DEPOSIT],
    });
    expect(d.bind).toBe(false);
    expect(d.reason).toBe('no_gmail_grant');
  });

  it('REFUSES to adopt an arbitrary first login when nothing is designated', () => {
    const d = decideDepositSourceBinding({
      loginEmail: PERSONAL, persisted: true, currentAddress: null, designated: [],
    });
    expect(d.bind).toBe(false);
    expect(d.reason).toBe('no_designation');
  });

  it('REFUSES a different address when nothing is designated and a source exists', () => {
    const d = decideDepositSourceBinding({
      loginEmail: PERSONAL, persisted: true, currentAddress: DEPOSIT, designated: [],
    });
    expect(d.bind).toBe(false);
    expect(d.reason).toBe('no_designation');
  });

  it('states a reason on every refusal, so the log explains itself', () => {
    for (const input of [
      { loginEmail: DEPOSIT,  persisted: false, currentAddress: null,     designated: [DEPOSIT] },
      { loginEmail: PERSONAL, persisted: true,  currentAddress: DEPOSIT,  designated: [DEPOSIT] },
      { loginEmail: PERSONAL, persisted: true,  currentAddress: null,     designated: [] },
    ]) {
      expect(decideDepositSourceBinding(input).detail.length).toBeGreaterThan(20);
    }
  });
});

describe('deposit-source binding — self-heal without a designation', () => {
  it('re-stamps the SAME address after a re-consent (which inbox is read cannot change)', () => {
    const d = decideDepositSourceBinding({
      loginEmail: DEPOSIT, persisted: true, currentAddress: DEPOSIT, designated: [],
    });
    expect(d.bind).toBe(true);
    expect(d.reason).toBe('heal_current_mailbox');
  });

  it('does NOT self-heal into a mailbox the designation excludes', () => {
    // A designation, once present, is authoritative in both directions.
    const d = decideDepositSourceBinding({
      loginEmail: PERSONAL, persisted: true, currentAddress: PERSONAL, designated: [DEPOSIT],
    });
    expect(d.bind).toBe(false);
    expect(d.reason).toBe('not_designated');
  });
});

describe('deposit-source binding — the explicit connect flow (state=add:<user>:winin)', () => {
  it('honours an explicit connect when nothing is designated (first-time setup must work)', () => {
    const d = decideDepositSourceBinding({
      loginEmail: DEPOSIT, persisted: true, currentAddress: null, designated: [], explicitIntent: true,
    });
    expect(d.bind).toBe(true);
    expect(d.reason).toBe('operator_intent');
  });

  it('REFUSES an explicit connect that contradicts the designation (the 12:44Z mis-pick)', () => {
    // This is the flow that actually broke it: the Winin setup UI was used and
    // Google's chooser was already sitting on a personal account.
    const d = decideDepositSourceBinding({
      loginEmail: PERSONAL, persisted: true, currentAddress: DEPOSIT, designated: [DEPOSIT], explicitIntent: true,
    });
    expect(d.bind).toBe(false);
    expect(d.reason).toBe('not_designated');
  });

  it('still refuses an explicit connect with no token behind it', () => {
    const d = decideDepositSourceBinding({
      loginEmail: DEPOSIT, persisted: false, currentAddress: null, designated: [], explicitIntent: true,
    });
    expect(d.bind).toBe(false);
    expect(d.reason).toBe('no_gmail_grant');
  });

  it('a LOGIN gets no such latitude — incidental sign-in never adopts an unbound source', () => {
    const asLogin = decideDepositSourceBinding({
      loginEmail: DEPOSIT, persisted: true, currentAddress: null, designated: [],
    });
    expect(asLogin.bind).toBe(false);
    expect(asLogin.reason).toBe('no_designation');
  });
});

describe('deposit-source binding — config parsing and idempotency', () => {
  it('reads a comma-separated allowlist, normalized', () => {
    expect(readDesignatedMailboxes({ WININ_DEPOSIT_MAILBOX: ' A@x.com , B@Y.com ' } as any))
      .toEqual(['a@x.com', 'b@y.com']);
  });

  it('treats unset or empty config as "no address may claim the money path"', () => {
    expect(readDesignatedMailboxes({} as any)).toEqual([]);
    expect(readDesignatedMailboxes({ WININ_DEPOSIT_MAILBOX: '  , ,' } as any)).toEqual([]);
  });

  it('normalizeAddress survives null and undefined', () => {
    expect(normalizeAddress(null)).toBe('');
    expect(normalizeAddress(undefined)).toBe('');
  });

  it('bindingIsCurrent is true only when user, account AND address all match', () => {
    const cur = { userId: 'u1', accountId: 'a1', address: DEPOSIT };
    expect(bindingIsCurrent(cur, { userId: 'u1', accountId: 'a1', address: DEPOSIT.toUpperCase() })).toBe(true);
    expect(bindingIsCurrent(cur, { userId: 'u2', accountId: 'a1', address: DEPOSIT })).toBe(false);
    expect(bindingIsCurrent(cur, { userId: 'u1', accountId: 'a2', address: DEPOSIT })).toBe(false);
    expect(bindingIsCurrent(cur, { userId: 'u1', accountId: 'a1', address: PERSONAL })).toBe(false);
    expect(bindingIsCurrent(null, { userId: 'u1', accountId: 'a1', address: DEPOSIT })).toBe(false);
  });

  it('a changed userId for the same mailbox is NOT current — the re-consent must be written', () => {
    // Signing in AS the mailbox keys the token on that mailbox's own Google sub,
    // not the sub of whoever linked it as a secondary account. The poller reads
    // tokens by (userId, accountId), so this write is the fix, not noise.
    const linkedUnderSomeoneElse = { userId: '115099563998956967825', accountId: 'accounting-at-wininpr-com', address: DEPOSIT };
    const ownLogin               = { userId: '999000111222333444555', accountId: 'accounting-at-wininpr-com', address: DEPOSIT };
    expect(bindingIsCurrent(linkedUnderSomeoneElse, ownLogin)).toBe(false);
  });
});
