// CitrixSidecarDriver — the TS HTTP client for the Python sidecar.
//
// These tests do NOT spin up the Python sidecar — they inject a fake
// `fetch` so we can assert the exact wire format (snake_case JSON over
// HTTP) and the response-normalization back into camelCase TS types.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CitrixSidecarDriver,
  SidecarHttpError,
  SidecarTransportError,
} from '../src/winin/iwcs-driver-citrix.js';

function fakeFetch(handler: (url: string, init: RequestInit) => { status?: number; body: unknown }) {
  return vi.fn(async (url: any, init: any) => {
    const out = handler(String(url), init);
    return {
      ok: (out.status ?? 200) < 400,
      status: out.status ?? 200,
      text: async () => JSON.stringify(out.body),
    } as Response;
  });
}

const baseOpts = { baseUrl: 'http://10.0.0.5:8080', token: 'tok-xyz' };

describe('CitrixSidecarDriver constructor', () => {
  beforeEach(() => {
    delete process.env.WININ_SIDECAR_URL;
    delete process.env.WININ_SIDECAR_TOKEN;
  });

  it('throws if WININ_SIDECAR_URL is unset and no baseUrl passed', () => {
    expect(() => new CitrixSidecarDriver({ token: 'x' })).toThrow(/WININ_SIDECAR_URL/);
  });

  it('throws if WININ_SIDECAR_TOKEN is unset and no token passed', () => {
    expect(() => new CitrixSidecarDriver({ baseUrl: 'http://x' })).toThrow(/WININ_SIDECAR_TOKEN/);
  });

  it('strips trailing slashes from baseUrl', () => {
    const d = new CitrixSidecarDriver({ baseUrl: 'http://x:8080//', token: 't', fetchImpl: fakeFetch(() => ({ body: { ok: true, session_state: 'cold', uptime_seconds: 0, execute_enabled: true, store_path: '/x', operator_nickname: 'Dev' } })) });
    expect((d as any).baseUrl).toBe('http://x:8080');
  });
});

