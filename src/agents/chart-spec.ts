// Chart spec derivation — tool result rows in, chart definition out.
//
// THE POINT: THE MODEL NEVER TOUCHES THE NUMBERS.
//   The web path asks the model to emit a ```chart JSON block, which means the
//   plotted values are model-authored and can drift from the data that was
//   actually retrieved. This module derives the chart from the tool result rows
//   instead, so a chart cannot show a number the warehouse did not return. The
//   model still writes the prose; it has no say in the geometry.
//
// SHAPE-DRIVEN, NOT TOOL-NAME-DRIVEN.
//   Every chartable tool here returns a flat array of row objects from Neo4j,
//   with keys coming from the Cypher `AS` aliases. Rather than hardcode a mapper
//   per tool (which breaks the moment a query gains a column), we find a label
//   key and a measure key by name preference and derive the form from what we
//   find. A new aggregate tool becomes chartable for free; anything we cannot
//   read yields null and the answer goes out as text.
//
// Form choice follows the data's job (see the dataviz form heuristic):
//   a date-like label is change-over-time  -> line
//   any other label is magnitude/identity  -> horizontal bar
//   one row is a headline, not a chart     -> null
// Doughnuts are deliberately absent: for comparing magnitudes a bar is read more
// accurately, and part-of-whole is rarely what these questions actually ask.

/** Row-key names that identify a category, in preference order. Taken from the
 *  real `AS` aliases in src/toast/schema.ts, not invented. */
const LABEL_KEYS = ['date', 'location', 'item', 'category', 'source', 'diningOption', 'name'] as const;

/** Row-key names that carry a measure, in preference order. Same source. */
const MEASURE_KEYS = [
  'revenue', 'totalRevenue', 'totalQty', 'qty', 'orders', 'totalOrders',
  'avgCheck', 'tips', 'totalTips', 'uniqueItems', 'count', 'total',
] as const;

/** Measures denominated in money, for axis and label formatting. */
const CURRENCY_KEYS = new Set(['revenue', 'totalRevenue', 'avgCheck', 'tips', 'totalTips', 'total']);

/** Human-readable measure names for titles. */
const MEASURE_LABELS: Record<string, string> = {
  revenue: 'Revenue', totalRevenue: 'Revenue', totalQty: 'Units sold', qty: 'Units sold',
  orders: 'Orders', totalOrders: 'Orders', avgCheck: 'Average check', tips: 'Tips',
  totalTips: 'Tips', uniqueItems: 'Unique items', count: 'Count', total: 'Total',
};

const LABEL_NOUNS: Record<string, string> = {
  date: 'day', location: 'location', item: 'item', category: 'category',
  source: 'order source', diningOption: 'dining option', name: 'name',
};

/** Bars beyond this fold into a single "Other" row — mobile legibility, and the
 *  categorical palette is a fixed 8 slots that is never cycled. */
export const MAX_BARS = 8;
/** Trend points beyond this are dropped from the head (keep the recent tail). */
export const MAX_POINTS = 31;

export interface ChartSpec {
  type: 'bar' | 'line';
  title: string;
  subtitle: string;
  labels: string[];
  values: number[];
  valueFormat: 'currency' | 'count';
  sourceTool: string;
  /** Categories folded into "Other", if any — surfaced so the chart can say so. */
  folded: number;
  rowCount: number;
}

/** Neo4j returns integers as {low, high}. Coerce anything numeric-ish, else NaN. */
export function toNumber(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  if (v && typeof v === 'object' && 'low' in (v as any) && typeof (v as any).low === 'number') {
    const { low, high } = v as { low: number; high: number };
    return high === 0 || high === -1 ? low : low + high * 4294967296;
  }
  return NaN;
}

/** Unwrap the row array out of the shapes the tools return. */
export function rowsOf(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  const r = result as any;
  for (const key of ['ranking', 'items', 'results', 'summary', 'rows', 'trend']) {
    if (Array.isArray(r?.[key])) return r[key];
  }
  return [];
}

