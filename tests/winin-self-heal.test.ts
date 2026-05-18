// Self-healing wrapper — verifyCustomerWithSelfHeal + isLoggedOutSignature.
//
// Travis 2026-05-14: when the sidecar's persistent Citrix session is logged
// out (Playwright timeout on the IWCS #username locator), the LangGraph
// should auto-trigger /iwcs-full-login and retry the original op ONCE.
// This file is the spec for that wrapper.
//
// Bounds:
//   • At most one relogin attempt per verify call.
//   • Other failure modes pass through unchanged (no surprise relogin
//     storms on a transient 503).
//   • A failed relogin surfaces the ORIGINAL verify error, not the
//     relogin error — the caller wants to know what their op did.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IwcsDriver, WalletReceipt, IwcsFullLoginReceipt } from '../src/winin/iwcs-driver.js';
import { verifyCustomerWithSelfHeal, isLoggedOutSignature, isAuthLatchTrippedSignature, isStorefrontAuthFailedSignature, shouldRetryIwcsCall } from '../src/winin/iwcs-driver.js';

// The wrapper accepts an injected driver (default = resolveIwcsDriver())
// so we don't need vi.mock acrobatics — just hand in a fake.
const mockDriver: Pick<IwcsDriver, 'verifyCustomer' | 'iwcsFullLogin'> = {
  verifyCustomer: vi.fn(),
  iwcsFullLogin:  vi.fn(),
};

// Convenience: ergonomic call site so test bodies don't repeat the driver arg.
const verifyHeal = (phone: string) =>
  verifyCustomerWithSelfHeal(phone, mockDriver as unknown as IwcsDriver);

// ─── Fixtures ─────────────────────────────────────────────────────────────

const goodReceipt: WalletReceipt = {
  phone:              '7875551234',
  customer:           'JOSE RODRIGUEZ',
  balance:            42.50,
  accountStatus:      'Open',
  canLogOn:           true,
  excludedAreas:      '',
  suspension:         'No',
  failedClawbacks:    'N/N',
  verificationState:  'Verified',
  language:           'es',
  complianceBlock:    null,
};

const loggedInReceipt: IwcsFullLoginReceipt = {
  storefrontLoginOk:   true,
  icaCaptured:         true,
  wficaSpawned:        true,
  iwcsLoginVisible:    true,
  iwcsLoggedIn:        true,
  iwcsError:           null,
  visionSteps:         12,
  visionInputTokens:   1500,
  visionOutputTokens:  300,
  finalScreenshot:     null,
  xvfbWindowTitles:    ['IWCS'],
  wficaStderrTail:     null,
  error:               null,
};

const loggedOutError = new Error(
  'sidecar /verify: HTTP 500 {"detail":"internal error: Page.fill: Timeout 30000ms exceeded.\\nCall log:\\n  - waiting for locator(\\"#username\\")\\n"}',
);

const genericError = new Error('ECONNREFUSED 10.128.0.2:8080');

const authLatchError = new Error(
  'sidecar /verify: HTTP 503 {"detail":"auth_failure_latch_tripped at 2026-05-14T19:18:15Z: iwcs-full-login: StoreFront phase: Error: It looks like you are using Playwright Sync API inside the asyncio loop."}',
);

// The shape we get back from /iwcs-full-login (and downstream /verify
// which depends on a warm session) when the StoreFront login form
// itself rejected the bot's submission. The sidecar dumps the page's
// innerText to its stderr-then-info-log, so the "Incorrect user name
// or password" string lands in the error message alongside the
// wait_for_selector("text=PR-ST-IWCS") timeout (the actual exception).
// Travis 2026-05-18: emerged when winin-citrix-password rotated from
// Tori.5995 to Grace.5995 server-side without our env knowing.
const storefrontAuthFailedError = new Error(
  'sidecar /iwcs-full-login: HTTP 503 {"detail":"StoreFront login failed: TimeoutError: Page.wait_for_selector: Timeout 15000ms exceeded.\\nCall log:\\n  - waiting for locator(\\"text=PR-ST-IWCS\\") to be visible\\n--- page.innerText (first 4000 chars) ---\\nUser name:\\nPassword:\\nIncorrect user name or password\\nLog On\\n"}',
);

