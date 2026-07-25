// Chart renderer — ChartSpec to a mobile PNG, no browser involved.
//
// Hand-written SVG rasterised by sharp (librsvg), which measured at 6ms in the
// container versus ~500ms to launch headless Chromium. It also means no chart
// library and no CDN: the render is fully offline and deterministic, which
// matters because this runs inside the reply path.
//
// SIZED FOR A PHONE, NOT A DASHBOARD
//   1080x1350 portrait is WhatsApp's preferred aspect, so the image fills the
//   bubble without the recipient pinching to zoom. Type is ~2.5x dashboard sizes.
//   Bars are horizontal: category names on this data ("Bird Road", "Croqueta de
//   Jamon") are long, and horizontal bars give them a full line each instead of
//   rotating them 45 degrees.
//
// COLOR
//   Palette values are the validated dataviz reference instance (light surface
//   #fcfcfb). The validator flags slots 3/4/5 as under 3:1 against that surface,
//   which obligates relief: every mark here carries a visible direct label, so
//   identity never rests on hue alone. Text uses ink tokens, never a series
//   color. One series means no legend — the title names the measure.

import type { ChartSpec } from './chart-spec.js';
import { formatValue } from './chart-spec.js';

const W = 1080;
const H = 1350;

// ── validated palette (dataviz reference, light surface) ──────────────────────
const SURFACE = '#fcfcfb';
const INK = '#1a1a19';
const INK_MUTED = '#6b6b68';
const GRID = '#e6e6e3';
const SERIES_1 = '#2a78d6';   // categorical slot 1
const SERIES_FOLDED = '#9ea3a8'; // "Other" is not an entity — deliberately neutral

const FONT = "'Liberation Sans','DejaVu Sans','Helvetica Neue',Arial,sans-serif";

/** SVG text is XML: escape before interpolating any data-derived string. */
export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** Trim a label to fit its lane. Rough advance-width estimate is enough here. */
export function fit(label: string, maxPx: number, fontPx: number): string {
  const perChar = fontPx * 0.55;
  const max = Math.floor(maxPx / perChar);
  return label.length <= max ? label : `${label.slice(0, Math.max(1, max - 1))}…`;
}

/**
 * Round up to the next 1/1.2/1.5/2/2.5/3/4/5/10 x power of ten.
 *
 * A plain power-of-ten ceiling sends 10,854 to 20,000, which squashes the series
 * into the bottom third of the frame and wastes most of a phone screen. These
 * steps keep the axis close to the data while still landing on a round number.
 */
function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  const norm = v / mag;
  for (const step of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (norm <= step) return step * mag;
  }
  return 10 * mag;
}

/** Axis ticks never show cents — "$0.00" on a gridline is noise. */
function formatAxis(v: number, format: 'currency' | 'count'): string {
  if (format !== 'currency') return Math.round(v).toLocaleString('en-US');
  return `$${Math.round(v).toLocaleString('en-US')}`;
}

function header(spec: ChartSpec): string {
  return `
  <text x="64" y="96" font-family="${FONT}" font-size="52" font-weight="700" fill="${INK}">${esc(spec.title)}</text>
  <text x="64" y="146" font-family="${FONT}" font-size="30" fill="${INK_MUTED}">${esc(spec.subtitle)}</text>`;
}

function footer(spec: ChartSpec): string {
  const note = spec.folded
    ? `${spec.sourceTool} · ${spec.folded} smaller grouped as Other`
    : spec.sourceTool;
  return `
  <line x1="64" y1="${H - 92}" x2="${W - 64}" y2="${H - 92}" stroke="${GRID}" stroke-width="2"/>
  <text x="64" y="${H - 50}" font-family="${FONT}" font-size="26" fill="${INK_MUTED}">CAO · ${esc(note)}</text>`;
}

/** Horizontal bars: one lane per category, name above, value at the bar end. */
function barSvg(spec: ChartSpec): string {
  const top = 210;
  const bottom = H - 130;
  const left = 64;
  const right = W - 64;
  const lanes = spec.labels.length;
  const lane = Math.min(140, (bottom - top) / lanes);
  const barH = Math.max(28, Math.min(56, lane * 0.42));
  const max = niceCeil(Math.max(...spec.values, 0));
  const trackW = right - left;

  const marks = spec.labels.map((label, i) => {
    const y = top + i * lane;
    const v = spec.values[i];
    const w = max > 0 ? Math.max(6, (v / max) * trackW) : 6;
    const isFolded = label.startsWith('Other (');
    const fill = isFolded ? SERIES_FOLDED : SERIES_1;
    const valueText = formatValue(v, spec.valueFormat);
    // Value sits inside the bar when there is room, otherwise just outside it.
    const inside = w > 260;
    const vx = inside ? left + w - 20 : left + w + 20;
    const anchor = inside ? 'end' : 'start';
    const vFill = inside ? SURFACE : INK;
    return `
    <text x="${left}" y="${y + 30}" font-family="${FONT}" font-size="32" fill="${INK}">${esc(fit(label, trackW - 40, 32))}</text>
    <rect x="${left}" y="${y + 46}" width="${w}" height="${barH}" rx="4" fill="${fill}"/>
    <text x="${vx}" y="${y + 46 + barH / 2 + 12}" text-anchor="${anchor}" font-family="${FONT}" font-size="34" font-weight="700" fill="${vFill}">${esc(valueText)}</text>`;
  }).join('');

  return `${header(spec)}
  <line x1="${left}" y1="${top + 30}" x2="${left}" y2="${bottom}" stroke="${GRID}" stroke-width="2"/>
  ${marks}
  ${footer(spec)}`;
}