/** 20260721, "20260721" or "2026-07-21" -> "Jul 21". Anything else passes through. */
export function formatDateLabel(raw: unknown): string {
  const s = String(typeof raw === 'object' && raw ? toNumber(raw) : raw ?? '');
  const m = s.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  if (!m) return s;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months[Number(m[2]) - 1];
  return month ? `${month} ${Number(m[3])}` : s;
}

export function formatValue(v: number, format: 'currency' | 'count'): string {
  if (format === 'currency') {
    if (Math.abs(v) >= 1000) return `$${Math.round(v).toLocaleString('en-US')}`;
    return `$${v.toFixed(2)}`;
  }
  return Math.round(v).toLocaleString('en-US');
}

function pickKey(row: Record<string, unknown>, candidates: readonly string[], numeric: boolean): string | null {
  for (const k of candidates) {
    if (!(k in row)) continue;
    const v = row[k];
    if (numeric) {
      if (Number.isFinite(toNumber(v))) return k;
      continue;
    }
    // A label may legitimately be numeric — businessDate comes back as the
    // integer 20260721, not a string. Matching is by key NAME against a fixed
    // allowlist, so accepting numbers here cannot swallow a measure column.
    if (typeof v === 'string' && v.trim() !== '') return k;
    if (typeof v === 'number' && Number.isFinite(v)) return k;
    if (v && typeof v === 'object' && Number.isFinite(toNumber(v))) return k;
  }
  return null;
}

/**
 * Derive a chart from ONE tool result. Returns null when the rows are not
 * chartable (no label/measure pair, or a single row, which is a headline number
 * rather than a comparison).
 */
export function specFromResult(toolName: string, result: unknown): ChartSpec | null {
  const rows = rowsOf(result).filter(r => r && typeof r === 'object');
  if (rows.length < 2) return null;

  const sample = rows[0];
  const labelKey = pickKey(sample, LABEL_KEYS, false);
  const measureKey = pickKey(sample, MEASURE_KEYS, true);
  if (!labelKey || !measureKey) return null;

  const isTrend = labelKey === 'date';
  const valueFormat: 'currency' | 'count' = CURRENCY_KEYS.has(measureKey) ? 'currency' : 'count';

  let points = rows
    .map(r => ({
      label: isTrend ? formatDateLabel(r[labelKey]) : String(r[labelKey] ?? '').trim(),
      value: toNumber(r[measureKey]),
    }))
    .filter(p => p.label && Number.isFinite(p.value));

  if (points.length < 2) return null;

  let folded = 0;
  if (isTrend) {
    // Chronological order is the message; keep the most recent window.
    if (points.length > MAX_POINTS) points = points.slice(-MAX_POINTS);
  } else {
    points.sort((a, b) => b.value - a.value);
    if (points.length > MAX_BARS) {
      const tail = points.slice(MAX_BARS - 1);
      folded = tail.length;
      points = [...points.slice(0, MAX_BARS - 1), {
        label: `Other (${folded})`,
        value: tail.reduce((s, p) => s + p.value, 0),
      }];
    }
  }

  const measureLabel = MEASURE_LABELS[measureKey] ?? measureKey;
  const noun = LABEL_NOUNS[labelKey] ?? labelKey;
  const total = points.reduce((s, p) => s + p.value, 0);

  return {
    type: isTrend ? 'line' : 'bar',
    title: isTrend ? `${measureLabel} by ${noun}` : `${measureLabel} by ${noun}`,
    subtitle: isTrend
      ? `${points.length} ${noun}s · total ${formatValue(total, valueFormat)}`
      : `${rows.length} ${noun}${rows.length === 1 ? '' : 's'} · total ${formatValue(total, valueFormat)}`,
    labels: points.map(p => p.label),
    values: points.map(p => p.value),
    valueFormat,
    sourceTool: toolName,
    folded,
    rowCount: rows.length,
  };
}