describe('healthz', () => {
  it('GETs /healthz and normalizes snake_case to camelCase', async () => {
    const fetchImpl = fakeFetch(() => ({
      body: {
        ok:                true,
        session_state:     'warm',
        uptime_seconds:    123.4,
        execute_enabled:   true,
        store_path:        '/Citrix/PR-STWeb',
        operator_nickname: 'Devo',
      },
    }));
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    const h = await d.healthz();
    expect(h).toEqual({
      ok:                true,
      sessionState:      'warm',
      uptimeSeconds:     123.4,
      executeEnabled:    true,
      storePath:         '/Citrix/PR-STWeb',
      operatorNickname:  'Devo',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('http://10.0.0.5:8080/healthz');
    expect((init as RequestInit).method).toBe('GET');
    expect(((init as RequestInit).headers as any).Authorization).toBe('Bearer tok-xyz');
  });
});

describe('verifyCustomer', () => {
  it('POSTs /verify with phone in snake_case body', async () => {
    let receivedBody: any = null;
    const fetchImpl = fakeFetch((_url, init) => {
      receivedBody = JSON.parse(String(init.body));
      return {
        body: {
          phone: '9395551234',
          customer: 'Jose Rodriguez',
          balance: 4,
          account_status: 'Open',
          can_log_on: true,
          excluded_areas: '',
          suspension: '',
          failed_clawbacks: '0/0',
          verification_state: 'Done manually',
          language: 'USA English',
          compliance_block: null,
        },
      };
    });
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    const w = await d.verifyCustomer('9395551234');
    expect(receivedBody).toEqual({ phone: '9395551234' });
    expect(w.customer).toBe('Jose Rodriguez');
    expect(w.complianceBlock).toBeNull();
    expect(w.accountStatus).toBe('Open');
    expect(w.canLogOn).toBe(true);
    expect(w.failedClawbacks).toBe('0/0');
  });
});

describe('executeDeposit', () => {
  it('POSTs /deposit with externalRef serialized as external_ref', async () => {
    let receivedBody: any = null;
    const fetchImpl = fakeFetch((_url, init) => {
      receivedBody = JSON.parse(String(init.body));
      return {
        body: {
          phone:           '9395551234',
          amount:          4.0,
          balance_before:  0.0,
          balance_after:   4.0,
          ledger_ref:      'LEDGER-XYZ',
          evidence_path:   null,
          error:           null,
        },
      };
    });
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    const r = await d.executeDeposit({
      phone:        '9395551234',
      amount:       4.0,
      note:         'ATH Movil 4/22/2026 821am Devo',
      externalRef:  'msg-abc',
      maxAmount:    5000,
    });
    expect(receivedBody).toEqual({
      phone:        '9395551234',
      amount:       4.0,
      note:         'ATH Movil 4/22/2026 821am Devo',
      external_ref: 'msg-abc',
      max_amount:   5000,
    });
    expect(r.balanceAfter).toBe(4);
    expect(r.ledgerRef).toBe('LEDGER-XYZ');
    expect(r.error).toBeNull();
  });

  it('surfaces error field on a semantic failure response', async () => {
    const fetchImpl = fakeFetch(() => ({
      body: {
        phone: '9395551234', amount: 4.0,
        balance_before: 0, balance_after: null,
        ledger_ref: null, evidence_path: null,
        error: 'deposit was submitted but post-submit balance could not be read',
      },
    }));
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    const r = await d.executeDeposit({
      phone: '9395551234', amount: 4.0, note: null, externalRef: null,
    });
    expect(r.error).toContain('could not be read');
    expect(r.balanceAfter).toBeNull();
  });

  it('omits undefined optional fields from the wire body', async () => {
    let receivedBody: any = null;
    const fetchImpl = fakeFetch((_url, init) => {
      receivedBody = JSON.parse(String(init.body));
      return { body: { phone: 'x', amount: 4, balance_before: 0, balance_after: 4, ledger_ref: null, evidence_path: null, error: null } };
    });
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    await d.executeDeposit({
      phone: '9395551234', amount: 4.0, note: null, externalRef: null,
      // maxAmount + screenshot omitted
    });
    expect(receivedBody).not.toHaveProperty('max_amount');
    expect(receivedBody).not.toHaveProperty('screenshot');
  });

  it('surfaces the sidecar `duplicate` idempotency echo on the receipt', async () => {
    // The executor-local claim() deduped this call: it did NOT re-drive IWCS
    // and echoed the prior ledger ref. The graph reads this to terminate as an
    // idempotent replay instead of false-failing the drift check.
    const fetchImpl = fakeFetch(() => ({
      body: {
        phone: '9395551234', amount: 4.0,
        balance_before: null, balance_after: null,
        ledger_ref: 'PRIOR-JO-77', evidence_path: null,
        error: null, duplicate: true,
      },
    }));
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    const r = await d.executeDeposit({
      phone: '9395551234', amount: 4.0, note: null, externalRef: null,
      idempotencyKey: 'WININ-x',
    });
    expect(r.duplicate).toBe(true);
    expect(r.ledgerRef).toBe('PRIOR-JO-77');
    expect(r.error).toBeNull();
  });
});

describe('findDeposit (executor-ledger lookup)', () => {
  it('POSTs /find-deposit with idempotency_key and normalizes the committed response', async () => {
    let receivedBody: any = null;
    const fetchImpl = fakeFetch((_url, init) => {
      receivedBody = JSON.parse(String(init.body));
      return { body: { idempotency_key: 'WININ-x', status: 'committed', ledger_ref: 'JO-5', amount: 4 } };
    });
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    const r = await d.findDeposit({ idempotencyKey: 'WININ-x' });
    expect(receivedBody).toEqual({ idempotency_key: 'WININ-x' });
    expect(r.status).toBe('committed');
    expect(r.ledgerRef).toBe('JO-5');
    expect(r.amount).toBe(4);
    expect(r.endpointImplemented).toBe(true);
    expect(r.error).toBeNull();
    const [url] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('http://10.0.0.5:8080/find-deposit');
  });

  it('degrades to endpointImplemented:false on a 404 (sidecar predates the endpoint) — no throw', async () => {
    const fetchImpl = fakeFetch(() => ({ status: 404, body: { detail: 'Not Found' } }));
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    const r = await d.findDeposit({ idempotencyKey: 'WININ-x' });
    expect(r.endpointImplemented).toBe(false);
    expect(r.status).toBe('absent');
    expect(r.ledgerRef).toBeNull();
  });

  it('propagates non-404 HTTP errors (caller degrades to the scrape)', async () => {
    const fetchImpl = fakeFetch(() => ({ status: 500, body: { detail: 'boom' } }));
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    await expect(d.findDeposit({ idempotencyKey: 'WININ-x' })).rejects.toBeInstanceOf(SidecarHttpError);
  });
});

describe('issueVoucher', () => {
  it('POSTs /voucher with voucherType serialized as voucher_type', async () => {
    let receivedBody: any = null;
    const fetchImpl = fakeFetch((_url, init) => {
      receivedBody = JSON.parse(String(init.body));
      return {
        body: {
          phone: '9395551234', voucher_type: 'FTDM', amount: 4.0,
          submitted: true, confirmation_text: 'Voucher created',
          evidence_path: null, error: null,
        },
      };
    });
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    const r = await d.issueVoucher({ phone: '9395551234', voucherType: 'FTDM', amount: 4.0 });
    expect(receivedBody.voucher_type).toBe('FTDM');
    expect(r.confirmationText).toBe('Voucher created');
  });
});

describe('roleCheck', () => {
  it('POSTs /role-check with testPhone serialized as test_phone', async () => {
    let receivedBody: any = null;
    const fetchImpl = fakeFetch((_url, init) => {
      receivedBody = JSON.parse(String(init.body));
      return {
        body: {
          ok: true, adjust_balance_visible: true,
          manage_vouchers_visible: true, notes: 'probe ok', error: null,
        },
      };
    });
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    const r = await d.roleCheck('9395551234');
    expect(receivedBody).toEqual({ test_phone: '9395551234' });
    expect(r.ok).toBe(true);
    expect(r.adjustBalanceVisible).toBe(true);
    expect(r.manageVouchersVisible).toBe(true);
  });
});

describe('transport errors', () => {
  it('throws SidecarHttpError on a 4xx response', async () => {
    const fetchImpl = fakeFetch(() => ({ status: 401, body: { detail: 'invalid bearer token' } }));
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    await expect(d.verifyCustomer('x')).rejects.toBeInstanceOf(SidecarHttpError);
  });

  it('throws SidecarHttpError on a 5xx response', async () => {
    const fetchImpl = fakeFetch(() => ({ status: 502, body: { detail: 'citrix error' } }));
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    await expect(d.verifyCustomer('x')).rejects.toBeInstanceOf(SidecarHttpError);
  });

  it('throws SidecarTransportError when fetch itself rejects', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    await expect(d.healthz()).rejects.toBeInstanceOf(SidecarTransportError);
  });

  it('throws SidecarTransportError on non-JSON success bodies', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true, status: 200, text: async () => '<html>not json</html>',
    } as Response));
    const d = new CitrixSidecarDriver({ ...baseOpts, fetchImpl });
    await expect(d.healthz()).rejects.toBeInstanceOf(SidecarTransportError);
  });
});
