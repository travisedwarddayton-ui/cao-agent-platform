// Local LLM provider — Qwen on the host 4090, via vLLM's OpenAI-compatible API.
//
// WHY THIS EXISTS
//   The agent graph was designed for a small local model from the start: one
//   deterministic PLAN call, one parallel gather, one tool-free SYNTHESIS call,
//   three model calls total regardless of how many tools are needed. That shape
//   fits a 24k context window, which a per-tool-turn loop never would. This
//   module is the missing half: the transport that actually talks to it.
//
// PROVIDER SELECTION IS BY MODEL ID
//   Anything that does not start with "claude" is treated as local. So pointing
//   a caller at the local model is a one-field change (`model: 'qwen3-30b'`) and
//   there is no second code path to keep in sync — see isLocalModel below.
//
// TWO HOST FACTS THIS HAS TO RESPECT
//   1. The 4090 serves chat OR embeddings, not both. The gpu-swap service owns
//      that switch, so we ask it for chat mode before spending a request rather
//      than eating a 503 mid-answer.
//   2. max_model_len is 24576 tokens. Tool results are truncated harder here
//      than on the Anthropic path, where a 1M window makes it a non-issue.

/** Base URL of the vLLM OpenAI-compatible API, as seen FROM THIS PROCESS. */
const BASE = process.env.LOCAL_LLM_BASE_URL || 'http://host.docker.internal:8000/v1';
/** gpu-swap service that owns chat-vs-embed residency on the 4090. */
const GPU_SWAP = process.env.GPU_SWAP_URL || 'http://host.docker.internal:8098';
/** Model id served by vLLM. */
export const LOCAL_MODEL = process.env.LOCAL_LLM_MODEL || 'qwen3-30b';

const REQUEST_TIMEOUT_MS = Number(process.env.LOCAL_LLM_TIMEOUT_MS || 120_000);
/** Per-tool-result cap. The Anthropic path allows 6000; the local window is 24k
 *  total, so six tools at 6000 chars would crowd out the question itself. */
export const LOCAL_MAX_RESULT_CHARS = Number(process.env.LOCAL_LLM_MAX_RESULT_CHARS || 2500);
/** Ceiling across ALL tool results in one prompt. */
export const LOCAL_MAX_DATA_CHARS = Number(process.env.LOCAL_LLM_MAX_DATA_CHARS || 9000);

/** True when this model id should be served by the local endpoint. */
export function isLocalModel(model: string | undefined): boolean {
  return !!model && !model.startsWith('claude');
}

export interface LocalMessage { role: 'system' | 'user' | 'assistant'; content: string }

/**
 * Ask gpu-swap to make chat resident. Best effort by design: if the service is
 * absent or slow we still attempt the completion, because a direct vLLM hit
 * succeeds whenever chat already happens to be resident.
 */
export async function ensureChatMode(): Promise<void> {
  try {
    const resp = await fetch(`${GPU_SWAP}/ensure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'chat' }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!resp.ok) console.warn(`[local-llm] gpu-swap /ensure returned ${resp.status}`);
  } catch (err: any) {
    console.warn(`[local-llm] gpu-swap unreachable (${err.message}) — trying vLLM anyway`);
  }
}

/**
 * Qwen instruct builds occasionally emit a reasoning block. Strip it so it never
 * reaches a user, and never counts as answer text for the grounding gate.
 */
export function stripReasoning(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\/?think>/gi, '')
    .trim();
}

/**
 * Render gathered tool results as plain text for the local model.
 *
 * The Anthropic path presents these as native tool_use/tool_result blocks; vLLM
 * has no equivalent, and synthesis runs with NO tools anyway (the graph forces a
 * text answer), so the blocks were only ever a container for the data. Flat text
 * carries the same information and costs fewer tokens.
 *
 * Truncation is explicit in the output — a silently cut JSON blob invites the
 * model to invent the rest, and a visible marker tells it the data is partial.
 */
/**
 * JSON.stringify replacer that flattens Neo4j's 64-bit integer wire shape.
 *
 * The driver returns integers as {low, high}. Serialised raw into the prompt, a
 * count of 3,417 arrives as {"low":3417,"high":0} and the model reports "between
 * 3,417 and 3,417 (low end of the range, no high end provided)" — it read the
 * field names as a range. The rest of the stack already coerces this via
 * toNumber(); the model-facing rendering was the one place that did not.
 */
function neo4jInts(_key: string, value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    const keys = Object.keys(v);
    if (keys.length === 2 && typeof v.low === 'number' && typeof v.high === 'number') {
      return v.high === 0 || v.high === -1 ? v.low : v.low + v.high * 4294967296;
    }
  }
  return value;
}

export function renderToolData(
  results: Array<{ name: string; input?: unknown; result?: unknown; error?: string }>,
  perResultCap = LOCAL_MAX_RESULT_CHARS,
  totalCap = LOCAL_MAX_DATA_CHARS,
): string {
  const parts: string[] = [];
  let used = 0;
  for (const r of results) {
    const payload = r.error ? `ERROR: ${r.error}` : JSON.stringify(r.result ?? null, neo4jInts);
    let body = payload.length > perResultCap
      ? `${payload.slice(0, perResultCap)}… [truncated, ${payload.length} chars total]`
      : payload;
    if (used + body.length > totalCap) {
      const room = Math.max(0, totalCap - used);
      if (room < 200) { parts.push(`[${r.name}: omitted, prompt budget exhausted]`); continue; }
      body = `${body.slice(0, room)}… [truncated, prompt budget]`;
    }
    used += body.length;
    parts.push(`### ${r.name}(${JSON.stringify(r.input ?? {})})\n${body}`);
  }
  return parts.join('\n\n');
}

/**
 * One non-streaming chat completion against the local model.
 * Throws on transport or HTTP failure so the caller can fall back or report.
 */
export async function localChat(opts: {
  model?: string;
  system: string;
  messages: LocalMessage[];
  maxTokens?: number;
  temperature?: number;
}): Promise<string> {
  const model = opts.model && isLocalModel(opts.model) ? opts.model : LOCAL_MODEL;
  await ensureChatMode();

  const body = {
    model,
    messages: [{ role: 'system', content: opts.system }, ...opts.messages],
    max_tokens: opts.maxTokens ?? 1024,
    temperature: opts.temperature ?? 0.2,
    stream: false,
  };

  const t0 = Date.now();
  const resp = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error(`local LLM ${resp.status}: ${detail.slice(0, 300)}`);
  }

  const json: any = await resp.json();
  const text = json?.choices?.[0]?.message?.content ?? '';
  const usage = json?.usage;
  console.log(`[local-llm] ${model} ${Date.now() - t0}ms in=${usage?.prompt_tokens ?? '?'} out=${usage?.completion_tokens ?? '?'}`);
  if (!text) throw new Error('local LLM returned an empty completion');
  return stripReasoning(text);
}

/** Is the local endpoint answering right now? Used by health surfaces. */
export async function localLlmHealth(): Promise<{ ok: boolean; model?: string; detail?: string }> {
  try {
    const resp = await fetch(`${BASE}/models`, { signal: AbortSignal.timeout(8000) });
    if (!resp.ok) return { ok: false, detail: `HTTP ${resp.status}` };
    const json: any = await resp.json();
    return { ok: true, model: json?.data?.[0]?.id };
  } catch (err: any) {
    return { ok: false, detail: err.message };
  }
}
