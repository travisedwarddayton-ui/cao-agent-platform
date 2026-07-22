// Parser fixtures are the 8 ATH-Móvil subjects observed in the 2026-04-22
// Zoom walkthrough (frame d15-035, accounting@wininpr.com inbox @ 09:28 AM).
// Plus failure-mode coverage: bad subjects, missing fields, Cash App stub.

import { describe, it, expect } from 'vitest';
import { parseDepositEmail, buildDefaultReason } from '../src/winin/parser.js';

const SAMPLE_BODY = 'Hola The Stadium! Recibiste un pago exitosamente.\n✓ Cantidad: $50.00 ...';

describe('parseDepositEmail — ATH-Móvil', () => {
  // Each case is a real subject from the Zoom video; if any of these fail
  // it means production data has shifted and the regex needs tightening.
  const fixtures: Array<{ subject: string; expectName: string; expectPhone: string; expectAmount: number }> = [
    { subject: 'Pedro Ithier-(787) 503-4109 te pagó $50.00',           expectName: 'Pedro Ithier',           expectPhone: '7875034109', expectAmount: 50.00 },
    { subject: 'Yamil Moreira-(787) 347-6976 te pagó $130.00',         expectName: 'Yamil Moreira',          expectPhone: '7873476976', expectAmount: 130.00 },
    { subject: 'Christian Rivera-(787) 612-8307 te pagó $5.38',        expectName: 'Christian Rivera',       expectPhone: '7876128307', expectAmount: 5.38 },
    { subject: 'Dayaner Encarnacion-(787) 393-7712 te pagó $48.50',    expectName: 'Dayaner Encarnacion',    expectPhone: '7873937712', expectAmount: 48.50 },
    { subject: 'hector luis reyes roman-(939) 243-8366 te pagó $20.00', expectName: 'hector luis reyes roman', expectPhone: '9392438366', expectAmount: 20.00 },
    { subject: 'jose rodriguez-(787) 485-2930 te pagó $12.00',         expectName: 'jose rodriguez',         expectPhone: '7874852930', expectAmount: 12.00 },
    { subject: 'Roberto García-(787) 564-7969 te pagó $6.00',          expectName: 'Roberto García',         expectPhone: '7875647969', expectAmount: 6.00 },
    { subject: 'gerardo torres-(787) 673-7329 te pagó $15.00',         expectName: 'gerardo torres',         expectPhone: '7876737329', expectAmount: 15.00 },
  ];

  for (const f of fixtures) {
    it(`parses production subject: ${f.subject.slice(0, 50)}…`, () => {
      const r = parseDepositEmail({
        source:     'ATH-Móvil',
        subject:    f.subject,
        body:       SAMPLE_BODY,
        receivedAt: '2026-05-13T13:00:00-04:00',
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.source).toBe('ATH-Móvil');
      expect(r.extracted.customerName).toBe(f.expectName);
      expect(r.extracted.phone).toBe(f.expectPhone);
      expect(r.extracted.amount).toBeCloseTo(f.expectAmount, 2);
      expect(r.extracted.source).toBe('ATH Movil');         // IWCS Reason label
      expect(r.extracted.rawMessage).toBe(SAMPLE_BODY);
      expect(r.extracted.promoCode).toBeNull();
      expect(r.extracted.isFirstDeposit).toBe(false);
      // defaultReason follows Carlos's IWCS format: "ATH Movil M/D/YYYY h:MM PM Devo"
      expect(r.extracted.defaultReason).toMatch(/^ATH Movil \d+\/\d+\/\d{4} \d{1,2}:\d{2} (AM|PM) \w+$/);
    });
  }

  it('handles accented characters in the Te Pagó variant (case-insensitive)', () => {
    const r = parseDepositEmail({
      source:     'ATH-Móvil',
      subject:    'Yamil Moreira-(787) 347-6976 Te Pagó $130.00',
      body:       '',
      receivedAt: '2026-05-13T13:00:00-04:00',
    });
    expect(r.ok).toBe(true);
  });

  it('tolerates loose spacing around the area-code parens', () => {
    const r = parseDepositEmail({
      source:     'ATH-Móvil',
      subject:    'jose rodriguez -(787)  485-2930 te pagó $12.00',
      body:       '',
      receivedAt: '2026-05-13T13:00:00-04:00',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.extracted.phone).toBe('7874852930');
  });

  // ── English subject form (verified 2026-05-13) ───────────────────────────
  // The accounting@wininpr.com inbox includes English-format subjects
  // alongside Spanish ones — same name/phone/amount template, "paid you"
  // instead of "te pagó". These tests use the real production strings.
  it('parses the English "paid you" subject variant', () => {
    const cases = [
      { subject: 'Julio Morales-(787) 452-7775 paid you $24.00',  name: 'Julio Morales',  phone: '7874527775', amount: 24.00 },
      { subject: 'Jonathan Agosto-(939) 262-4397 paid you $20.00', name: 'Jonathan Agosto', phone: '9392624397', amount: 20.00 },
      { subject: 'ricardo perez-(787) 245-4703 paid you $250.00', name: 'ricardo perez',  phone: '7872454703', amount: 250.00 },
    ];
    for (const c of cases) {
      const r = parseDepositEmail({
        source: 'ATH-Móvil', subject: c.subject, body: '',
        receivedAt: '2026-05-13T13:00:00-04:00',
      });
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.type).toBe('deposit');
      expect(r.extracted.customerName).toBe(c.name);
      expect(r.extracted.phone).toBe(c.phone);
      expect(r.extracted.amount).toBeCloseTo(c.amount, 2);
    }
  });

  it('is case-insensitive on the "paid you" verb', () => {
    const r = parseDepositEmail({
      source: 'ATH-Móvil',
      subject: 'Foo Bar-(787) 555-1234 Paid You $5.00',
      body: '', receivedAt: '2026-05-13T13:00:00-04:00',
    });
    expect(r.ok).toBe(true);
  });

  // ── Refund subjects (verified 2026-05-13) ────────────────────────────────
  // Outgoing refunds carry NAME + AMOUNT but no PHONE — the parser flags
  // these as type='refund' and leaves phone='' so downstream code can
  // attempt name-based customer attribution (deferred work).
  it('parses outgoing refund subjects with type=refund and empty phone', () => {
    const cases = [
      { subject: 'You refunded $1.00 to Cristian Agosto',  amount: 1.00,  name: 'Cristian Agosto' },
      { subject: 'You refunded $25.50 to Pedro Ithier',    amount: 25.50, name: 'Pedro Ithier' },
    ];
    for (const c of cases) {
      const r = parseDepositEmail({
        source: 'ATH-Móvil', subject: c.subject, body: '',
        receivedAt: '2026-05-13T13:00:00-04:00',
      });
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.type).toBe('refund');
      expect(r.source).toBe('ATH-Móvil');
      expect(r.extracted.customerName).toBe(c.name);
      expect(r.extracted.amount).toBeCloseTo(c.amount, 2);
      expect(r.extracted.phone).toBe('');                    // no phone in refund subjects
      expect(r.extracted.source).toBe('ATH Movil');
      expect(r.extracted.defaultReason).toMatch(/^ATH Movil refund/);
    }
  });

  it('rejects malformed refund subjects (no amount)', () => {
    const r = parseDepositEmail({
      source: 'ATH-Móvil',
      subject: 'You refunded $ to John Doe',
      body: '', receivedAt: '2026-05-13T13:00:00-04:00',
    });
    expect(r.ok).toBe(false);
  });
});

