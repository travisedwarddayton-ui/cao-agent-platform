// Trivial sanity test — confirms vitest framework is hooked up correctly.
import { describe, it, expect } from 'vitest';

describe('vitest framework', () => {
  it('runs a passing test', () => {
    expect(1 + 1).toBe(2);
  });
});
