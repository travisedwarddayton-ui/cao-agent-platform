// Warehouse limits, stated as facts rather than reasoned about.
//
// THE BUG THIS FILE EXISTS FOR: asked "what is our labor cost percentage?", the
// system correctly said it had no reliable figure, then explained why by citing
// "a DQ-02 failure in the cash-equation internal balance" and "DQ-12 OverShort
// distribution skew". Both are real test names from the data-quality tool, and
// neither has anything to do with labour. The model reached for the only
// explanatory material in front of it.
//
// The true reason — R365 stopped carrying labour on 2022-02-13 — was in the
// BUSINESS graph's fact sheet and nowhere else, so the same question got an
// invented rationale purely because it routed descriptive. A limit of the data is
// a property of the warehouse, so it has to reach whichever path answers.

import { describe, it, expect } from 'vitest';
import {
  dataLimits, dataLimitsBlock, LABOR_CUTOFF_ISO, HISTORY_START_ISO,
} from '../src/agents/data-limits.js';

const ids = (q: string, now?: Date) => dataLimits(q, now).map(l => l.id);
const NOW = new Date('2026-07-25T12:00:00Z');

describe('which limits a question triggers', () => {
  it('fires the labour limit on any labour wording', () => {
    for (const q of [
      'what is our labor cost percentage',
      'what is our labour percentage',
      'how much are we spending on payroll',
      'what are our wages running at',
      'what is our SPLH',
    ]) {
      expect(ids(q, NOW), q).toContain('labor');
    }
  });

  it('fires BOTH labour and margin on a profitability question', () => {
    // Answering "no COGS" alone implies labour is available, which it is not.
    // A margin question is missing two inputs and must say both.
    expect(ids('what is our profit margin', NOW)).toEqual(['labor', 'margin']);
    expect(ids('which location is most profitable', NOW)).toEqual(['labor', 'margin']);
    expect(ids('what is our EBITDA', NOW)).toEqual(['labor', 'margin']);
  });

  it('fires the history limit on a year the warehouse predates', () => {
    expect(ids('how many croquetas did we sell in 2019', NOW)).toContain('history');
    expect(ids('compare 2018 to now', NOW)).toContain('history');
  });

  it('does NOT fire on a year the warehouse covers', () => {
    expect(ids('how did 2024 go', NOW)).not.toContain('history');
    expect(ids('revenue in 2026', NOW)).not.toContain('history');
  });

  it('does not mistake a large number for a year', () => {
    // "2019 units" is a quantity. Only a bare four-digit year in range counts,
    // and a future year is not a history question either.
    expect(ids('we sold 2077 units', NOW)).not.toContain('history');
  });

  it('stays silent on an ordinary question — no prompt noise for the common case', () => {
    expect(dataLimits('what were sales last week', NOW)).toEqual([]);
    expect(dataLimitsBlock('top items this month', NOW)).toBe('');
  });
});

describe('what the model is told', () => {
  const block = dataLimitsBlock('what is our labor cost percentage', NOW);

  it('gives the DATE as the reason', () => {
    expect(block).toContain(LABOR_CUTOFF_ISO);
  });

  it('explicitly forbids the fabricated explanation that actually shipped', () => {
    expect(block).toMatch(/Do NOT attribute the gap to data-quality test failures/);
  });

  it('marks the limits as overriding whatever the tool results suggest', () => {
    expect(block).toMatch(/OVERRIDE anything the tool results seem to suggest/);
  });
});

describe('what the operator is told when we answer without a model', () => {
  it('carries a plain user-facing sentence for every limit', () => {
    for (const l of [...dataLimits('labor %', NOW), ...dataLimits('sales in 2019', NOW)]) {
      expect(l.userText.length).toBeGreaterThan(20);
      // The user-facing text must not carry model instructions.
      expect(l.userText).not.toMatch(/Do NOT|State this|CANNOT be computed\./);
    }
  });

  it('names the start date rather than only saying it could not be found', () => {
    const h = dataLimits('sales in 2019', NOW).find(l => l.id === 'history')!;
    expect(h.userText).toContain(HISTORY_START_ISO);
  });
});
