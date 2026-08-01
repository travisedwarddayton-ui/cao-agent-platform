// Regression test for the silently-removed "Connect deposit inbox" button.
//
// Bug: 84158e0 (2026-07-25) repointed the Finance ledger off the winin sidecar
// and onto the lakehouse. To do that it deleted the inline
// `fetch('/api/winin/emails/config')` at the head of loadWininLedger(), which
// used to throw "Failed to load ledger: emails/config <status>" and kill the
// whole tab. Both renderWininInboxSetup(cfg) — the connect button — and
// renderWininConnectedBanner(cfg) consumed that cfg object, so both call sites
// went with it. The functions stayed in the file, unreferenced, through
// golden-2026-07-27{,.2,.3} and main.
//
// Consequence: the deposit-source designation could no longer be set from the
// UI, `winin_deposit_source` sat empty, and src/winin/poller.ts logged
// `[winin-poller] sweep skipped (no_source)` every 180s indefinitely. Nothing
// alerted, because the lakehouse-backed ledger kept rendering perfectly.
//
// Fix: #winin-inbox-slot + syncWininInboxBanner(), decoupled from the ledger
// load. This test drives the REAL public/app.js and locks in the two properties
// that matter: the control EXISTS, and it can never again take the ledger down
// with it.

import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const APP_JS = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'app.js');

type El = Record<string, any>;

