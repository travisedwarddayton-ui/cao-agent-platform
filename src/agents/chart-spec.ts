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
  'revenue', 'totalRevenue', 'netSales', 'totalQty', 'qty', 'orders', 'totalOrders',
  'avgCheck', 'guestCount', 'laborPct', 'tips', 'totalTips', 'uniqueItems', 'count', 'total',
] as const;

/** Measures denominated in money, for axis and label formatting. */
const CURRENCY_KEYS = new Set(['revenue', 'totalRevenue', 'netSales', 'avgCheck', 'tips', 'totalTips', 'total']);

/** Measures denominated in percent. */
const PERCENT_KEYS = new Set(['laborPct']);

/**
 * Measures that are RATIOS. These may never be summed.
 *
 * A first cut charted average check per location and captioned it "15 locations ·
 * total $233.94 · Highest: Tampa $19.47 (8.3% of total)". Adding up seventeen
 * average checks produces a number that means nothing, and a share-of-total on a
 * ratio is worse than meaningless — it looks like a real statistic. A ratio also
 * cannot fold into an "Other" bucket, because that bucket is a sum.
 */
const RATIO_KEYS = new Set(['avgCheck', 'laborPct']);

/**
 * Questions that ask for the BOTTOM of a ranking rather than the top.
 *
 * Spanish is here because voice notes made it necessary. Asked "¿cuál sucursal
 * está por debajo de la mediana?" this matched nothing, so the chart folded away
 * the smallest locations and the answer named the wrong one. The operator group
 * is Miami-based and speaks Spanish; an English-only vocabulary silently
 * degrades every Spanish question to a top-N chart.
 */
const BOTTOM_WORDS = new RegExp([
  '\\bworst\\b', '\\bbottom\\b', '\\bweakest\\b', '\\blowest\\b', '\\bleast\\b',
  'underperform', 'struggling', '\\bslowest\\b', 'falling behind', '\\blagging\\b',
  // Spanish
  '\\bpeor(es)?\\b', 'por debajo', '\\bmenor(es)?\\b', 'más baj[ao]', 'mas baj[ao]',
  '\\bmenos\\b', 'rezagad', 'flojo',
].join('|'), 'i');

/**
 * Which END of the ranking the question is about.
 *
 * Bars are folded at MAX_BARS, so a descending sort hides the SMALLEST entities
 * and makes "which location is doing worst?" unanswerable from the chart — the
 * honest caption has to say the true lowest is inside the Other bucket. Sorting
 * ascending for a bottom-question shows exactly the entities that were asked
 * about and folds the ones that were not.
 */
export function wantsBottom(question: string): boolean {
  return BOTTOM_WORDS.test(question);
}

/** Human-readable measure names for titles. */
const MEASURE_LABELS: Record<string, string> = {
  revenue: 'Revenue', totalRevenue: 'Revenue', netSales: 'Net sales',
  totalQty: 'Units sold', qty: 'Units sold',
  orders: 'Orders', totalOrders: 'Orders', avgCheck: 'Average check',
  guestCount: 'Guests', laborPct: 'Labour %', tips: 'Tips',
  totalTips: 'Tips', uniqueItems: 'Unique items', count: 'Count', total: 'Total',
};

/**
 * Which measure the QUESTION is about, when a row carries several.
 *
 * A get_r365_window row holds net sales, guests, average check and labour % at
 * once. Shape alone cannot choose between them, so plotting the first key that
 * matches means "what is our average check?" gets a revenue chart — which is
 * what happened, alongside prose that never mentioned average check either.
 * Naming a metric in the question is unambiguous evidence of which one to plot,
 * and reading it costs no model call.
 */
export function measureHint(question: string): string | null {
  const q = question.toLowerCase();
  if (/average check|avg check|average ticket|avg ticket|ticket size|per guest|per head|per customer|spend per|ticket promedio|cuenta promedio|gasto por/.test(q)) return 'avgCheck';
  if (/labou?r ?%|labou?r percent|labou?r cost|costo de mano de obra|n[oó]mina/.test(q)) return 'laborPct';
  if (/\bguests?\b|\bcustomers?\b|\bcovers\b|\btraffic\b|footfall|how many people|\bclientes?\b|\bcomensales\b/.test(q)) return 'guestCount';
  if (/\btips?\b|gratuit|\bpropinas?\b/.test(q)) return 'totalTips';
  if (/\bunits?\b|\bquantity\b|\bqty\b|\bunidades\b|\bcantidad\b/.test(q)) return 'totalQty';
  return null;
}

