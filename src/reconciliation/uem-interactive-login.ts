// Server-side interactive UEM login.
//
// UEM has no OAuth surface. The "right" answer would be a hosted OAuth flow
// like Sportsbook's Gmail integration; the actual one is to drive UEM's
// username/password form server-side with Playwright and pass 2FA / CAPTCHA
// challenges through to the operator's UI.
//
// State machine:
//
//   awaiting_credentials  ── /login-start ──▶  driving Playwright
//                                              ├─▶ awaiting_2fa
//                                              ├─▶ awaiting_captcha
//                                              ├─▶ awaiting_choose_2fa_method
//                                              ├─▶ invalid_credentials
//                                              └─▶ success
//
//   awaiting_*            ── /login-continue ──▶  same set of next states
//
//   success               (storage state captured + persisted; session torn down)
//   failed                (terminal; reason populated)
//
// In-memory Map of in-flight sessions. Each session holds a Playwright
// browser + context + page so subsequent /login-continue calls can drive
// the same page. Sessions auto-expire after `SESSION_TTL_MS`; a sweeper
// runs on every /login-start so an abandoned 2FA prompt doesn't leak.
//
// Cloud Run requirement: this file is stateful, so the service must run with
// min=max=1 instances OR session-affinity enabled (gcloud run deploy
// --session-affinity). Without that, /login-continue may hit a different
// pod from /login-start and the sessionId won't resolve. See uber-routes.ts
// for the deploy-time note.

import type { Browser, BrowserContext, Page } from 'playwright';
import { chromium } from 'playwright';
import { randomUUID } from 'crypto';

import { saveUemStorageState } from './uber-uem-state-store.js';

const SESSION_TTL_MS = 5 * 60 * 1000;          // 5-minute timeout per attempt
const POLL_INTERVAL_MS = 250;                  // how fast we re-check selectors
const STATE_CHECK_TIMEOUT_MS = 60_000;         // max wait between user inputs

export type UemLoginStatus =
  | 'awaiting_2fa'                // operator must enter a 2FA code
  | 'awaiting_captcha'            // operator must solve a CAPTCHA we screenshot
  | 'awaiting_choose_2fa_method'  // operator picks SMS vs auth-app
  | 'invalid_credentials'         // email/password rejected; terminal failure
  | 'blocked_by_bot_detection'    // UEM showed a hard block; terminal failure
  | 'success'                     // dashboard reached; storage state captured
  | 'failed';                     // any other failure mode; terminal

export interface UemLoginSnapshot {
  sessionId:   string;
  status:      UemLoginStatus;
  /** Human-readable description for the UI. Always populated. */
  message:     string;
  /** Base64 PNG of the CAPTCHA frame, only when status='awaiting_captcha'. */
  captchaImage: string | null;
  /** Choice list for status='awaiting_choose_2fa_method'. */
  twoFactorMethods: Array<{ id: string; label: string }> | null;
  /** Final structured failure reason for status='failed' / 'invalid_credentials'
   *  / 'blocked_by_bot_detection'. Mirrors UemStorageStateError reasonCode. */
  reasonCode:   string | null;
  /** Seconds remaining before this session auto-expires. */
  expiresInSec: number;
}

interface SessionRecord {
  sessionId:    string;
  startedAt:    number;
  status:       UemLoginStatus;
  message:      string;
  captchaImage: string | null;
  twoFactorMethods: Array<{ id: string; label: string }> | null;
  reasonCode:   string | null;
  browser:      Browser | null;
  context:      BrowserContext | null;
  page:         Page | null;
  /** Resolves when the background driver loop finishes one input cycle. The
   *  UI's /login-continue waits on this so it gets the next status without
   *  polling. */
  inputPromise:  Promise<void> | null;
  resolveInput:  (() => void) | null;
}

const SESSIONS = new Map<string, SessionRecord>();

function sweepExpired(): void {
  const now = Date.now();
  for (const [id, s] of SESSIONS) {
    if (now - s.startedAt > SESSION_TTL_MS) {
      console.log(`[uem-login] Reaping expired session ${id}`);
      teardown(s).catch(() => {});
      SESSIONS.delete(id);
    }
  }
}

