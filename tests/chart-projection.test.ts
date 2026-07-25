// Projection chart geometry.
//
// Two visual jobs on one axis: what happened, and what we think will happen.
// They are the same entity so they keep the same hue and are separated by
// structure — solid versus dashed, a shaded band, a "now" divider. These tests
// assert that structure exists, because a projection drawn to look like an
// actual is the one failure mode that matters here.

import { describe, it, expect } from 'vitest';
import { projectionSvg, thinActuals, type ProjectionChartSpec } from '../src/agents/chart-render.js';

const spec = (over: Partial<ProjectionChartSpec> = {}): ProjectionChartSpec => ({
  title: 'revenue — next 7 days',
  subtitle: '28 days measured · projection medium confidence',
  actualLabels: Array.from({ length: 28 }, (_, i) => `Jul ${i + 1}`),
  actualValues: Array.from({ length: 28 }, (_, i) => 55000 + (i % 7) * 4000),
  projLabels: Array.from({ length: 7 }, (_, i) => `+${i + 1}`),
  projLow: Array.from({ length: 7 }, () => 50000),
  projMid: Array.from({ length: 7 }, () => 58000),
  projHigh: Array.from({ length: 7 }, () => 66000),
  valueFormat: 'currency',
  method: 'weekday seasonal',
  confidence: 'medium',
  ...over,
});

describe('thinActuals', () => {
  it('leaves a short history alone', () => {
    const r = thinActuals(['a', 'b'], [1, 2]);
    expect(r.values).toEqual([1, 2]);
  });

  it('keeps the most RECENT window when the history is long', () => {
    const labels = Array.from({ length: 100 }, (_, i) => `d${i}`);
    const values = Array.from({ length: 100 }, (_, i) => i);
    const r = thinActuals(labels, values, 45);
    expect(r.values).toHaveLength(45);
    expect(r.values[44]).toBe(99);          // the latest point survives
    expect(r.labels[44]).toBe('d99');
  });
});

describe('projectionSvg structure', () => {
  const svg = projectionSvg(spec());

  it('is a well-formed portrait SVG sized for a phone', () => {
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('width="1080"');
    expect(svg).toContain('height="1350"');
  });

  it('draws the projection DASHED and the actuals SOLID', () => {
    const dashed = svg.match(/stroke-dasharray="12 9"/g) ?? [];
    expect(dashed.length).toBe(1);                       // exactly the projection path
    // The actual path must exist and must not carry the projection dash.
    const paths = svg.match(/<path d="M[^"]+"[^/]*\/>/g) ?? [];
    expect(paths.length).toBe(2);                        // actual + projection
    expect(paths.filter(p => p.includes('stroke-dasharray="12 9"')).length).toBe(1);
  });

  it('shades the range as a band polygon', () => {
    expect(svg).toContain('<polygon');
    expect(svg).toContain('fill-opacity="0.13"');
  });

  it('marks where measurement stops and estimation starts', () => {
    expect(svg).toContain('>now<');
  });

  it('carries a legend, because two things are being shown', () => {
    expect(svg).toContain('>actual<');
    expect(svg).toContain('projected (range shaded)');
  });

  it('states the method and that this is NOT measured, in the image itself', () => {
    expect(svg).toContain('weekday seasonal');
    expect(svg).toContain('projection, not measured');
    expect(svg).toContain('medium confidence');
  });

  it('uses one hue for both series — colour follows the entity, not its status', () => {
    // Only the categorical slot-1 blue and ink/grid tokens may appear.
    const hues = new Set((svg.match(/#[0-9a-f]{6}/gi) ?? []).map(h => h.toLowerCase()));
    expect(hues.has('#2a78d6')).toBe(true);
    expect(hues.has('#eb6834')).toBe(false);   // no second series hue
  });

  it('escapes data-derived text so a label cannot break the document', () => {
    const s = projectionSvg(spec({ title: 'Sales & <script>alert(1)</script>' }));
    expect(s).toContain('&amp;');
    expect(s).not.toContain('<script>');
  });

  it('degrades to a bar chart rather than throwing on a degenerate series', () => {
    const s = projectionSvg(spec({ actualValues: [100], actualLabels: ['only'], projMid: [], projLow: [], projHigh: [], projLabels: [] }));
    expect(s.startsWith('<svg')).toBe(true);
  });
});