const LABEL_NOUNS: Record<string, string> = {
  date: 'day', location: 'location', item: 'item', category: 'category',
  source: 'order source', diningOption: 'dining option', name: 'name',
};

/** Bars beyond this fold into a single "Other" row — mobile legibility, and the
 *  categorical palette is a fixed 8 slots that is never cycled. */
export const MAX_BARS = 8;
/** Trend points beyond this are dropped from the head (keep the recent tail). */
export const MAX_POINTS = 31;

export type ValueFormat = 'currency' | 'count' | 'percent';

export interface ChartSpec {
  type: 'bar' | 'line';
  title: string;
  subtitle: string;
  labels: string[];
  values: number[];
  valueFormat: ValueFormat;
  sourceTool: string;
  /** Categories folded into "Other", if any — surfaced so the chart can say so. */
  folded: number;
  /**
   * Index of the synthetic "Other (n)" bar, or null when nothing was folded.
   *
   * This is not cosmetic. Asked "which location is doing worst?", the caption
   * read "Top: Other (8) $857,377" — presenting the remainder bucket as if it
   * were the leading location. "Other" is an artifact of fitting 17 locations
   * into 8 bars; it is not an entity and can never be the best or worst of
   * anything. Every superlative below must skip it.
   */
  foldedIndex: number | null;
  /**
   * Which end of the ranking was hidden. 'bottom' means the smallest entities
   * are not individually shown (a top-N chart), 'top' means the largest are not
   * (a bottom-N chart, drawn for a "which is worst" question). Null when nothing
   * was hidden and both ends are answerable.
   */
  foldedEnd: 'top' | 'bottom' | null;
  /** True when the measure is a ratio, which may never be summed or shared out. */
  isRatio: boolean;
  /**
   * The chain-wide figure for this measure, when the tool returned one.
   *
   * THE AVERAGE OF AVERAGES IS NOT THE AVERAGE. Meaning the per-location mean of
   * average check came out at $16.76 while the true guest-weighted figure is
   * $15.08 — a 11% error, presented as the answer to "what is our average
   * check?". A ratio can only be aggregated with its own denominator, which the
   * chart rows do not carry, so the correctly-weighted value has to come from
   * the tool's own roll-up or not be stated at all.
   */
  chainTotal: number | null;
  rowCount: number;
}

