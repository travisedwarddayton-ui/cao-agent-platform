// LLM-driven extraction of regulatory items + deadlines from raw articles.
// One Haiku call per article — cheap, prompt-cached on the system header.
//
// We pass title + URL + a snippet (the fetcher feeds us up to ~4 KB of body
// text) and get back a structured JSON judgement: is this regulatory? what
// jurisdiction? what severity? are there deadlines hiding in the prose?

import Anthropic from '@anthropic-ai/sdk';
import type {
  ComplianceItemDoc,
  ComplianceJurisdiction,
  ComplianceSeverity,
  DeadlineEntry,
  DeadlineType,
} from './types.js';

const EXTRACTOR_MODEL = 'claude-haiku-4-5-20251001';
const MAX_SNIPPET_CHARS = 4000;
const MAX_OUTPUT_TOKENS = 800;

let _client: Anthropic | null = null;
function client(): Anthropic {
  if (!_client) _client = new Anthropic();
  return _client;
}

// System prompt is constant per process — sent with cache_control so every
// call after the first lands as a cache hit.
const SYSTEM_PROMPT = `You read articles and decide whether they are *regulatory* news relevant to a Puerto Rico sportsbook operator.

The operator is Winin Sportsbook (IGT PlaySports), licensed by the Puerto Rico Gaming Commission (Comisión de Juegos), subject to US federal anti-money-laundering rules (FinCEN — Bank Secrecy Act, Title 31), federal excise tax on wagers (26 USC §4401, IRS Form 730), and Puerto Rico tax rules administered by Hacienda.

You will receive: a source name, a URL, a title, and a content snippet.
You return a single JSON object with these fields:

{
  "isRegulatory": boolean,
  "jurisdiction": "PR" | "US" | "INDUSTRY" | "OTHER",
  "severity": "critical" | "high" | "medium" | "low" | "info",
  "summary": string,           // one paragraph, plain English, written FOR Carlos at Winin
  "topics": string[],          // 1-5 short topic tags (e.g. "AML", "SAR filing", "license renewal", "excise tax")
  "deadlines": [               // empty array if none
    { "dueDate": "YYYY-MM-DD", "type": "filing" | "renewal" | "rule_effective" | "comment_period" | "tax_payment" | "other", "label": "...", "severity": "critical"|"high"|"medium"|"low"|"info" }
  ],
  "actionableForWinin": boolean
}

Severity guide:
- "critical": enforcement action, license suspension, immediate filing required, deadline already overdue
- "high": new mandatory rule, deadline within 30 days, change to AML thresholds
- "medium": deadline 30-90 days out, proposed rule, comment period open
- "low": industry news, general guidance, deadline >90 days
- "info": tangential — keep but flag low priority

actionableForWinin: true when a PR-licensed sportsbook operator should take an action (file something, update a procedure, attend a hearing, change a system) — not just informational.

isRegulatory: false for pure sports/betting *industry* news (team news, betting line analysis, partnership announcements) that doesn't carry a regulatory or compliance angle.

Date extraction: only emit deadlines that are explicitly stated in the text. Do not infer deadlines from publication dates. Use ISO YYYY-MM-DD; if only month+year is given, use the first day of the month and label it ambiguously (e.g. "approximate — confirm with source").

Respond with raw JSON only — no prose, no code fences.`;

interface ExtractInput {
  sourceId: string;
  sourceName: string;
  jurisdiction: ComplianceJurisdiction;
  url: string;
  title: string;
  snippet: string;
  publishedAt: Date;
}

export type ExtractionResult = Pick<
  ComplianceItemDoc,
  'isRegulatory' | 'severity' | 'summary' | 'topics' | 'deadlines' | 'actionableForWinin'
> & {
  /** Jurisdiction can be re-classified by the LLM (an SBC article about a US-only rule is US, not INDUSTRY). */
  jurisdiction: ComplianceJurisdiction;
};

function safeSeverity(v: unknown): ComplianceSeverity {
  const s = String(v).toLowerCase();
  if (s === 'critical' || s === 'high' || s === 'medium' || s === 'low' || s === 'info') return s;
  return 'info';
}

function safeJurisdiction(v: unknown, fallback: ComplianceJurisdiction): ComplianceJurisdiction {
  const j = String(v).toUpperCase();
  if (j === 'PR' || j === 'US' || j === 'INDUSTRY' || j === 'OTHER') return j;
  return fallback;
}

function safeDeadlineType(v: unknown): DeadlineType {
  const t = String(v).toLowerCase();
  if (t === 'filing' || t === 'renewal' || t === 'rule_effective' || t === 'comment_period' || t === 'tax_payment' || t === 'other') return t;
  return 'other';
}

function parseDeadline(raw: any, fallbackSeverity: ComplianceSeverity): DeadlineEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = new Date(String(raw.dueDate));
  if (Number.isNaN(d.getTime())) return null;
  return {
    dueDate:  d,
    type:     safeDeadlineType(raw.type),
    label:    String(raw.label ?? '').slice(0, 240),
    severity: safeSeverity(raw.severity ?? fallbackSeverity),
  };
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
}

export async function extractItem(input: ExtractInput): Promise<ExtractionResult> {
  const snippet = input.snippet.slice(0, MAX_SNIPPET_CHARS);

  const userMessage = [
    `SOURCE: ${input.sourceName} (id=${input.sourceId}, default jurisdiction=${input.jurisdiction})`,
    `URL: ${input.url}`,
    `PUBLISHED: ${input.publishedAt.toISOString()}`,
    `TITLE: ${input.title}`,
    '',
    'CONTENT:',
    snippet || '(no body text available — judge from title + URL alone)',
  ].join('\n');

  const resp = await client().messages.create({
    model: EXTRACTOR_MODEL,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: userMessage }],
  });

  const textBlock = resp.content.find(b => b.type === 'text');
  const raw = textBlock && textBlock.type === 'text' ? textBlock.text : '';
  let parsed: any;
  try {
    parsed = JSON.parse(stripCodeFences(raw));
  } catch (err) {
    throw new Error(`Extractor returned non-JSON for ${input.url}: ${raw.slice(0, 200)}`);
  }

  const severity = safeSeverity(parsed.severity);
  const deadlines = Array.isArray(parsed.deadlines)
    ? parsed.deadlines.map((d: any) => parseDeadline(d, severity)).filter((d: any): d is DeadlineEntry => d !== null)
    : [];

  return {
    isRegulatory:        Boolean(parsed.isRegulatory),
    jurisdiction:        safeJurisdiction(parsed.jurisdiction, input.jurisdiction),
    severity,
    summary:             String(parsed.summary ?? '').slice(0, 1200),
    topics:              Array.isArray(parsed.topics) ? parsed.topics.map((t: any) => String(t).slice(0, 60)).slice(0, 5) : [],
    deadlines,
    actionableForWinin:  Boolean(parsed.actionableForWinin),
  };
}