async function teardown(s: SessionRecord): Promise<void> {
  try { await s.page?.close();    } catch {}
  try { await s.context?.close(); } catch {}
  try { await s.browser?.close(); } catch {}
  s.browser = s.context = s.page = null;
}

function snapshot(s: SessionRecord): UemLoginSnapshot {
  const elapsed = Date.now() - s.startedAt;
  return {
    sessionId:    s.sessionId,
    status:       s.status,
    message:      s.message,
    captchaImage: s.captchaImage,
    twoFactorMethods: s.twoFactorMethods,
    reasonCode:   s.reasonCode,
    expiresInSec: Math.max(0, Math.floor((SESSION_TTL_MS - elapsed) / 1000)),
  };
}

// ─── Selector vocabulary ──────────────────────────────────────────────────
//
// UEM's auth flow lives on `auth.uber.com` with the actual fields rendered
// at runtime by JavaScript. The shapes below are the production selectors
// observed at the time of writing; they may drift. We use a generous
// vocabulary (a list of candidate selectors per logical field) so a minor
// CSS change doesn't break everything.

const SELECTORS = {
  emailField:    ['input[name="EMAIL_ADDRESS"]', 'input[name="userIdentifier"]', 'input[type="email"]', 'input[autocomplete="username"]'],
  passwordField: ['input[name="PASSWORD"]', 'input[name="password"]', 'input[type="password"]'],
  submitButton:  ['button[type="submit"]', 'button:has-text("Continue")', 'button:has-text("Sign in")', 'button:has-text("Log in")'],
  twoFactorField:['input[name="OTP"]', 'input[name="code"]', 'input[autocomplete="one-time-code"]', 'input[inputmode="numeric"]'],
  twoFactorMethodList: ['button:has-text("Text"), button:has-text("Email"), button:has-text("Authenticator")', 'div[role="radiogroup"]'],
  errorBanner:   ['[role="alert"]', '.AUTH_ERROR', 'div:has-text("incorrect")', 'div:has-text("invalid")'],
  captchaFrame:  ['iframe[src*="recaptcha"]', 'iframe[src*="hcaptcha"]', 'iframe[title*="captcha" i]', 'div.captcha'],
  // Dashboard-reached signals — once we see ANY of these, login is complete.
  dashboardSignal: [
    'h1:has-text("Today")',                         // "Today's summary" on the dashboard
    'h1:has-text("Today\'s summary")',
    'a[href*="/manager/payments"]',                 // payments nav link
    'div[data-baseweb="navigation"]',               // base-web nav scaffold
  ],
  blockedSignal: [
    'div:has-text("Suspicious activity")',
    'div:has-text("blocked")',
  ],
} as const;

async function firstVisible(page: Page, selectors: readonly string[], timeoutMs = STATE_CHECK_TIMEOUT_MS): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      try {
        const el = page.locator(sel).first();
        if (await el.isVisible({ timeout: POLL_INTERVAL_MS }).catch(() => false)) return sel;
      } catch { /* ignore probe error */ }
    }
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}

/** Race the page for one of several known outcomes. Returns which one
 *  resolved first, or null on timeout. */
async function detectState(page: Page, timeoutMs = STATE_CHECK_TIMEOUT_MS): Promise<
  | 'dashboard'
  | 'two_factor'
  | 'captcha'
  | 'invalid_credentials'
  | 'blocked'
  | null
> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await firstVisible(page, SELECTORS.dashboardSignal, POLL_INTERVAL_MS)) return 'dashboard';
    if (await firstVisible(page, SELECTORS.blockedSignal,   POLL_INTERVAL_MS)) return 'blocked';
    if (await firstVisible(page, SELECTORS.twoFactorField,  POLL_INTERVAL_MS)) return 'two_factor';
    if (await firstVisible(page, SELECTORS.captchaFrame,    POLL_INTERVAL_MS)) return 'captcha';
    // An error banner without a visible 2FA / CAPTCHA = bad credentials.
    if (await firstVisible(page, SELECTORS.errorBanner,     POLL_INTERVAL_MS)) return 'invalid_credentials';
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
  return null;
}

