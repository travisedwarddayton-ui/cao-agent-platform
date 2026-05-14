// Source router tests — component B (architecture.md §3.B).
//
// Routing decisions affect every downstream stage. A misrouted email
// goes to the wrong parser, which fails to extract fields, which
// quarantines anyway — but with a confusing "parser_failed" instead
// of the truthful "unknown_sender." These tests pin the contract.

import { describe, it, expect } from 'vitest';
import { routeDepositEmail, normalizeFrom } from '../src/winin/source-router.js';
import type { DepositEmail } from '../src/winin/types.js';

function email(from: string, overrides: Partial<DepositEmail> = {}): DepositEmail {
  return {
    message_id:  'msg-test',
    thread_id:   'thread-test',
    from,
    subject:     'Test',
    raw_eml:     '',
    received_at: new Date(),
    ...overrides,
  };
}

describe('normalizeFrom', () => {
  it('strips display name wrapper', () => {
    expect(normalizeFrom('"ATH Móvil" <notification@athmovil.com>')).toBe('notification@athmovil.com');
  });
  it('passes through a bare address', () => {
    expect(normalizeFrom('alerts@cash.app')).toBe('alerts@cash.app');
  });
  it('trims surrounding whitespace', () => {
    expect(normalizeFrom('  alerts@evertec.com  ')).toBe('alerts@evertec.com');
  });
});

describe('routeDepositEmail', () => {
  it('routes @athmovil.com to ATH-Móvil', () => {
    const r = routeDepositEmail(email('notification@athmovil.com'));
    expect(r.source).toBe('ATH-Móvil');
    expect(r.quarantine).toBeNull();
  });

  it('routes @evertec.com to ATH-Móvil (Evertec operates the ATH network)', () => {
    const r = routeDepositEmail(email('alerts@evertec.com'));
    expect(r.source).toBe('ATH-Móvil');
  });

  // VERIFIED 2026-05-13: real production header is
  // `ATH Movil <info@notifications.evertecinc.com>`. The old `@evertec.com`
  // pattern missed both the subdomain AND the slightly different parent
  // (`evertecinc.com`). This test pins the real pattern.
  it('routes the real production sender info@notifications.evertecinc.com to ATH-Móvil', () => {
    const r = routeDepositEmail(email('info@notifications.evertecinc.com'));
    expect(r.source).toBe('ATH-Móvil');
    expect(r.quarantine).toBeNull();
  });

  it('routes display-name-wrapped real-production sender correctly', () => {
    const r = routeDepositEmail(email('"ATH Móvil" <info@notifications.evertecinc.com>'));
    expect(r.source).toBe('ATH-Móvil');
  });

  it('routes the bare parent evertecinc.com to ATH-Móvil', () => {
    const r = routeDepositEmail(email('alerts@evertecinc.com'));
    expect(r.source).toBe('ATH-Móvil');
  });

  it('routes @cash.app to Cash App', () => {
    const r = routeDepositEmail(email('noreply@cash.app'));
    expect(r.source).toBe('Cash App');
  });

  it('routes @square.com to Cash App', () => {
    const r = routeDepositEmail(email('cash@square.com'));
    expect(r.source).toBe('Cash App');
  });

  it('routes display-name-wrapped sender by the angle-bracket address', () => {
    const r = routeDepositEmail(email('"Cash App" <noreply@cash.app>'));
    expect(r.source).toBe('Cash App');
  });

  // Anti-requirement §4.6.4: distinct routing per source. A "@money.com"
  // sender must NOT be silently routed to either parser.
  it('quarantines unknown senders rather than guessing a source', () => {
    const r = routeDepositEmail(email('payments@unknown-fintech.com'));
    expect(r.source).toBeNull();
    expect(r.quarantine).toBe('unknown_sender');
    expect(r.reason).toContain('matched no known payment source');
  });

  it('quarantines empty From: as unknown_sender', () => {
    const r = routeDepositEmail(email(''));
    expect(r.source).toBeNull();
    expect(r.quarantine).toBe('unknown_sender');
  });

  // Phishing defense: a domain that LOOKS like ATH but isn't.
  it('does NOT route athmovil.com.evil-phisher.ru to ATH-Móvil', () => {
    const r = routeDepositEmail(email('attacker@athmovil.com.evil-phisher.ru'));
    expect(r.source).toBeNull();
    expect(r.quarantine).toBe('unknown_sender');
  });

  // Same phishing defense for the new subdomain pattern.
  it('does NOT route notifications.evertecinc.com.evil-phisher.ru to ATH-Móvil', () => {
    const r = routeDepositEmail(email('a@notifications.evertecinc.com.evil-phisher.ru'));
    expect(r.source).toBeNull();
    expect(r.quarantine).toBe('unknown_sender');
  });

  // Case insensitivity — From headers are not case-normalized by all MTAs.
  it('is case-insensitive on the domain match', () => {
    const r = routeDepositEmail(email('ALERTS@CASH.APP'));
    expect(r.source).toBe('Cash App');
  });
});