function makeEl(id: string): El {
  const el: El = {
    id, innerHTML: '', style: { cssText: '' }, children: [] as El[],
    appendChild(c: El) { this.children.push(c); this.innerHTML += c.innerHTML; return c; },
    insertBefore(c: El) { this.children.push(c); return c; },
    insertAdjacentHTML(_pos: string, html: string) { this.innerHTML += html; },
    remove() {}, addEventListener() {}, setAttribute() {}, removeAttribute() {},
    querySelectorAll: () => [], classList: { add() {}, remove() {} },
  };
  el.parentNode = el;
  // app.js's escapeHtml() is createElement('div') + textContent -> innerHTML,
  // so the stub must model that round-trip or escaped values read back empty.
  let text = '';
  Object.defineProperty(el, 'textContent', {
    get: () => text,
    set: (v: unknown) => {
      text = String(v);
      el.innerHTML = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
  });
  return el;
}

/** Load the real app.js into a VM with a minimal DOM + a scripted config endpoint. */
function loadApp() {
  const els: Record<string, El> = {};
  for (const id of ['winin-inbox-slot', 'winin-summary', 'winin-table-wrap', 'winin-table-inner', 'winin-footer']) {
    els[id] = makeEl(id);
  }
  els['winin-table-inner'].innerHTML = 'LEDGER-SENTINEL';
  els['winin-footer'].innerHTML = 'FOOTER-SENTINEL';

  const state: { config: any; configOk: boolean } = { config: null, configOk: true };

  const sandbox: any = {
    document: {
      getElementById: (id: string) => (id in els ? els[id] : null),
      createElement: (t: string) => makeEl(`<${t}>`),
      addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
      body: makeEl('body'), documentElement: makeEl('html'),
    },
    console: { log() {}, warn() {}, error() {}, info() {} },
    alert: (m: string) => { throw new Error(`unexpected alert: ${m}`); },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { href: '', pathname: '/', search: '' },
    navigator: { userAgent: 'node' },
    requestAnimationFrame: (f: () => void) => f(),
    URLSearchParams,
    Chart: function () { return { destroy() {} }; },
    EventSource: function () { return { addEventListener() {}, close() {} }; },
    fetch: async (url: string) => String(url).includes('/api/winin/emails/config')
      ? { ok: state.configOk, status: state.configOk ? 200 : 401, json: async () => state.config }
      : { ok: false, status: 500, json: async () => ({}) },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  createContext(sandbox);
  runInContext(readFileSync(APP_JS, 'utf8'), sandbox, { filename: 'app.js' });
  return { sandbox, els, state, slot: () => els['winin-inbox-slot'].innerHTML };
}

describe('Finance tab — deposit-inbox connect control', () => {
  let app: ReturnType<typeof loadApp>;
  beforeEach(() => { app = loadApp(); });

  it('renders the connect button when no deposit source is designated', async () => {
    app.state.config = {
      configured: false, backend: 'oauth', composioAvailable: false,
      connectUrlPath: '/api/winin/emails/connect-url',
    };
    await app.sandbox.syncWininInboxBanner(true);

    expect(app.slot()).toContain('Connect deposit inbox');
    // Must call the flow with the path the SERVER chose (oauth vs composio),
    // not a hardcoded one — Composio exists to dodge the "unverified app" screen.
    expect(app.slot()).toContain(`connectWininInbox('/api/winin/emails/connect-url')`);
  });

  it('honours the server-selected Composio connect path', async () => {
    app.state.config = {
      configured: false, backend: 'composio', composioAvailable: true,
      connectUrlPath: '/api/winin/emails/composio/connect-url',
    };
    await app.sandbox.syncWininInboxBanner(true);
    expect(app.slot()).toContain(`connectWininInbox('/api/winin/emails/composio/connect-url')`);
  });

  it('never clobbers the ledger — the 84158e0 coupling that removed it', async () => {
    app.state.config = { configured: false, connectUrlPath: '/api/winin/emails/connect-url' };
    await app.sandbox.syncWininInboxBanner(true);

    // The ledger reads the lakehouse, a different feed from this OAuth
    // designation. An unset source must never hide real money data.
    expect(app.els['winin-table-inner'].innerHTML).toBe('LEDGER-SENTINEL');
    expect(app.els['winin-footer'].innerHTML).toBe('FOOTER-SENTINEL');
    expect(app.els['winin-table-wrap'].innerHTML).toBe('');
  });

  it('shows the connected chip (with disconnect) once a source has a live token', async () => {
    app.state.config = {
      configured: true, tokenPresent: true, backend: 'oauth',
      address: 'accounting@wininpr.com', provider: 'gmail',
    };
    await app.sandbox.syncWininInboxBanner(true);

    expect(app.slot()).toContain('connected');
    expect(app.slot()).toContain('accounting@wininpr.com');
    expect(app.slot()).toContain('disconnectWininInbox');
    expect(app.slot()).not.toContain('Connect deposit inbox');
  });

  it('falls back to the reconnect card when the token is revoked', async () => {
    app.state.config = {
      configured: true, tokenPresent: false, backend: 'oauth',
      address: 'accounting@wininpr.com', connectUrlPath: '/api/winin/emails/connect-url',
    };
    await app.sandbox.syncWininInboxBanner(true);

    expect(app.slot()).toContain('Connect deposit inbox');
    expect(app.slot()).toContain('lost its authorization token');
  });

  it('leaves both the slot and the ledger intact when /config fails', async () => {
    app.state.config = { configured: true, tokenPresent: true, address: 'accounting@wininpr.com' };
    await app.sandbox.syncWininInboxBanner(true);
    const painted = app.slot();

    app.state.configOk = false;   // 401 / 500 — the old code turned this into a dead tab
    await app.sandbox.syncWininInboxBanner(true);

    expect(app.slot()).toBe(painted);
    expect(app.els['winin-table-inner'].innerHTML).toBe('LEDGER-SENTINEL');
  });

  it('keeps the control reachable — a call site must exist, not just the function', () => {
    const src = readFileSync(APP_JS, 'utf8');
    // The original defect was an orphaned definition: the button's renderer
    // survived in the file with zero callers, so grepping for the function
    // name found it while the UI had lost it entirely.
    for (const fn of ['renderWininInboxSetup', 'renderWininConnectedBanner']) {
      const refs = src.match(new RegExp(`\\b${fn}\\b`, 'g')) ?? [];
      expect(refs.length, `${fn} has no call site — it is orphaned again`).toBeGreaterThan(1);
    }
    expect(src).toContain('syncWininInboxBanner();');   // wired into loadWininLedger
  });
});
