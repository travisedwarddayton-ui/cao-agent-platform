// Regression test for the 2026-07-25 "Google-only tenant 500s" bug.
//
// Bug: /auth/setup and /api/email/accounts called getMicrosoftAuthUrl()
// unconditionally. On a tenant with no Microsoft OAuth configured, that throws
// ("MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET must be set") and 500s the
// whole page/endpoint — including /auth/setup, which is where the Gmail-reconnect
// banner sends the user, so Gmail reconnect was completely blocked.
//
// Fix: microsoftOAuthConfigured() gates the "Add Outlook" offer. This test locks
// in that gate AND that getMicrosoftAuthUrl still fails-closed when actually used.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { microsoftOAuthConfigured, getMicrosoftAuthUrl } from '../src/email/outlook-oauth.js';

const SAVED = { id: process.env.MICROSOFT_CLIENT_ID, secret: process.env.MICROSOFT_CLIENT_SECRET };

describe('microsoftOAuthConfigured — Google-only-tenant 500 regression', () => {
  beforeEach(() => {
    delete process.env.MICROSOFT_CLIENT_ID;
    delete process.env.MICROSOFT_CLIENT_SECRET;
  });
  afterEach(() => {
    if (SAVED.id === undefined) delete process.env.MICROSOFT_CLIENT_ID; else process.env.MICROSOFT_CLIENT_ID = SAVED.id;
    if (SAVED.secret === undefined) delete process.env.MICROSOFT_CLIENT_SECRET; else process.env.MICROSOFT_CLIENT_SECRET = SAVED.secret;
  });

  it('is false when Microsoft OAuth env is absent (the CAO tenant)', () => {
    expect(microsoftOAuthConfigured()).toBe(false);
  });

  it('is false when only one of id/secret is set', () => {
    process.env.MICROSOFT_CLIENT_ID = 'id-only';
    expect(microsoftOAuthConfigured()).toBe(false);
  });

  it('is true only when both id and secret are set', () => {
    process.env.MICROSOFT_CLIENT_ID = 'the-id';
    process.env.MICROSOFT_CLIENT_SECRET = 'the-secret';
    expect(microsoftOAuthConfigured()).toBe(true);
  });

  it('getMicrosoftAuthUrl still fails-closed (throws) when unconfigured — so callers MUST gate on the helper', () => {
    expect(() => getMicrosoftAuthUrl('user-123')).toThrow(/MICROSOFT_CLIENT_ID/);
    // ...and the gate is what protects the page: guarded, it is simply never called.
    expect(microsoftOAuthConfigured()).toBe(false);
  });
});
