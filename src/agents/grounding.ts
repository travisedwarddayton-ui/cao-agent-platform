// Universal grounding / anti-fabrication layer for the agent graph.
//
// Two independent checks, both content-agnostic so they work for EVERY agent:
//
//   1. checkNumericProvenance() — DETERMINISTIC. Every "business figure" in the
//      answer (%, $ amount, or a count with 1000+/commas) must be a value that
//      appears in the tool results, or a permitted arithmetic derivation of
//      them (sum / diff / ratio / share). Catches the "42% (31,702 units)"
//      class precisely, with no model call. This is the hard guarantee.
//
//   2. judgeFaithfulness() — LLM. Covers the non-numeric modes (invented
//      entities, statuses, dates; RAG snippets mischaracterized). Fails OPEN to
//      the deterministic result if it can't parse — numbers are never trusted
//      to the judge alone.
//
import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

export interface VerifyResult {
  ok: boolean;
  unsupported: string[];   // human-readable claims that failed grounding
}

// ─── numeric extraction ───────────────────────────────────────────────────────

// Collect every numeric value anywhere in the tool results (recursively).
function collectResultNumbers(results: any): number[] {
  const out: number[] = [];
  const walk = (v: any) => {
    if (v == null) return;
    if (typeof v === 'number' && isFinite(v)) { out.push(v); return; }
    if (typeof v === 'string') {
      // pull embedded numbers out of strings too (e.g. "20260717", "$5.00")
      const m = v.match(/-?\d[\d,]*\.?\d*/g);
      if (m) for (const s of m) { const n = Number(s.replace(/,/g, '')); if (isFinite(n)) out.push(n); }
      return;
    }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (typeof v === 'object') { for (const k of Object.keys(v)) walk(v[k]); }
  };
  walk(results);
  return out;
}

interface AnswerNum { raw: string; value: number; isPct: boolean; }

// Pull the fabrication-prone figures out of the answer: percentages, $ amounts,
// and counts that are 1000+ or comma-grouped. Small formatting integers ("15
// locations", "1." list markers) are deliberately ignored to avoid false flags.
function extractAnswerNumbers(text: string): AnswerNum[] {
  const out: AnswerNum[] = [];
  const seen = new Set<string>();
  // strip fenced chart blocks — their numbers are validated as part of prose
  const prose = text.replace(/```chart[\s\S]*?```/g, ' ');

  const push = (raw: string, value: number, isPct: boolean) => {
    if (!isFinite(value)) return;
    const key = `${value}:${isPct}`;
    if (seen.has(key)) return; seen.add(key);
    out.push({ raw, value, isPct });
  };

  // percentages
  for (const m of prose.matchAll(/(\d+(?:\.\d+)?)\s?%/g)) push(m[0], Number(m[1]), true);
  // $ amounts
  for (const m of prose.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)) push(m[0], Number(m[1].replace(/,/g, '')), false);
  // bare counts: comma-grouped, OR 4+ digit runs
  for (const m of prose.matchAll(/(?<![\w.$])(\d{1,3}(?:,\d{3})+|\d{4,})(?:\.\d+)?(?![\w%])/g)) {
    push(m[0], Number(m[1].replace(/,/g, '')), false);
  }
  return out;
}

// ─── deterministic provenance ─────────────────────────────────────────────────

function approxEq(a: number, b: number, isPct: boolean): boolean {
  if (isPct) return Math.abs(a - b) <= 0.75;                 // 42 vs 41.6 ok; 42 vs 14 not
  const tol = Math.max(1, Math.abs(b) * 0.01);              // 1% relative or 1 absolute
  return Math.abs(a - b) <= tol;
}

// Is `target` a grounding value or a permitted 1-2 operand derivation of them?
function isDerivable(target: number, isPct: boolean, ground: number[]): boolean {
  // direct membership (also covers rounding of a stored value)
  for (const g of ground) {
    if (approxEq(target, g, isPct)) return true;
    if (!isPct && approxEq(target, Math.round(g), false)) return true;
  }
  // pairwise derivations
  for (let i = 0; i < ground.length; i++) {
    for (let j = 0; j < ground.length; j++) {
      if (i === j) continue;
      const a = ground[i], b = ground[j];
      if (isPct) {
        if (b !== 0 && approxEq(target, (a / b) * 100, true)) return true;
        if (a + b !== 0 && approxEq(target, (a / (a + b)) * 100, true)) return true;
      } else {
        if (approxEq(target, a + b, false)) return true;
        if (approxEq(target, a - b, false)) return true;
      }
    }
  }
  return false;
}

export function checkNumericProvenance(answer: string, results: any): string[] {
  const ground = collectResultNumbers(results);
  if (ground.length === 0) {
    // No numeric data was retrieved — ANY business figure in the answer is ungrounded.
    return extractAnswerNumbers(answer).map(n => n.raw);
  }
  const bad: string[] = [];
  for (const n of extractAnswerNumbers(answer)) {
    // ignore plausible year/date literals that echo the range
    if (!n.isPct && n.value >= 20200000 && n.value <= 20301231) continue;
    if (!n.isPct && n.value >= 2020 && n.value <= 2030) continue;
    if (!isDerivable(n.value, n.isPct, ground)) bad.push(n.raw);
  }
  return bad;
}

// ─── LLM faithfulness judge (entities / statuses / RAG semantics) ─────────────

const JUDGE_SYS =
  'You are a STRICT fact-checker. You are given DATA (the ONLY permitted source of truth) and a DRAFT answer. ' +
  'List every factual claim in the DRAFT — a named entity, status, date, category, or statement about the business — ' +
  'that is NOT directly supported by the DATA. Do NOT list claims that ARE supported, and do NOT list generic advice, ' +
  'greetings, or offers to help. Output ONLY JSON: {"unsupported":["...", "..."]}. If everything checks out, return {"unsupported":[]}.';

export async function judgeFaithfulness(
  model: string, results: any, answer: string,
): Promise<string[] | null> {
  const data = JSON.stringify(results ?? []).slice(0, 8000);
  const prose = answer.replace(/```chart[\s\S]*?```/g, '[chart]').slice(0, 4000);
  try {
    const resp = await anthropic.messages.create({
      model, max_tokens: 400, temperature: 0,
      system: JUDGE_SYS,
      messages: [{ role: 'user', content: `DATA:\n${data}\n\nDRAFT:\n${prose}\n\nReturn the JSON.` }],
    });
    const text = resp.content.filter(b => b.type === 'text').map((b: any) => b.text).join('');
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const parsed = JSON.parse(m[0]);
    return Array.isArray(parsed?.unsupported) ? parsed.unsupported.map(String) : [];
  } catch (err: any) {
    console.warn(`[grounding] faithfulness judge failed: ${err.message}`);
    return null; // fail open to the deterministic numeric check
  }
}

// ─── combined ─────────────────────────────────────────────────────────────────

export async function verifyAnswer(
  model: string, results: any, answer: string, useJudge: boolean,
): Promise<VerifyResult> {
  const numericBad = checkNumericProvenance(answer, results);
  let entityBad: string[] = [];
  if (useJudge) {
    const judged = await judgeFaithfulness(model, results, answer);
    if (judged) entityBad = judged;
  }
  const unsupported = Array.from(new Set([...numericBad, ...entityBad]));
  return { ok: unsupported.length === 0, unsupported };
}