/** The chain-wide roll-up a tool returned alongside its rows, if any. */
export function totalsOf(result: unknown): Record<string, unknown> | null {
  const t = (result as any)?.totals;
  return t && typeof t === 'object' && !Array.isArray(t) ? t : null;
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

export function formatValue(v: number, format: ValueFormat): string {
  if (format === 'currency') {
    if (Math.abs(v) >= 1000) return `$${Math.round(v).toLocaleString('en-US')}`;
    return `$${v.toFixed(2)}`;
  }
  if (format === 'percent') return `${v.toFixed(1)}%`;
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
export function specFromResult(
  toolName: string, result: unknown, preferred?: string | null, bottom = false,
): ChartSpec | null {
  const rows = rowsOf(result).filter(r => r && typeof r === 'object');
  if (rows.length < 2) return null;

  const sample = rows[0];
  const labelKey = pickKey(sample, LABEL_KEYS, false);
  // A measure the question named outranks the default preference order, but only
  // when the rows actually carry it — a hint is evidence, never an override.
  const candidates = preferred && preferred in sample
    ? [preferred, ...MEASURE_KEYS.filter(k => k !== preferred)]
    : MEASURE_KEYS;
  const measureKey = pickKey(sample, candidates, true);
  if (!labelKey || !measureKey) return null;

  const isTrend = labelKey === 'date';
  const valueFormat: ValueFormat = PERCENT_KEYS.has(measureKey) ? 'percent'
    : CURRENCY_KEYS.has(measureKey) ? 'currency' : 'count';

  let points = rows
    .map(r => ({
      label: isTrend ? formatDateLabel(r[labelKey]) : String(r[labelKey] ?? '').trim(),
      value: toNumber(r[measureKey]),
    }))
    .filter(p => p.label && Number.isFinite(p.value));

  if (points.length < 2) return null;

  // A measure that is entirely zero is a DARK FEED, not a finding. Charting it
  // produced "Labour % by location — total 0.0% · Highest: Coral Way 0.0%",
  // which reads as a measurement of a business with no labour cost. An absent
  // column must fall through to prose, where the reason can be stated.
  if (!points.some(p => p.value !== 0)) return null;

  const isRatio = RATIO_KEYS.has(measureKey);

  let folded = 0;
  let foldedIndex: number | null = null;
  let foldedEnd: 'top' | 'bottom' | null = null;
  if (isTrend) {
    // Chronological order is the message; keep the most recent window.
    if (points.length > MAX_POINTS) points = points.slice(-MAX_POINTS);
  } else {
    // A "which is worst" question is answered by the bottom of the ranking, so
    // that is the end that must survive the fold.
    points.sort((a, b) => (bottom ? a.value - b.value : b.value - a.value));
    if (points.length > MAX_BARS) {
      const tail = points.slice(isRatio ? MAX_BARS : MAX_BARS - 1);
      folded = tail.length;
      foldedEnd = bottom ? 'top' : 'bottom';
      if (isRatio) {
        // Ratios cannot be summed, so the remainder is TRUNCATED rather than
        // folded into a bucket. foldedIndex stays null: there is no Other bar.
        points = points.slice(0, MAX_BARS);
      } else {
        points = [...points.slice(0, MAX_BARS - 1), {
          label: `Other (${folded})`,
          value: tail.reduce((s, p) => s + p.value, 0),
        }];
        foldedIndex = points.length - 1;
      }
    }
  }

  const measureLabel = MEASURE_LABELS[measureKey] ?? measureKey;
  const noun = LABEL_NOUNS[labelKey] ?? labelKey;
  const total = points.reduce((s, p) => s + p.value, 0);
  const shown = `${rows.length} ${noun}${rows.length === 1 ? '' : 's'}`;
  // The weighted roll-up, when the tool provides one. The subtitle is baked into
  // the PNG that goes to the phone, so it must not carry the unweighted mean
  // while the caption beside it carries the correct figure.
  const chainRaw = toNumber(totalsOf(result)?.[measureKey]);
  const chain = Number.isFinite(chainRaw) && chainRaw !== 0 ? chainRaw : null;

  return {
    type: isTrend ? 'line' : 'bar',
    title: `${measureLabel} by ${noun}`,
    // A ratio gets its mean, never its sum.
    subtitle: isRatio
      ? `${shown} · ${chain !== null
          ? `chain-wide ${formatValue(chain, valueFormat)}`
          : `unweighted mean ${formatValue(total / points.length, valueFormat)}`}`
      : isTrend
        ? `${points.length} ${noun}s · total ${formatValue(total, valueFormat)}`
        : `${shown} · total ${formatValue(total, valueFormat)}`,
    labels: points.map(p => p.label),
    values: points.map(p => p.value),
    valueFormat,
    sourceTool: toolName,
    folded,
    foldedIndex,
    foldedEnd,
    isRatio,
    chainTotal: chain,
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
    // A zero is almost never a measurement here — it is a source that has not
    // landed yet. "Today's net sales are $0" was stated as fact for a day that
    // had actually taken $60,001; the R365 feed simply lags Toast by a day.
    // Reporting the emptiness is right; reporting a zero is not.
    if (value === 0) continue;
    const format: ValueFormat = PERCENT_KEYS.has(measureKey) ? 'percent'
      : CURRENCY_KEYS.has(measureKey) ? 'currency' : 'count';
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
  question?: string,
): ChartSpec | null {
  const preferred = question ? measureHint(question) : null;
  const bottom = question ? wantsBottom(question) : false;
  for (const r of results) {
    if (r.error) continue;
    const spec = specFromResult(r.name, r.result, preferred, bottom);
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
export interface Extremes {
  highLabel: string;
  highValue: number;
  lowLabel: string;
  lowValue: number;
  /** Real entities considered — the folded "Other" bucket is never one of them. */
  n: number;
  /**
   * FALSE when the SMALLEST entities were hidden by the fold. Saying "lowest:
   * Tampa" when eight smaller locations were folded away is a wrong answer, not
   * a rounded one. True on a bottom-N chart, where the small end is exactly what
   * survived.
   */
  lowestIsReliable: boolean;
  /** FALSE when the LARGEST entities were hidden — the case on a bottom-N chart. */
  highestIsReliable: boolean;
  foldedCount: number;
  foldedValue: number;
}

/** Highest and lowest REAL entity in a spec, with the folded bucket excluded. */
export function chartExtremes(spec: ChartSpec): Extremes | null {
  const idx = spec.values.map((_, i) => i).filter(i => i !== spec.foldedIndex);
  if (!idx.length) return null;
  let hi = idx[0], lo = idx[0];
  for (const i of idx) {
    if (spec.values[i] > spec.values[hi]) hi = i;
    if (spec.values[i] < spec.values[lo]) lo = i;
  }
  return {
    highLabel: spec.labels[hi], highValue: spec.values[hi],
    lowLabel: spec.labels[lo],  lowValue: spec.values[lo],
    n: idx.length,
    lowestIsReliable: spec.foldedEnd !== 'bottom',
    highestIsReliable: spec.foldedEnd !== 'top',
    foldedCount: spec.folded,
    foldedValue: spec.foldedIndex === null ? 0 : spec.values[spec.foldedIndex],
  };
}

/** How the hidden categories were handled, phrased for a reader. */
function hiddenNote(spec: ChartSpec, e: Extremes): string {
  const end = spec.foldedEnd === 'top' ? 'larger' : 'smaller';
  return spec.foldedIndex === null
    ? `${e.foldedCount} ${end} not shown.`
    : `${e.foldedCount} ${end} grouped as "Other" (${formatValue(e.foldedValue, spec.valueFormat)} combined).`;
}

export function statsCaption(spec: ChartSpec): string {
  const n = spec.values.length;
  const fmt = (v: number) => formatValue(v, spec.valueFormat);
  const total = spec.values.reduce((s, v) => s + v, 0);
  const mean = total / n;
  const sorted = [...spec.values].sort((a, b) => a - b);
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;

  const lines = [`${spec.title} — ${spec.subtitle}`];

  if (spec.type === 'line') {
    const maxI = spec.values.indexOf(Math.max(...spec.values));
    const minI = spec.values.indexOf(Math.min(...spec.values));
    const first = spec.values[0];
    const last = spec.values[n - 1];
    const change = first !== 0 ? ((last - first) / Math.abs(first)) * 100 : 0;
    lines.push(
      `Average ${fmt(mean)} per ${spec.labels.length ? 'period' : 'day'} · median ${fmt(median)}`,
      `High ${spec.labels[maxI]} ${fmt(spec.values[maxI])} · low ${spec.labels[minI]} ${fmt(spec.values[minI])}`,
      `${spec.labels[0]} ${fmt(first)} → ${spec.labels[n - 1]} ${fmt(last)} (${change >= 0 ? '+' : ''}${change.toFixed(1)}%)`,
    );
  } else {
    const e = chartExtremes(spec);
    if (!e) return lines.join('\n');
    // Averages exclude the folded bucket too: it is a sum of many entities, so
    // averaging it alongside singles understates the mean of the real ones.
    const realValues = spec.values.filter((_, i) => i !== spec.foldedIndex);
    const realTotal = realValues.reduce((s, v) => s + v, 0);
    const realMean = realTotal / realValues.length;
    const rs = [...realValues].sort((a, b) => a - b);
    const realMedian = rs.length % 2 ? rs[(rs.length - 1) / 2] : (rs[rs.length / 2 - 1] + rs[rs.length / 2]) / 2;

    // Share-of-total is only meaningful when the values ADD UP. On a ratio it is
    // a real-looking number that means nothing, so it is simply omitted.
    const share = spec.isRatio || total <= 0 ? '' : ` (${((e.highValue / total) * 100).toFixed(1)}% of total)`;

    const high = e.highestIsReliable
      ? `Highest: ${e.highLabel} ${fmt(e.highValue)}${share}`
      : `Highest of the ${e.n} shown: ${e.highLabel} ${fmt(e.highValue)}`;
    const low = e.lowestIsReliable
      ? `Lowest: ${e.lowLabel} ${fmt(e.lowValue)}`
      : `Lowest of the ${e.n} shown: ${e.lowLabel} ${fmt(e.lowValue)}`;
    // A "which is worst" chart leads with the worst. Opening with the highest
    // buries the answer under the thing that was not asked about.
    const bottomChart = spec.foldedEnd === 'top';

    // The chain figure, correctly weighted, is the answer to a company-level
    // question — and it must be visibly distinguished from the mean of the
    // per-location values, which is a different and usually wrong number.
    // For a ratio the subtitle (line 1) already carries the weighted figure, so
    // repeating it here would print the same number twice in four lines.
    if (spec.chainTotal !== null && !spec.isRatio) {
      lines.push(`Chain-wide total: ${fmt(spec.chainTotal)}`);
    }
    lines.push(
      ...(bottomChart ? [low] : [high]),
      spec.isRatio
        ? `Unweighted mean of ${e.n} shown ${fmt(realMean)} · median ${fmt(realMedian)}`
        : `Average ${fmt(realMean)} · median ${fmt(realMedian)} across ${e.n} shown`,
      ...(bottomChart ? [high] : [low]),
    );
    if (spec.folded) {
      const missing = e.lowestIsReliable ? 'highest' : 'lowest';
      lines.push(`${hiddenNote(spec, e)} The true ${missing} is among them and is not identified here.`);
    }
  }
  return lines.join('\n');
}

/**
 * The computed facts, phrased for a MODEL rather than for a reader.
 *
 * Fed into synthesis BEFORE the model writes, which is the point. Previously the
 * caption was computed after the answer and stacked on top of it, so the two were
 * produced independently and could disagree — asked which location was doing
 * worst, the caption said one name and the prose said another, in the same
 * message. Facts the model must not contradict have to arrive before it writes,
 * not after.
 */
export function computedFactsBlock(spec: ChartSpec): string {
  const fmt = (v: number) => formatValue(v, spec.valueFormat);
  const lines = ['COMPUTED FACTS (arithmetic over the retrieved rows — AUTHORITATIVE, never contradict or recompute these):'];
  if (spec.type === 'line') {
    const total = spec.values.reduce((s, v) => s + v, 0);
    lines.push(
      `- ${spec.labels.length} periods, total ${fmt(total)}, average ${fmt(total / spec.values.length)} per period`,
      `- first ${spec.labels[0]} ${fmt(spec.values[0])} → last ${spec.labels[spec.labels.length - 1]} ${fmt(spec.values[spec.values.length - 1])}`,
    );
  } else {
    const e = chartExtremes(spec);
    if (e) {
      const noun = spec.sourceTool.includes('location') ? 'location' : 'entity';
      lines.push(e.highestIsReliable
        ? `- the HIGHEST ${noun} is ${e.highLabel} at ${fmt(e.highValue)}. If asked which is best or top, this is the answer.`
        : `- the highest of the ${e.n} SHOWN is ${e.highLabel} at ${fmt(e.highValue)}, but ${e.foldedCount} larger ones are not listed. You CANNOT name the best performer — do not name one.`);
      lines.push(e.lowestIsReliable
        ? `- the LOWEST ${noun} is ${e.lowLabel} at ${fmt(e.lowValue)}. If asked which is worst, this is the answer — name it.`
        : `- the lowest of the ${e.n} SHOWN is ${e.lowLabel} at ${fmt(e.lowValue)}, but ${e.foldedCount} smaller ones are not listed. You CANNOT name the worst performer — do not name one.`);
      if (spec.foldedIndex !== null) {
        lines.push('- "Other" is a grouping artifact, not an entity. Never name it as a best, worst or top performer.');
      }
      if (spec.isRatio) {
        lines.push('- this measure is a RATIO. Never add these values together and never state one as a share of a total; both are meaningless for a ratio.');
      }
      if (spec.chainTotal !== null) {
        lines.push(spec.isRatio
          ? `- the CHAIN-WIDE figure is ${fmt(spec.chainTotal)}, correctly weighted across every location. If the question asks about the business as a whole, THIS is the answer — not the average of the per-location values above, which is a different and wrong number.`
          : `- the CHAIN-WIDE total is ${fmt(spec.chainTotal)}. Use this for a company-level question.`);
      }
    }
  }
  return lines.join('\n');
}
