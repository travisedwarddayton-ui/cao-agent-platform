// R365 storage-state validation tests.
//
// Mongo-touching paths (saveR365StorageState, readR365StorageStateFromMongo)
// are integration concerns and not covered here. These tests pin the
// loader's validation logic + the domain sanity check.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the state store so loadR365StorageState doesn't try Mongo.
vi.mock('../src/reconciliation/uber-r365-state-store.js', () => ({
  readR365StorageStateFromMongo: vi.fn().mockResolvedValue(null),
}));

import {
  loadR365StorageState,
  R365StorageStateError,
} from '../src/reconciliation/r365-login.js';

const ORIG_ENV = { ...process.env };

beforeEach(() => {
  delete process.env.UBER_R365_STORAGE_STATE_JSON;
  delete process.env.UBER_R365_STORAGE_STATE_PATH;
});

afterEach(() => {
  process.env = { ...ORIG_ENV };
});

function makeState(opts: { cookies: any[] }) {
  return { cookies: opts.cookies };
}

describe('loadR365StorageState', () => {
  it('refuses with r365_storage_state_missing when no source is configured', async () => {
    await expect(loadR365StorageState()).rejects.toMatchObject({
      name:       'R365StorageStateError',
      reasonCode: 'r365_storage_state_missing',
    });
  });

  it('refuses with r365_storage_state_malformed when JSON is not parseable', async () => {
    process.env.UBER_R365_STORAGE_STATE_JSON = '{not valid';
    await expect(loadR365StorageState()).rejects.toMatchObject({
      reasonCode: 'r365_storage_state_malformed',
    });
  });

  it('refuses with r365_storage_state_malformed when cookies field is missing', async () => {
    process.env.UBER_R365_STORAGE_STATE_JSON = JSON.stringify({ origins: [] });
    await expect(loadR365StorageState()).rejects.toMatchObject({
      reasonCode: 'r365_storage_state_malformed',
    });
  });

  it('refuses with r365_storage_state_empty when cookies array is empty', async () => {
    process.env.UBER_R365_STORAGE_STATE_JSON = JSON.stringify(makeState({ cookies: [] }));
    await expect(loadR365StorageState()).rejects.toMatchObject({
      reasonCode: 'r365_storage_state_empty',
    });
  });

  it('refuses with r365_storage_state_wrong_domain when no restaurant365.com cookies', async () => {
    process.env.UBER_R365_STORAGE_STATE_JSON = JSON.stringify(makeState({
      cookies: [
        { name: 'foo', value: 'bar', domain: 'example.com', path: '/',
          expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' },
      ],
    }));
    await expect(loadR365StorageState()).rejects.toMatchObject({
      reasonCode: 'r365_storage_state_wrong_domain',
    });
  });

  it('accepts a valid R365 storage state', async () => {
    process.env.UBER_R365_STORAGE_STATE_JSON = JSON.stringify(makeState({
      cookies: [
        { name: 'r365-session', value: 'abc', domain: '.restaurant365.com', path: '/',
          expires: Math.floor(Date.now() / 1000) + 86400, httpOnly: true, secure: true, sameSite: 'Lax' },
        { name: 'csrf', value: 'xyz', domain: 'caobakerycafe.restaurant365.com', path: '/',
          expires: -1, httpOnly: false, secure: true, sameSite: 'Strict' },
      ],
    }));
    const state = await loadR365StorageState();
    expect(state.cookies).toHaveLength(2);
    expect(state.cookies.some(c => /restaurant365\.com$/.test(c.domain))).toBe(true);
  });

  it('R365StorageStateError exposes a reasonCode field', () => {
    const err = new R365StorageStateError('test_code', 'test message');
    expect(err.reasonCode).toBe('test_code');
    expect(err.message).toBe('test message');
  });
});