async function captureCaptcha(page: Page): Promise<string | null> {
  // Screenshot just the CAPTCHA region so we don't send the whole viewport.
  // Fall back to a viewport screenshot if the frame element can't be located.
  for (const sel of SELECTORS.captchaFrame) {
    try {
      const el = page.locator(sel).first();
      if (await el.isVisible({ timeout: 200 })) {
        const buf = await el.screenshot({ type: 'png' }).catch(() => null);
        if (buf) return `data:image/png;base64,${buf.toString('base64')}`;
      }
    } catch { /* keep trying */ }
  }
  const fallback = await page.screenshot({ type: 'png', fullPage: false }).catch(() => null);
  return fallback ? `data:image/png;base64,${fallback.toString('base64')}` : null;
}

// ─── Public API ───────────────────────────────────────────────────────────

export interface StartUemLoginInput {
  email:    string;
  password: string;
}

export async function startUemLogin(input: StartUemLoginInput): Promise<UemLoginSnapshot> {
  sweepExpired();
  const sessionId = randomUUID();
  const record: SessionRecord = {
    sessionId,
    startedAt:    Date.now(),
    status:       'failed',          // placeholder — driver loop sets real status
    message:      'Starting…',
    captchaImage: null,
    twoFactorMethods: null,
    reasonCode:   null,
    browser:      null,
    context:      null,
    page:         null,
    inputPromise: null,
    resolveInput: null,
  };
  SESSIONS.set(sessionId, record);

  try {
    record.browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
      ],
    });
    record.context = await record.browser.newContext({
      viewport:  { width: 1440, height: 900 },
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });
    record.page = await record.context.newPage();

    // UEM's merchant login lives behind the auth subdomain; the redirect
    // from merchants.ubereats.com lands on auth.uber.com.
    await record.page.goto('https://merchants.ubereats.com/manager/', { waitUntil: 'domcontentloaded', timeout: 30_000 });

    const emailSel = await firstVisible(record.page, SELECTORS.emailField, 15_000);
    if (!emailSel) {
      record.status = 'failed';
      record.reasonCode = 'uem_login_form_not_found';
      record.message = 'Could not find the UEM email input. UEM may have changed the page layout — file an issue with the operator.';
      return snapshot(record);
    }
    await record.page.locator(emailSel).first().fill(input.email);
    await pressContinue(record.page);

    // Password page is a second screen. Wait for it.
    const passSel = await firstVisible(record.page, SELECTORS.passwordField, 15_000);
    if (!passSel) {
      // Could be CAPTCHA between email and password.
      const captchaState = await detectState(record.page, 5_000);
      if (captchaState === 'captcha') {
        record.status = 'awaiting_captcha';
        record.message = 'Please solve the CAPTCHA below to continue.';
        record.captchaImage = await captureCaptcha(record.page);
        return snapshot(record);
      }
      record.status = 'failed';
      record.reasonCode = 'uem_password_field_not_found';
      record.message = 'Password input did not appear after entering the email. UEM may have blocked this server\'s IP — try again or escalate.';
      return snapshot(record);
    }
    await record.page.locator(passSel).first().fill(input.password);
    await pressContinue(record.page);

    return await advanceTo(record);
  } catch (err: any) {
    record.status = 'failed';
    record.reasonCode = 'uem_login_unexpected_error';
    record.message = err?.message ?? String(err);
    await teardown(record);
    return snapshot(record);
  }
}

export interface ContinueUemLoginInput {
  sessionId: string;
  /** 2FA digits OR CAPTCHA solution text, depending on current status. */
  code:      string;
}

