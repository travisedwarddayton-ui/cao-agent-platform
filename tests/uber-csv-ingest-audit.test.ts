// Tests for the hash normalization. We deliberately do NOT test the Mongo
// upsert path here — that's an integration concern. The audit collection's
// $setOnInsert + $inc semantics are stable Mongo primitives.

import { describe, it, expect } from 'vitest';
import { hashCsvContent } from '../src/reconciliation/uber-csv-ingest-audit.js';

describe('hashCsvContent', () => {
  it('produces a 64-char hex string', () => {
    const h = hashCsvContent('hello,world\n1,2\n');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is stable across CRLF vs LF line endings', () => {
    const lf   = 'a,b\nc,d\n';
    const crlf = 'a,b\r\nc,d\r\n';
    expect(hashCsvContent(lf)).toBe(hashCsvContent(crlf));
  });

  it('is stable across a leading BOM', () => {
    const plain = 'a,b\nc,d\n';
    const bom   = '﻿' + plain;
    expect(hashCsvContent(plain)).toBe(hashCsvContent(bom));
  });

  it('is stable across trailing whitespace', () => {
    const a = 'a,b\nc,d\n';
    const b = 'a,b\nc,d\n\n\n   ';
    expect(hashCsvContent(a)).toBe(hashCsvContent(b));
  });

  it('differs when any data byte changes', () => {
    expect(hashCsvContent('a,b\n1,2\n')).not.toBe(hashCsvContent('a,b\n1,3\n'));
  });
});
