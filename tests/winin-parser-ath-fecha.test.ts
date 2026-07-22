import { describe, it, expect } from 'vitest';
import { parseDepositEmail } from '../src/winin/parser.js';

const SUBJECT = 'Julio Rodríguez-(787) 450-3261 te pagó $10.00';
const bodyWith = (fecha: string) =>
  `¡Hola The Stadium!\r\nRecibiste un pago exitosamente.\r\n*Cantidad:* $10.00\r\n` +
  `*Desde:* Julio Rodríguez-(787) 450-3261\r\n*Email:* j.rodriguez580602@gmail.com\r\n` +
  `*Fecha:* ${fecha}\r\n*Mensaje:* Gracias,`;

const parse = (fecha: string, receivedAt = '2026-07-22T16:00:00Z', body?: string) =>
  parseDepositEmail({ source: 'ATH-Móvil' as any, subject: SUBJECT, body: body ?? bodyWith(fecha), receivedAt });

describe('parser — ATH Fecha → resend-stable payment identity', () => {
  it('extracts athTimestamp as an exact PR-local (AST, UTC-4) instant', () => {
    const r = parse('Jul/22/2026, 11:36:34 AM');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.extracted.athTimestamp).toBe('2026-07-22T15:36:34.000Z'); // 11:36:34 AST → +4 UTC
  });

  it('is IDENTICAL across resends (same Fecha, different Gmail receipt time)', () => {
    const a = parse('Jul/22/2026, 11:36:34 AM', '2026-07-22T16:00:00Z');
    const b = parse('Jul/22/2026, 11:36:34 AM', '2026-07-23T09:00:00Z'); // resent the next day
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) expect(a.extracted.athTimestamp).toBe(b.extracted.athTimestamp);
  });

  it('handles PM (rolls into next UTC day when AST evening)', () => {
    const r = parse('Jul/20/2026, 09:01:33 PM'); // 21:01:33 AST → 01:01:33 UTC next day
    if (r.ok) expect(r.extracted.athTimestamp).toBe('2026-07-21T01:01:33.000Z');
  });

  it('handles the 12-hour edges (12 AM = 00:00, 12 PM = 12:00)', () => {
    const am = parse('Jul/22/2026, 12:30:00 AM'); // 00:30 AST → 04:30 UTC
    const pm = parse('Jul/22/2026, 12:30:00 PM'); // 12:30 AST → 16:30 UTC
    if (am.ok) expect(am.extracted.athTimestamp).toBe('2026-07-22T04:30:00.000Z');
    if (pm.ok) expect(pm.extracted.athTimestamp).toBe('2026-07-22T16:30:00.000Z');
  });

  it('is undefined when the body has no Fecha (preserves pre-2026-07-22 behavior)', () => {
    const body = `*Cantidad:* $10.00\r\n*Desde:* Julio Rodríguez-(787) 450-3261\r\n*Email:* x@y.com\r\n*Mensaje:* Gracias,`;
    const r = parse('', '2026-07-22T16:00:00Z', body);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.extracted.athTimestamp).toBeUndefined();
  });

  it('still parses name/phone/amount alongside the timestamp', () => {
    const r = parse('Jul/22/2026, 11:36:34 AM');
    if (r.ok) {
      expect(r.extracted.phone).toBe('7874503261');
      expect(r.extracted.amount).toBe(10);
      expect(r.extracted.customerName).toBe('Julio Rodríguez');
    }
  });
});
