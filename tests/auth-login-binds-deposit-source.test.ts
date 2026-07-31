// Wiring test for the login graph's maybe_bind_deposit_source node
// (src/auth/login-graph.ts + src/winin/deposit_source_binding.ts).
//
// The pure decision is covered in winin-deposit-source-binding.test.ts. This
// file proves the node is actually ON the graph, runs after the token branch,
// and writes what the poller needs: the poller resolves tokens by
// (userId, accountId), so a binding that names the wrong pair reads nothing.
//
// The real @langchain/langgraph runs here — only leaf dependencies are mocked.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const saveTokenSpy          = vi.fn(async () => {});
const markHealthySpy        = vi.fn(async () => {});
const upsertUserSpy         = vi.fn(async () => {});
const upsertEmailAccountSpy = vi.fn(async () => {});
const getDepositSourceSpy   = vi.fn(async () => null as any);
const setDepositSourceSpy   = vi.fn(async () => ({}) as any);
const getTokenMock          = vi.fn();

const DEPOSIT_EMAIL = 'accounting@wininpr.com';
const DEPOSIT_SUB   = '999000111222333444555';   // the mailbox's OWN Google sub
const CARLOS_SUB    = '115099563998956967825';   // the sub it was linked under

// Mutable so each test can choose who signs in.
let identity = { email: DEPOSIT_EMAIL, id: DEPOSIT_SUB, name: 'accounting', picture: '' };

const GMAIL_SCOPE_STR   = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email';
const IDENTITY_ONLY_STR = 'https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile';

vi.mock('googleapis', () => {
  class OAuth2 {
    generateAuthUrl() { return 'https://accounts.google.com/o/oauth2/v2/auth?mock'; }
    getToken(code: string) { return getTokenMock(code); }
    setCredentials() { /* no-op */ }
  }
  return {
    google: {
      auth: { OAuth2 },
      oauth2: () => ({ userinfo: { get: async () => ({ data: identity }) } }),
    },
  };
});

vi.mock('../src/email/oauth.js', () => ({
  saveToken: saveTokenSpy,
  GMAIL_SCOPES: [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
}));
vi.mock('../src/db/mongo.js', () => ({
  upsertUser: upsertUserSpy,
  upsertEmailAccount: upsertEmailAccountSpy,
  markAccountHealthy: markHealthySpy,
}));
vi.mock('../src/graph/driver.js', () => ({ write: vi.fn(async () => {}) }));
vi.mock('../src/graph/schemas/email.js', () => ({ EMAIL_QUERIES: { registerUser: 'RU', registerEmailAccount: 'REA' } }));
vi.mock('../src/winin/user_config.js', () => ({
  getWininDepositSource: getDepositSourceSpy,
  setWininDepositSource: setDepositSourceSpy,
}));

const fullScopeGrant = () => getTokenMock.mockResolvedValue({
  tokens: { access_token: 'at', refresh_token: 'rt', expiry_date: 111, token_type: 'Bearer', scope: GMAIL_SCOPE_STR },
});

describe('login graph — signing in AS the deposit mailbox connects it', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.GOOGLE_CLIENT_ID = 'test-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
    process.env.GOOGLE_LOGIN_REDIRECT_URI = 'https://cao.realtimedata.ai/auth/login/callback';
    process.env.WININ_DEPOSIT_MAILBOX = DEPOSIT_EMAIL;
    identity = { email: DEPOSIT_EMAIL, id: DEPOSIT_SUB, name: 'accounting', picture: '' };
    getDepositSourceSpy.mockResolvedValue(null as any);
  });

  it('binds the deposit source to the sub/account that actually holds the token', async () => {
    fullScopeGrant();
    const { handleLoginCallback } = await import('../src/auth.js');
    await handleLoginCallback('code');

    expect(setDepositSourceSpy).toHaveBeenCalledTimes(1);
    expect(setDepositSourceSpy.mock.calls[0][0]).toMatchObject({
      userId:    DEPOSIT_SUB,
      accountId: 'accounting-at-wininpr-com',
      address:   DEPOSIT_EMAIL,
      provider:  'gmail',
      backend:   'oauth',
    });
  });

  it('takes the money path back from a wrongly-bound personal inbox', async () => {
    // The 2026-07-31 state, repaired by a single correct sign-in.
    getDepositSourceSpy.mockResolvedValue({
      _id: 'source', userId: CARLOS_SUB, accountId: 'cdevarona5-at-gmail-com',
      address: 'cdevarona5@gmail.com', provider: 'gmail',
    } as any);
    fullScopeGrant();
    const { handleLoginCallback } = await import('../src/auth.js');
    await handleLoginCallback('code');

    expect(setDepositSourceSpy).toHaveBeenCalledTimes(1);
    expect(setDepositSourceSpy.mock.calls[0][0]).toMatchObject({ address: DEPOSIT_EMAIL, userId: DEPOSIT_SUB });
  });

  it('rewrites the binding when the SAME mailbox re-consents under its own sub', async () => {
    // Previously linked as a secondary mailbox under another user, so the stored
    // pair points at a userId whose token is not the one login just wrote.
    getDepositSourceSpy.mockResolvedValue({
      _id: 'source', userId: CARLOS_SUB, accountId: 'accounting-at-wininpr-com',
      address: DEPOSIT_EMAIL, provider: 'gmail',
    } as any);
    fullScopeGrant();
    const { handleLoginCallback } = await import('../src/auth.js');
    await handleLoginCallback('code');

    expect(setDepositSourceSpy).toHaveBeenCalledTimes(1);
    expect(setDepositSourceSpy.mock.calls[0][0]).toMatchObject({ userId: DEPOSIT_SUB });
  });

  it('is idempotent — an unchanged binding is not rewritten', async () => {
    getDepositSourceSpy.mockResolvedValue({
      _id: 'source', userId: DEPOSIT_SUB, accountId: 'accounting-at-wininpr-com',
      address: DEPOSIT_EMAIL, provider: 'gmail',
    } as any);
    fullScopeGrant();
    const { handleLoginCallback } = await import('../src/auth.js');
    await handleLoginCallback('code');

    expect(setDepositSourceSpy).not.toHaveBeenCalled();
  });

  it('does not bind on an identity-only grant, even from the designated mailbox', async () => {
    getTokenMock.mockResolvedValue({ tokens: { access_token: 'at', refresh_token: 'rt', expiry_date: 0, token_type: 'Bearer', scope: IDENTITY_ONLY_STR } });
    const { handleLoginCallback } = await import('../src/auth.js');
    await handleLoginCallback('code');

    expect(saveTokenSpy).not.toHaveBeenCalled();
    expect(setDepositSourceSpy).not.toHaveBeenCalled();
  });

  it('never fails the login when the binding store is down, and leaves the old binding alone', async () => {
    getDepositSourceSpy.mockRejectedValue(new Error('mongo unreachable'));
    fullScopeGrant();
    const { handleLoginCallback } = await import('../src/auth.js');
    const user = await handleLoginCallback('code');

    expect(user.email).toBe(DEPOSIT_EMAIL);      // the person still gets in
    expect(setDepositSourceSpy).not.toHaveBeenCalled();
  });

  it('with WININ_DEPOSIT_MAILBOX unset, refuses to adopt the mailbox automatically', async () => {
    delete process.env.WININ_DEPOSIT_MAILBOX;
    fullScopeGrant();
    const { handleLoginCallback } = await import('../src/auth.js');
    await handleLoginCallback('code');

    expect(saveTokenSpy).toHaveBeenCalledTimes(1);   // the token still lands
    expect(setDepositSourceSpy).not.toHaveBeenCalled();
  });
});