export async function continueUemLogin(input: ContinueUemLoginInput): Promise<UemLoginSnapshot> {
  const s = SESSIONS.get(input.sessionId);
  if (!s) {
    return {
      sessionId:    input.sessionId,
      status:       'failed',
      message:      'Login session not found or expired. Start over.',
      captchaImage: null,
      twoFactorMethods: null,
      reasonCode:   'uem_login_session_expired',
      expiresInSec: 0,
    };
  }
  if (!s.page || !s.context) {
    return snapshot(s);
  }
  try {
    if (s.status === 'awaiting_2fa') {
      const sel = await firstVisible(s.page, SELECTORS.twoFactorField, 5_000);
      if (sel) {
        await s.page.locator(sel).first().fill(input.code);
        await pressContinue(s.page);
      }
    } else if (s.status === 'awaiting_captcha') {
      // CAPTCHA flow varies (reCAPTCHA, hCaptcha, custom). The robust path
      // is to type into an adjacent input if one exists; otherwise we just
      // re-detect state and let the operator keep typing.
      const inputSel = await firstVisible(s.page, ['input[name*="captcha" i]', 'input[aria-label*="captcha" i]', 'input[type="text"]'], 3_000);
      if (inputSel) {
        await s.page.locator(inputSel).first().fill(input.code);
        await pressContinue(s.page);
      }
    }
    return await advanceTo(s);
  } catch (err: any) {
    s.status = 'failed';
    s.reasonCode = 'uem_login_unexpected_error';
    s.message = err?.message ?? String(err);
    await teardown(s);
    SESSIONS.delete(s.sessionId);
    return snapshot(s);
  }
}

export async function cancelUemLogin(sessionId: string): Promise<void> {
  const s = SESSIONS.get(sessionId);
  if (!s) return;
  await teardown(s);
  SESSIONS.delete(sessionId);
}

export function peekUemLogin(sessionId: string): UemLoginSnapshot | null {
  const s = SESSIONS.get(sessionId);
  return s ? snapshot(s) : null;
}

// ─── Internal ─────────────────────────────────────────────────────────────

async function pressContinue(page: Page): Promise<void> {
  for (const sel of SELECTORS.submitButton) {
    try {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 500 }).catch(() => false)) {
        await btn.click().catch(() => {});
        return;
      }
    } catch { /* try next */ }
  }
  // Fallback — press Enter on whatever field has focus.
  await page.keyboard.press('Enter').catch(() => {});
}

/** Inspect the page, set status accordingly, and on terminal success extract
 *  the storage state into Mongo. */
async function advanceTo(s: SessionRecord): Promise<UemLoginSnapshot> {
  if (!s.page || !s.context) {
    s.status = 'failed';
    s.message = 'Internal state missing — driver torn down unexpectedly.';
    s.reasonCode = 'uem_login_unexpected_error';
    return snapshot(s);
  }
  const state = await detectState(s.page, 20_000);

  if (state === 'dashboard') {
    // Capture the storage state from the live context and persist it.
    try {
      const storage = await s.context.storageState();
      await saveUemStorageState(storage);
      s.status = 'success';
      s.message = 'UEM connected. You can close this dialog.';
      s.captchaImage = null;
    } catch (err: any) {
      s.status = 'failed';
      s.reasonCode = 'uem_login_storage_capture_failed';
      s.message = err?.message ?? String(err);
    } finally {
      await teardown(s);
      // Keep the session record around briefly so the UI's last poll sees
      // 'success' — sweepExpired will clean it up in ≤5 minutes.
    }
    return snapshot(s);
  }

  if (state === 'two_factor') {
    s.status = 'awaiting_2fa';
    s.message = 'Uber sent a verification code — enter it below.';
    s.captchaImage = null;
    return snapshot(s);
  }

  if (state === 'captcha') {
    s.status = 'awaiting_captcha';
    s.message = 'Solve the CAPTCHA below to continue.';
    s.captchaImage = await captureCaptcha(s.page);
    return snapshot(s);
  }

  if (state === 'invalid_credentials') {
    s.status = 'invalid_credentials';
    s.reasonCode = 'uem_invalid_credentials';
    s.message = 'Uber rejected the email or password. Double-check and try again.';
    await teardown(s);
    return snapshot(s);
  }

  if (state === 'blocked') {
    s.status = 'blocked_by_bot_detection';
    s.reasonCode = 'uem_blocked_by_bot_detection';
    s.message = 'Uber blocked this login attempt as suspicious activity. Wait a few minutes and try again, or use a different account.';
    await teardown(s);
    return snapshot(s);
  }

  // Timed out — keep the session alive so the UI can retry / cancel.
  s.status = 'failed';
  s.reasonCode = 'uem_login_state_indeterminate';
  s.message = 'UEM did not advance to a recognised state. Try again, or escalate to engineering with a screenshot.';
  await teardown(s);
  return snapshot(s);
}