beforeEach(() => {
  vi.mocked(mockDriver.verifyCustomer).mockReset();
  vi.mocked(mockDriver.iwcsFullLogin).mockReset();
});

// ─── isLoggedOutSignature ─────────────────────────────────────────────────

describe('isLoggedOutSignature', () => {
  it('matches the exact Playwright #username timeout signature', () => {
    expect(isLoggedOutSignature(loggedOutError)).toBe(true);
  });

  it('matches an alternate locator-style #username message', () => {
    const alt = new Error('waiting for locator("#username") to be visible — gave up');
    expect(isLoggedOutSignature(alt)).toBe(true);
  });

  it('matches the XvfbPage/VisionAgent "IWCS session not warm" signature', () => {
    // The /verify rewrite returns 503 with this detail when the Xvfb
    // session hasn't been established yet. Same recovery action (call
    // /iwcs-full-login), so we treat it as logged-out for self-heal.
    const sidecarErr = new Error(
      'sidecar /verify: HTTP 503 {"detail":"IWCS session not warm — call /iwcs-full-login first (windows=[])"}',
    );
    expect(isLoggedOutSignature(sidecarErr)).toBe(true);
  });

  it('does NOT match a generic 500 without the locator signature', () => {
    const generic500 = new Error('sidecar /verify: HTTP 500 {"detail":"internal error: division by zero"}');
    expect(isLoggedOutSignature(generic500)).toBe(false);
  });

  it('does NOT match a network error', () => {
    expect(isLoggedOutSignature(genericError)).toBe(false);
  });

  it('does NOT match undefined / null', () => {
    expect(isLoggedOutSignature(undefined)).toBe(false);
    expect(isLoggedOutSignature(null)).toBe(false);
  });
});

// ─── isAuthLatchTrippedSignature ──────────────────────────────────────────

describe('isAuthLatchTrippedSignature', () => {
  it('matches the sidecar 503 with the latch substring', () => {
    expect(isAuthLatchTrippedSignature(authLatchError)).toBe(true);
  });

  it('does NOT match the logged-out signature (different recovery action)', () => {
    expect(isAuthLatchTrippedSignature(loggedOutError)).toBe(false);
  });

  it('does NOT match a generic network error', () => {
    expect(isAuthLatchTrippedSignature(genericError)).toBe(false);
  });

  it('does NOT match undefined / null', () => {
    expect(isAuthLatchTrippedSignature(undefined)).toBe(false);
    expect(isAuthLatchTrippedSignature(null)).toBe(false);
  });
});

// ─── isStorefrontAuthFailedSignature ──────────────────────────────────────

describe('isStorefrontAuthFailedSignature', () => {
  it('matches the sidecar 503 with the StoreFront "Incorrect user name or password" page', () => {
    expect(isStorefrontAuthFailedSignature(storefrontAuthFailedError)).toBe(true);
  });

  it('does NOT match the latch signature (different recovery — restart vs rotate)', () => {
    expect(isStorefrontAuthFailedSignature(authLatchError)).toBe(false);
  });

  it('does NOT match the logged-out signature (different recovery — relogin vs rotate)', () => {
    expect(isStorefrontAuthFailedSignature(loggedOutError)).toBe(false);
  });

  it('does NOT match a "Incorrect user name or password" string without the PR-ST-IWCS tile timeout', () => {
    // Defensive — the conjunction is what proves it's the StoreFront
    // form that rejected, vs some other Citrix subsystem.
    const partial = new Error('sidecar: Incorrect user name or password');
    expect(isStorefrontAuthFailedSignature(partial)).toBe(false);
  });

  it('does NOT match undefined / null', () => {
    expect(isStorefrontAuthFailedSignature(undefined)).toBe(false);
    expect(isStorefrontAuthFailedSignature(null)).toBe(false);
  });
});