describe('parseDepositEmail — failure modes', () => {
  it('returns subject_unrecognized when no regex matches', () => {
    const r = parseDepositEmail({
      source:     'ATH-Móvil',
      subject:    'Your weekly statement is ready',
      body:       '',
      receivedAt: '2026-05-13T13:00:00-04:00',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('subject_unrecognized');
  });

  it('returns amount_unparseable on a malformed amount (no decimals)', () => {
    // Regex requires \d{2} after the decimal point — bare "$50" doesn't match.
    const r = parseDepositEmail({
      source:     'ATH-Móvil',
      subject:    'Pedro Ithier-(787) 503-4109 te pagó $50',
      body:       '',
      receivedAt: '2026-05-13T13:00:00-04:00',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    // Falls into subject_unrecognized because the whole regex fails to match
    // without 2-decimal amount. That's correct conservatism — we don't want
    // to half-extract data on a malformed subject.
    expect(['subject_unrecognized', 'amount_unparseable']).toContain(r.reason);
  });

  it('Cash App branch returns cash_app_not_implemented (clear stub)', () => {
    const r = parseDepositEmail({
      source:     'Cash App',
      subject:    'You received $30.00 from John Doe',
      body:       '',
      receivedAt: '2026-05-13T13:00:00-04:00',
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('cash_app_not_implemented');
    expect(r.detail).toContain('Cash App');
  });
});

describe('buildDefaultReason — Carlos\'s IWCS Reason format', () => {
  it('formats date + time in Puerto Rico timezone in en-US M/D/YYYY h:MM AM/PM', () => {
    // 2026-04-22 09:28 AM PR time (the Zoom-walkthrough timestamp) — fed as UTC-04 offset.
    const r = buildDefaultReason('ATH Movil', '2026-04-22T09:28:00-04:00', 'Devo');
    expect(r).toBe('ATH Movil 4/22/2026 9:28 AM Devo');
  });

  it('defaults operator nickname to "Devo" when env unset', () => {
    const r = buildDefaultReason('ATH Movil', '2026-04-22T09:28:00-04:00');
    expect(r).toMatch(/Devo$/);
  });

  it('returns a graceful fallback on an unparseable ISO', () => {
    const r = buildDefaultReason('ATH Movil', 'not-a-date');
    expect(r).toContain('unknown time');
  });

  it('handles late-night PR time (PM boundary)', () => {
    // 11:45 PM PR time → late-night shift Carlos described
    const r = buildDefaultReason('ATH Movil', '2026-04-22T23:45:00-04:00', 'NightOps');
    expect(r).toBe('ATH Movil 4/22/2026 11:45 PM NightOps');
  });
});

describe('parseDepositEmail — ATH no-name sender ("null null")', () => {
  it('treats "null null" as an empty name and parses the customer email from the body', () => {
    const r = parseDepositEmail({
      source:     'ATH-Móvil',
      subject:    'null null-(787) 967-0491 te pagó $5.00',
      body:       '¡Hola!\r\n*Cantidad:* $5.00\r\n*Desde:* null null-(787) 967-0491\r\n*Email:* alamop64@gmail.com\r\n',
      receivedAt: '2026-07-21T20:30:07-04:00',
    } as any);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.extracted.customerName).toBe('');            // absent, not "null null"
    expect(r.extracted.phone).toBe('7879670491');
    expect(r.extracted.amount).toBe(5.00);
    expect(r.extracted.customerEmail).toBe('alamop64@gmail.com');
  });
});