/** Remove ```chart fences. Shared so the graph and the channel agree exactly. */
export function stripChartFences(text: string): string {
  return text.replace(/```chart\s*[\s\S]*?```/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * A single row is a headline number, not a chart (see the form heuristic). Render
 * it as one grounded sentence so a one-day question still gets an answer.
 *
 * This exists because "How many sales today?" retrieved $59,508.70 correctly and
 * then returned NOTHING: the model replied with only a chart block, stripping it
 * left an empty string, and one row produces no chart spec — so there was no
 * statistics caption to fall back on either.
 */
export function headlineStat(
  results: Array<{ name: string; result?: unknown; error?: string }>,
): string | null {
  for (const r of results) {
    if (r.error) continue;
    const rows = rowsOf(r.result).filter(x => x && typeof x === 'object');
    if (rows.length !== 1) continue;
    const row = rows[0];
    const labelKey = LABEL_KEYS.find(k => k in row);
    const measureKey = MEASURE_KEYS.find(k => k in row && Number.isFinite(toNumber(row[k])));
    if (!measureKey) continue;
    const value = toNumber(row[measureKey]);
    const format: 'currency' | 'count' = CURRENCY_KEYS.has(measureKey) ? 'currency' : 'count';
    const measure = MEASURE_LABELS[measureKey] ?? measureKey;
    const label = labelKey
      ? (labelKey === 'date' ? formatDateLabel(row[labelKey]) : String(row[labelKey] ?? ''))
      : '';
    return label
      ? `${measure} on ${label}: ${formatValue(value, format)}`
      : `${measure}: ${formatValue(value, format)}`;
  }
  return null;
}

/**
 * Pick the chart for an answer from everything the graph gathered. First
 * chartable result wins, which follows the planner's own ordering — it puts the
 * tool that answers the question first.
 */
export function buildChartSpec(
  results: Array<{ name: string; result?: unknown; error?: string }>,
): ChartSpec | null {
  for (const r of results) {
    if (r.error) continue;
    const spec = specFromResult(r.name, r.result);
    if (spec) return spec;
  }
  return null;
}

/**
 * A statistical summary written from the SAME rows the chart is drawn from.
 *
 * Why this exists: the numeric grounding gate rejects any figure that is not
 * literally present in the tool results, which is correct for quoted values and
 * fatally wrong for computed ones — an average, a share, or a total is never in
 * the rows. Rather than refuse the answer (which is what the local path used to
 * do), we compute the statistics ourselves. Every number below is derived from
 * the retrieved data by arithmetic, so it is grounded by construction and needs
 * no model and no gate.
 */
export function statsCaption(spec: ChartSpec): string {
  const n = spec.values.length;
  const fmt = (v: number) => formatValue(v, spec.valueFormat);
  const total = spec.values.reduce((s, v) => s + v, 0);
  const mean = total / n;
  const sorted = [...spec.values].sort((a, b) => a - b);
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const maxI = spec.values.indexOf(Math.max(...spec.values));
  const minI = spec.values.indexOf(Math.min(...spec.values));

  const lines = [`${spec.title} — ${spec.subtitle}`];

  if (spec.type === 'line') {
    const first = spec.values[0];
    const last = spec.values[n - 1];
    const change = first !== 0 ? ((last - first) / Math.abs(first)) * 100 : 0;
    lines.push(
      `Average ${fmt(mean)} per ${spec.labels.length ? 'period' : 'day'} · median ${fmt(median)}`,
      `High ${spec.labels[maxI]} ${fmt(spec.values[maxI])} · low ${spec.labels[minI]} ${fmt(spec.values[minI])}`,
      `${spec.labels[0]} ${fmt(first)} → ${spec.labels[n - 1]} ${fmt(last)} (${change >= 0 ? '+' : ''}${change.toFixed(1)}%)`,
    );
  } else {
    const topShare = total > 0 ? (spec.values[maxI] / total) * 100 : 0;
    lines.push(
      `Top: ${spec.labels[maxI]} ${fmt(spec.values[maxI])} (${topShare.toFixed(1)}% of total)`,
      `Average ${fmt(mean)} · median ${fmt(median)}`,
      `Lowest shown: ${spec.labels[minI]} ${fmt(spec.values[minI])}`,
    );
  }
  return lines.join('\n');
}
