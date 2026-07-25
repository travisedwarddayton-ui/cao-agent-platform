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

import type { ChartSpec, ValueFormat } from './chart-spec.js';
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
export function formatAxis(v: number, format: ValueFormat): string {
  if (format === 'percent') return `${Math.round(v)}%`;
  if (format !== 'currency') return Math.round(v).toLocaleString('en-US');
  return `$${Math.round(v).toLocaleString('en-US')}`;
}

function header(spec: ChartSpec): string {
  return `
  <text x="64" y="96" font-family="${FONT}" font-size="52" font-weight="700" fill="${INK}">${esc(spec.title)}</text>
  <text x="64" y="146" font-family="${FONT}" font-size="30" fill="${INK_MUTED}">${esc(spec.subtitle)}</text>`;
}

function footer(spec: ChartSpec): string {
  const end = spec.foldedEnd === 'top' ? 'larger' : 'smaller';
  const note = !spec.folded ? spec.sourceTool
    // A ratio is truncated rather than summed into an Other bar, so the footer
    // must not claim a grouping that is not on the chart.
    : spec.foldedIndex === null ? `${spec.sourceTool} · ${spec.folded} ${end} not shown`
    : `${spec.sourceTool} · ${spec.folded} ${end} grouped as Other`;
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
  // Centre the block vertically. A four-bar chart at a fixed top edge leaves two
  // thirds of a phone screen empty and reads as a rendering fault.
  const blockTop = top + Math.max(0, ((bottom - top) - lane * lanes) / 2);
  const max = niceCeil(Math.max(...spec.values, 0));
  const trackW = right - left;

  const marks = spec.labels.map((label, i) => {
    const y = blockTop + i * lane;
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
  <line x1="${left}" y1="${blockTop + 30}" x2="${left}" y2="${Math.min(bottom, blockTop + lane * lanes)}" stroke="${GRID}" stroke-width="2"/>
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

// ─── projection chart ─────────────────────────────────────────────────────────
//
// Actuals and a forecast on one axis. Two visual jobs to keep separate: what
// happened, and what we think will happen. They are the SAME entity, so they
// keep the same hue (colour follows the entity, never its status) and are
// distinguished by structure instead — solid versus dashed, plus a shaded band
// for the range and a divider at "now". Two series means a legend is present.

export interface ProjectionChartSpec {
  title: string;
  subtitle: string;
  actualLabels: string[];
  actualValues: number[];
  projLabels: string[];
  projLow: number[];
  projMid: number[];
  projHigh: number[];
  valueFormat: ValueFormat;
  /** Shown in the footer so the method is never separated from the picture. */
  method: string;
  confidence: string;
}

/** Keep the plot readable: thin long actual histories, never the projection. */
export function thinActuals(labels: string[], values: number[], max = 45): { labels: string[]; values: number[] } {
  if (values.length <= max) return { labels, values };
  const start = values.length - max;
  return { labels: labels.slice(start), values: values.slice(start) };
}

export function projectionSvg(spec: ProjectionChartSpec): string {
  const { labels: aL, values: aV } = thinActuals(spec.actualLabels, spec.actualValues);
  const pMid = spec.projMid, pLow = spec.projLow, pHigh = spec.projHigh;
  const nA = aV.length, nP = pMid.length, n = nA + nP;
  if (n < 2) return chartSvg({
    type: 'bar', title: spec.title, subtitle: spec.subtitle, labels: aL, values: aV,
    valueFormat: spec.valueFormat, sourceTool: spec.method, folded: 0, foldedIndex: null, foldedEnd: null, isRatio: false, chainTotal: null, rowCount: nA,
  });

  const top = 250, bottom = H - 250, left = 130, right = W - 70;
  const max = niceCeil(Math.max(...aV, ...pHigh, 0));
  const stepX = (right - left) / (n - 1);
  const x = (i: number) => left + i * stepX;
  const y = (v: number) => bottom - (max > 0 ? (v / max) * (bottom - top) : 0);

  const ticks = [0, 0.5, 1].map(f => {
    const val = max * f, yy = y(val);
    return `
    <line x1="${left}" y1="${yy}" x2="${right}" y2="${yy}" stroke="${GRID}" stroke-width="2"/>
    <text x="${left - 16}" y="${yy + 10}" text-anchor="end" font-family="${FONT}" font-size="26" fill="${INK_MUTED}">${esc(formatAxis(val, spec.valueFormat))}</text>`;
  }).join('');

  const actualPath = aV.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');

  // The projection starts at the last actual so the eye reads one continuous
  // story rather than two disconnected lines.
  const joinX = x(nA - 1), joinY = y(aV[nA - 1]);
  const projPath = [`M${joinX.toFixed(1)},${joinY.toFixed(1)}`]
    .concat(pMid.map((v, i) => `L${x(nA + i).toFixed(1)},${y(v).toFixed(1)}`)).join(' ');

  // Band polygon: highs left-to-right, then lows right-to-left.
  const bandPts = [
    `${joinX.toFixed(1)},${joinY.toFixed(1)}`,
    ...pHigh.map((v, i) => `${x(nA + i).toFixed(1)},${y(v).toFixed(1)}`),
    ...pLow.map((v, i) => `${x(n - 1 - i).toFixed(1)},${y(pLow[nP - 1 - i]).toFixed(1)}`),
  ].join(' ');

  const dividerX = joinX;
  const lastMid = pMid[nP - 1];
  const labelAbove = y(lastMid) > top + 80;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="${SURFACE}"/>
  <text x="64" y="96" font-family="${FONT}" font-size="52" font-weight="700" fill="${INK}">${esc(spec.title)}</text>
  <text x="64" y="146" font-family="${FONT}" font-size="30" fill="${INK_MUTED}">${esc(spec.subtitle)}</text>

  <g font-family="${FONT}" font-size="27" fill="${INK_MUTED}">
    <line x1="64" y1="188" x2="124" y2="188" stroke="${SERIES_1}" stroke-width="4"/>
    <text x="136" y="197">actual</text>
    <line x1="250" y1="188" x2="310" y2="188" stroke="${SERIES_1}" stroke-width="4" stroke-dasharray="10 8"/>
    <text x="322" y="197">projected (range shaded)</text>
  </g>

  ${ticks}
  <polygon points="${bandPts}" fill="${SERIES_1}" fill-opacity="0.13"/>
  <line x1="${dividerX.toFixed(1)}" y1="${top}" x2="${dividerX.toFixed(1)}" y2="${bottom}" stroke="${INK_MUTED}" stroke-width="2" stroke-dasharray="6 6"/>
  <text x="${(dividerX + 12).toFixed(1)}" y="${top - 12}" font-family="${FONT}" font-size="26" fill="${INK_MUTED}">now</text>

  <path d="${actualPath}" fill="none" stroke="${SERIES_1}" stroke-width="4" stroke-linejoin="round" stroke-linecap="round"/>
  <path d="${projPath}" fill="none" stroke="${SERIES_1}" stroke-width="4" stroke-dasharray="12 9" stroke-linejoin="round" stroke-linecap="round"/>

  <circle cx="${joinX.toFixed(1)}" cy="${joinY.toFixed(1)}" r="9" fill="${SERIES_1}" stroke="${SURFACE}" stroke-width="2"/>
  <circle cx="${x(n - 1).toFixed(1)}" cy="${y(lastMid).toFixed(1)}" r="9" fill="${SERIES_1}" stroke="${SURFACE}" stroke-width="2"/>
  <text x="${x(n - 1).toFixed(1)}" y="${(y(lastMid) + (labelAbove ? -28 : 46)).toFixed(1)}" text-anchor="end" font-family="${FONT}" font-size="30" font-weight="700" fill="${INK}">${esc(formatValue(lastMid, spec.valueFormat))}</text>

  <text x="${left}" y="${bottom + 52}" font-family="${FONT}" font-size="27" fill="${INK_MUTED}">${esc(aL[0] ?? '')}</text>
  <text x="${dividerX.toFixed(1)}" y="${bottom + 52}" text-anchor="middle" font-family="${FONT}" font-size="27" fill="${INK_MUTED}">${esc(aL[nA - 1] ?? '')}</text>
  <text x="${right}" y="${bottom + 52}" text-anchor="end" font-family="${FONT}" font-size="27" fill="${INK_MUTED}">${esc(spec.projLabels[nP - 1] ?? '')}</text>

  <line x1="64" y1="${H - 92}" x2="${W - 64}" y2="${H - 92}" stroke="${GRID}" stroke-width="2"/>
  <text x="64" y="${H - 50}" font-family="${FONT}" font-size="26" fill="${INK_MUTED}">CAO · ${esc(spec.method)} · ${esc(spec.confidence)} confidence · projection, not measured</text>
</svg>`;
}

/** Rasterise a projection chart. Null on any failure — never blocks an answer. */
export async function renderProjectionPng(spec: ProjectionChartSpec): Promise<Buffer | null> {
  try {
    const sharp = (await import('sharp')).default;
    const t0 = Date.now();
    const png = await sharp(Buffer.from(projectionSvg(spec)), { density: 144 }).png({ compressionLevel: 9 }).toBuffer();
    console.log(`[chart] projection "${spec.title}" ${spec.actualValues.length}+${spec.projMid.length} pts -> ${png.length}B in ${Date.now() - t0}ms`);
    return png;
  } catch (err: any) {
    console.warn(`[chart] projection render failed (sending text only): ${err.message}`);
    return null;
  }
}