describe('shouldRetryIwcsCall', () => {
  it('returns false on the latch signature (= "do not retry, restart needed")', () => {
    expect(shouldRetryIwcsCall(authLatchError)).toBe(false);
  });

  it('returns false on the StoreFront-auth-failed signature (= "do not retry, rotate cred")', () => {
    // Critical bound — every retry adds an AD bad-password event for
    // cdevarona. 5+ retries can compound lockout. Fast-fail.
    expect(shouldRetryIwcsCall(storefrontAuthFailedError)).toBe(false);
  });

  it('returns true for retryable errors (logged-out, network, generic)', () => {
    expect(shouldRetryIwcsCall(loggedOutError)).toBe(true);
    expect(shouldRetryIwcsCall(genericError)).toBe(true);
    expect(shouldRetryIwcsCall(new Error('whatever'))).toBe(true);
  });
});

// ─── verifyCustomerWithSelfHeal ──────────────────────────────────────────

describe('verifyCustomerWithSelfHeal', () => {
  it('returns the receipt and does NOT call iwcsFullLogin when verify succeeds on the first try', async () => {
    vi.mocked(mockDriver.verifyCustomer).mockResolvedValueOnce(goodReceipt);

    const r = await verifyHeal('7875551234');

    expect(r).toEqual(goodReceipt);
    expect(mockDriver.verifyCustomer).toHaveBeenCalledTimes(1);
    expect(mockDriver.iwcsFullLogin).not.toHaveBeenCalled();
  });

  it('passes through a generic (non-logged-out) error WITHOUT triggering iwcsFullLogin', async () => {
    vi.mocked(mockDriver.verifyCustomer).mockRejectedValueOnce(genericError);

    await expect(verifyHeal('7875551234')).rejects.toThrow(genericError);

    // The whole point: don't burn a 60-120s relogin on every transient
    // network blip. iwcsFullLogin only fires on the logged-out signature.
    expect(mockDriver.iwcsFullLogin).not.toHaveBeenCalled();
  });

  it('triggers iwcsFullLogin on logged-out signature, then retries verify exactly once', async () => {
    vi.mocked(mockDriver.verifyCustomer)
      .mockRejectedValueOnce(loggedOutError)
      .mockResolvedValueOnce(goodReceipt);
    vi.mocked(mockDriver.iwcsFullLogin).mockResolvedValueOnce(loggedInReceipt);

    const r = await verifyHeal('7875551234');

    expect(r).toEqual(goodReceipt);
    expect(mockDriver.verifyCustomer).toHaveBeenCalledTimes(2);   // original + retry
    expect(mockDriver.iwcsFullLogin).toHaveBeenCalledTimes(1);
  });

  it('surfaces the ORIGINAL verify error when iwcsFullLogin reports iwcsLoggedIn=false', async () => {
    // Re-login attempted but failed (e.g. credentials wrong, Citrix down).
    // Wrapper must NOT retry verify and MUST surface the original error
    // (the caller cares about the verify outcome, not the relogin diag).
    vi.mocked(mockDriver.verifyCustomer).mockRejectedValueOnce(loggedOutError);
    vi.mocked(mockDriver.iwcsFullLogin).mockResolvedValueOnce({
      ...loggedInReceipt,
      iwcsLoggedIn: false,
      iwcsError:    'credentials invalid',
    });

    await expect(verifyHeal('7875551234')).rejects.toThrow(loggedOutError);

    expect(mockDriver.verifyCustomer).toHaveBeenCalledTimes(1);   // no retry
    expect(mockDriver.iwcsFullLogin).toHaveBeenCalledTimes(1);
  });

  it('surfaces the ORIGINAL verify error when iwcsFullLogin itself throws', async () => {
    vi.mocked(mockDriver.verifyCustomer).mockRejectedValueOnce(loggedOutError);
    vi.mocked(mockDriver.iwcsFullLogin).mockRejectedValueOnce(new Error('sidecar 503'));

    await expect(verifyHeal('7875551234')).rejects.toThrow(loggedOutError);

    expect(mockDriver.verifyCustomer).toHaveBeenCalledTimes(1);
    expect(mockDriver.iwcsFullLogin).toHaveBeenCalledTimes(1);
  });

  it('fast-fails on StoreFront-auth-failed signature WITHOUT calling iwcsFullLogin (it would hit the same stale password)', async () => {
    // Critical for not compounding AD lockout: when /verify surfaces
    // the StoreFront-auth-failed signature, every /iwcs-full-login retry
    // would submit the same stale password and add another bad-password
    // event. Surface immediately so the audit captures
    // storefront_auth_failed and ops can rotate the secret.
    vi.mocked(mockDriver.verifyCustomer).mockRejectedValueOnce(storefrontAuthFailedError);

    await expect(verifyHeal('7875551234')).rejects.toThrow(storefrontAuthFailedError);

    expect(mockDriver.verifyCustomer).toHaveBeenCalledTimes(1);
    expect(mockDriver.iwcsFullLogin).not.toHaveBeenCalled();
  });

  it('surfaces the LOGIN error when iwcsFullLogin itself trips StoreFront-auth-failed', async () => {
    // Scenario: /verify hit a logged-out signature so we tried
    // /iwcs-full-login to recover, but the relogin attempt itself
    // showed the StoreFront cred is stale. Surface the LOGIN error
    // (not the original verify logged-out) because ops needs to
    // rotate the secret, not chase the verify symptom.
    vi.mocked(mockDriver.verifyCustomer).mockRejectedValueOnce(loggedOutError);
    vi.mocked(mockDriver.iwcsFullLogin).mockRejectedValueOnce(storefrontAuthFailedError);

    await expect(verifyHeal('7875551234')).rejects.toThrow(storefrontAuthFailedError);

    expect(mockDriver.verifyCustomer).toHaveBeenCalledTimes(1);   // no retry
    expect(mockDriver.iwcsFullLogin).toHaveBeenCalledTimes(1);
  });

  it('fast-fails on AuthFailureLatch signature WITHOUT calling iwcsFullLogin (latch would refuse it anyway)', async () => {
    // Critical for not stalling the poller: when the sidecar's latch is
    // tripped, every endpoint returns 503 with that signature. Retrying
    // /iwcs-full-login is wasted (it would ALSO 503 — and was probably
    // what tripped the latch). Surface the latch error immediately so
    // the outer retry layer can fast-fail too.
    vi.mocked(mockDriver.verifyCustomer).mockRejectedValueOnce(authLatchError);

    await expect(verifyHeal('7875551234')).rejects.toThrow(authLatchError);

    expect(mockDriver.verifyCustomer).toHaveBeenCalledTimes(1);
    expect(mockDriver.iwcsFullLogin).not.toHaveBeenCalled();
  });

  it('does NOT recurse on a second logged-out failure — relogin is bounded to one attempt', async () => {
    // Even if the post-relogin verify ALSO returns the logged-out signature
    // (e.g. relogin succeeded but the next page nav lost the session again),
    // we surface the second failure rather than looping. Prevents relogin
    // storms.
    vi.mocked(mockDriver.verifyCustomer)
      .mockRejectedValueOnce(loggedOutError)
      .mockRejectedValueOnce(loggedOutError);
    vi.mocked(mockDriver.iwcsFullLogin).mockResolvedValueOnce(loggedInReceipt);

    await expect(verifyHeal('7875551234')).rejects.toThrow(loggedOutError);

    expect(mockDriver.verifyCustomer).toHaveBeenCalledTimes(2);   // bounded retry
    expect(mockDriver.iwcsFullLogin).toHaveBeenCalledTimes(1);    // single relogin
  });
});
