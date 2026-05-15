// Scan-graph wiring tests. Cache + driver fully mocked.

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../src/reconciliation/uber-r365-bd-cache.js', () => ({
  readR365BdCache:        vi.fn(),
  writeR365BdCache:       vi.fn(),
  R365_BD_CACHE_TTL_MS:   600_000,
}));

import { readR365BdCache, writeR365BdCache } from '../src/reconciliation/uber-r365-bd-cache.js';
import { runUberR365BdScanGraph } from '../src/reconciliation/uber-r365-bd-scan-graph.js';
import { SimulatedR365BdDriver } from '../src/reconciliation/uber-r365-bd-driver.js';
import type { ScreenshotSink } from '../src/reconciliation/vision-approve-agent.js';

const NOOP_SINK: ScreenshotSink = {
  async save() { return 'file:///dev/null'; },
};

beforeEach(() => {
  vi.mocked(readR365BdCache).mockReset();
  vi.mocked(writeR365BdCache).mockReset().mockResolvedValue(undefined);
});

describe('runUberR365BdScanGraph', () => {
  it('short-circuits with outcome=cached when the cache is fresh', async () => {
    vi.mocked(readR365BdCache).mockResolvedValue({
      scannedAt: new Date(),
      ageMs:     1000,
      fresh:     true,
      bds:       [{ bdNumber: 'BD1', locationCode: '21 - Quail Roost', settlementDate: '2026-05-12',
                    depositTotal: 100, checkingAccount: 'x', status: 'Approved', observedAt: new Date() }],
    });
    const driver = new SimulatedR365BdDriver();
    driver.setBdListFixture([]);
    const result = await runUberR365BdScanGraph({ r365Driver: driver, sink: NOOP_SINK });
    expect(result.outcome).toBe('cached');
    expect(result.fromCache).toBe(true);
    expect(result.bdsFound).toBe(1);     // counts cached entries
    expect(writeR365BdCache).not.toHaveBeenCalled();
  });

  it('force=true bypasses the cache and runs a fresh scan', async () => {
    vi.mocked(readR365BdCache).mockResolvedValue({
      scannedAt: new Date(),
      ageMs:     1000,
      fresh:     true,
      bds:       [],
    });
    const driver = new SimulatedR365BdDriver();
    driver.setBdListFixture([
      { bdNumber: 'BD-NEW', locationCode: '01 - Hollywood', settlementDate: '2026-05-19',
        depositTotal: 500, checkingAccount: '14001-…', status: 'Approved' },
    ]);
    const result = await runUberR365BdScanGraph({ r365Driver: driver, sink: NOOP_SINK, force: true });
    expect(result.outcome).toBe('scanned');
    expect(result.fromCache).toBe(false);
    expect(result.bdsFound).toBe(1);
    expect(writeR365BdCache).toHaveBeenCalledOnce();
    const writeArgs = vi.mocked(writeR365BdCache).mock.calls[0][0];
    expect(writeArgs.bds).toHaveLength(1);
    expect(writeArgs.bds[0].bdNumber).toBe('BD-NEW');
    expect(writeArgs.bds[0].observedAt).toBeInstanceOf(Date);
  });

  it('runs a fresh scan when the cache is stale', async () => {
    vi.mocked(readR365BdCache).mockResolvedValue({
      scannedAt: new Date(Date.now() - 30 * 60 * 1000),
      ageMs:     30 * 60 * 1000,
      fresh:     false,
      bds:       [],
    });
    const driver = new SimulatedR365BdDriver();
    driver.setBdListFixture([
      { bdNumber: 'BD-A', locationCode: 'X', settlementDate: '2026-05-12',
        depositTotal: 1, checkingAccount: 'y', status: 'Approved' },
    ]);
    const result = await runUberR365BdScanGraph({ r365Driver: driver, sink: NOOP_SINK });
    expect(result.outcome).toBe('scanned');
    expect(writeR365BdCache).toHaveBeenCalledOnce();
  });

  it('runs a fresh scan when the cache is missing entirely', async () => {
    vi.mocked(readR365BdCache).mockResolvedValue(null);
    const driver = new SimulatedR365BdDriver();
    driver.setBdListFixture([]);
    const result = await runUberR365BdScanGraph({ r365Driver: driver, sink: NOOP_SINK });
    expect(result.outcome).toBe('scanned');
    expect(result.bdsFound).toBe(0);
    expect(writeR365BdCache).toHaveBeenCalledOnce();
  });

  it('refuses with r365_login_failed when driver.login() throws', async () => {
    vi.mocked(readR365BdCache).mockResolvedValue(null);
    const driver = new SimulatedR365BdDriver();
    driver.login = vi.fn().mockRejectedValue(new Error('creds bad'));
    const result = await runUberR365BdScanGraph({ r365Driver: driver, sink: NOOP_SINK });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('r365_login_failed');
    expect(writeR365BdCache).not.toHaveBeenCalled();
  });

  it('refuses with r365_bd_list_scrape_failed when scrape throws', async () => {
    vi.mocked(readR365BdCache).mockResolvedValue(null);
    const driver = new SimulatedR365BdDriver();
    driver.scrapeBankDepositsList = vi.fn().mockRejectedValue(new Error('grid timeout'));
    const result = await runUberR365BdScanGraph({ r365Driver: driver, sink: NOOP_SINK });
    expect(result.outcome).toBe('failed');
    expect(result.reasonCode).toBe('r365_bd_list_scrape_failed');
    expect(writeR365BdCache).not.toHaveBeenCalled();
  });
});