/** Line: 2px stroke, markers only where they carry information. */
function lineSvg(spec: ChartSpec): string {
  const top = 230;
  const bottom = H - 190;
  const left = 110;
  const right = W - 80;
  const n = spec.values.length;
  const max = niceCeil(Math.max(...spec.values, 0));
  const stepX = n > 1 ? (right - left) / (n - 1) : 0;
  const y = (v: number) => bottom - (max > 0 ? (v / max) * (bottom - top) : 0);
  const x = (i: number) => left + i * stepX;

  // Recessive gridlines with axis values in ink, not series color.
  const ticks = [0, 0.5, 1].map(f => {
    const val = max * f;
    const yy = y(val);
    return `
    <line x1="${left}" y1="${yy}" x2="${right}" y2="${yy}" stroke="${GRID}" stroke-width="2"/>
    <text x="${left - 16}" y="${yy + 10}" text-anchor="end" font-family="${FONT}" font-size="26" fill="${INK_MUTED}">${esc(formatAxis(val, spec.valueFormat))}</text>`;
  }).join('');

  const path = spec.values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');

  // Label the first, last and peak points only — never a number on every point.
  const peak = spec.values.indexOf(Math.max(...spec.values));
  const marked = Array.from(new Set([0, peak, n - 1]));
  const markers = marked.map(i => {
    const above = y(spec.values[i]) > top + 60;
    return `
    <circle cx="${x(i).toFixed(1)}" cy="${y(spec.values[i]).toFixed(1)}" r="9" fill="${SERIES_1}" stroke="${SURFACE}" stroke-width="2"/>
    <text x="${x(i).toFixed(1)}" y="${(y(spec.values[i]) + (above ? -26 : 44)).toFixed(1)}" text-anchor="middle" font-family="${FONT}" font-size="30" font-weight="700" fill="${INK}">${esc(formatValue(spec.values[i], spec.valueFormat))}</text>`;
  }).join('');

  // x labels thinned to at most 6, and the final label is only drawn if it has
  // room — forcing it unconditionally is what produced "Jul 24Jul 25".
  const every = Math.max(1, Math.ceil(n / 6));
  const MIN_LABEL_GAP = 150;
  const drawn: number[] = [];
  for (let i = 0; i < n; i++) {
    const isCandidate = i % every === 0 || i === n - 1;
    if (!isCandidate) continue;
    const lastX = drawn.length ? x(drawn[drawn.length - 1]) : -Infinity;
    if (x(i) - lastX < MIN_LABEL_GAP) {
      // Prefer the endpoint over an interior tick when they clash.
      if (i === n - 1) drawn.pop(); else continue;
    }
    drawn.push(i);
  }
  const xLabels = drawn.map(i =>
    `<text x="${x(i).toFixed(1)}" y="${bottom + 52}" text-anchor="middle" font-family="${FONT}" font-size="27" fill="${INK_MUTED}">${esc(spec.labels[i])}</text>`
  ).join('');

  return `${header(spec)}
  ${ticks}
  <path d="${path}" fill="none" stroke="${SERIES_1}" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>
  ${markers}
  ${xLabels}
  ${footer(spec)}`;
}

/** The SVG document. Exported so tests can assert on geometry without sharp. */
export function chartSvg(spec: ChartSpec): string {
  const body = spec.type === 'line' ? lineSvg(spec) : barSvg(spec);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="${SURFACE}"/>
  ${body}
</svg>`;
}

/**
 * Rasterise to PNG. Returns null on any failure — a chart must never be able to
 * swallow an answer, so every caller treats null as "send the text alone".
 */
export async function renderChartPng(spec: ChartSpec): Promise<Buffer | null> {
  try {
    const sharp = (await import('sharp')).default;
    const t0 = Date.now();
    const png = await sharp(Buffer.from(chartSvg(spec)), { density: 144 }).png({ compressionLevel: 9 }).toBuffer();
    console.log(`[chart] ${spec.type} "${spec.title}" ${spec.labels.length} marks -> ${png.length}B in ${Date.now() - t0}ms`);
    return png;
  } catch (err: any) {
    console.warn(`[chart] render failed (sending text only): ${err.message}`);
    return null;
  }
}
