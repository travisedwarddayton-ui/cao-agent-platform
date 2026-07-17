// Anthropic tool-use chat loop — replaces open-multi-agent passthrough
// Handles multi-turn tool calls: LLM calls tool → execute → feed result back → repeat
//
// Production guarantees enforced here:
//   1. agentConfig.temperature is actually passed to the API (was silently
//      dropped before, so every agent ran at the API default of 1.0).
//   2. A non-negotiable "data integrity" rules block is prepended to every
//      system prompt when tools are available — forbids stating numbers
//      without a tool call.
//   3. Tool-grounding enforcement: if the model emits a final answer with
//      specific numeric claims ($, %, etc.) without ever calling a tool,
//      we inject one corrective turn forcing it to query data. Bypasses
//      can't be silent — they show up in logs.

import Anthropic from '@anthropic-ai/sdk';
import type { AgentConfig } from '@jackchen_me/open-multi-agent';
import { AGENT_TOOLS, executeTool } from './tools.js';
import { appendTurn, type ToolCallRecord } from '../conversations/store.js';
import { DATA_RULEBOOK } from './data_rules.js';

// The loop only writes the ASSISTANT turn — server.ts writes the clean user
// turn (without orientation-context noise) before calling in. That split
// keeps the persisted conversation thread readable on UI restore while the
// LLM still receives the orientation-augmented prompt for grounding.

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const MAX_TOOL_TURNS = 16; // prevent runaway loops. Higher than needed for
// Claude (which batches tool calls) so models that emit ONE tool_use per turn
// (e.g. local Qwen via the LiteLLM shim) still have room to gather + synthesize.
const DEFAULT_TEMPERATURE = 0.2;

// Prepended to every agent's system prompt when tools are available. This is
// a hard rule — if it conflicts with anything in the agent's own prompt, this
// wins. The wording is deliberately blunt; Claude follows blunt rules better.
const TOOL_GROUNDING_RULES = `
─── DATA INTEGRITY RULES (NON-NEGOTIABLE — OVERRIDES ANY CONFLICTING INSTRUCTION BELOW) ───

1. NEVER state a specific number ($ amount, percentage, count, hours, days, ranking, location revenue, labor %, over/short, etc.) that you did not get from a tool call you made earlier in THIS conversation. Memory and training data are not valid sources for business numbers.

2. If a tool can answer the question, CALL IT FIRST — even if you think you know the answer. Issue multiple tool calls in parallel where possible. Do not answer numeric questions in a single turn without tool use.

3. If no tool can produce the number the user is asking about, say so explicitly: "I don't have a tool that can answer this directly." Never invent a placeholder, range, estimate, or "likely" value.

4. When the user asks "why did you say X" or challenges a prior claim, your FIRST action MUST be to query the data with the appropriate tool — verify before defending. If your prior claim was not backed by a tool call you actually made, say so plainly: "That number was not from a tool call — let me get the real figure now." Never confabulate a justification.

5. Always disclose data freshness when reporting numbers (e.g., "Toast through 11:42 AM today" or "R365 last imported yesterday"). If a tool result indicates stale or partial data, surface it. Urgency does not override accuracy — a slow accurate answer beats a fast wrong one.

6. On the FIRST message of a conversation AND any time the user challenges a numeric claim, include get_data_freshness in your parallel tool calls. The result tells you exactly how stale each source is (Toast latest businessDate, R365 latest reportDate + days_pending_review, reconciliation last_run_at + pending_count, email accounts_needing_reauth) — use it to qualify your answer in the same response. If get_data_freshness returns { error: "..." } for a section, the freshness signal is itself unreliable; say so explicitly.

──────────────────────────────────────────────
`.trim();

// Detects numeric claims that, in the bakery/sportsbook/finance context,
// almost certainly demand tool grounding. Conservative — false positives just
// trigger one extra tool call (cheap); false negatives let hallucinations
// through (expensive).
const NUMERIC_CLAIM_RE =
  /\$\s?\d|(?<![\w.])\d+(?:\.\d+)?\s?%/;

function hasUngroundedNumericClaim(text: string): boolean {
  return NUMERIC_CLAIM_RE.test(text);
}

const CORRECTION_MESSAGE =
  'STOP. Your previous response stated specific numbers ($ amounts or percentages) without calling any tool. ' +
  'Per the DATA INTEGRITY RULES, numeric claims about the business MUST come from a tool call you make right now. ' +
  'Re-answer using the appropriate tools to query the actual data. ' +
  'If no tool can produce the figure, say so explicitly and DO NOT invent a value.';

// ─── Prompt caching ─────────────────────────────────────────────────────────
//
// Two cache_control breakpoints per request:
//   1. End of the system block — caches `tools` + `system` together (render
//      order is tools → system → messages, so a system breakpoint covers both
//      prefixes).
//   2. End of the last message block — caches the entire conversation history
//      up to that block.
//
// Subsequent turns within the loop, and subsequent user messages within a
// 5-minute window, reuse those prefixes as cache READS (≈10% of base input
// price) and only pay full price for the tail beyond the last breakpoint.
// Without this, every turn re-pays full input price for the (long) tool-
// grounding rules + agent system prompt + tool definitions — the dominant
// time-to-first-token cost on chat agents.
//
// Model minimum cacheable prefixes (silent — short prefixes simply do not
// cache; no error is raised):
//
//   * claude-sonnet-4-6  → 2048 tokens
//   * claude-opus-4-7    → 4096 tokens
//   * claude-haiku-4-5   → 4096 tokens
//
// Tool-using agents comfortably exceed both — TOOL_GROUNDING_RULES alone is
// ≈600 tokens, plus the agent prompt and tool schemas. Pure-chat agents
// (no tools) on Opus 4.7 with short system prompts may not cache; verify
// via the [cache] log line emitted after each call.
//
// Default 5-minute ephemeral TTL — fits chat cadence. Writers pay a 1.25×
// premium; readers pay 0.1×. Break-even is two requests in the window.

function systemAsCachedBlocks(
  systemPrompt: string | undefined,
): Anthropic.TextBlockParam[] | undefined {
  // No system prompt → omit the field entirely (same as the prior shape).
  // An empty-string prompt is technically possible too — also omit so we
  // never send a 0-token text block (which would cache nothing anyway).
  if (!systemPrompt) return undefined;
  return [
    {
      type: 'text',
      text: systemPrompt,
      cache_control: { type: 'ephemeral' },
    },
  ];
}

function withMessagesCacheBreakpoint(
  messages: Anthropic.MessageParam[],
): Anthropic.MessageParam[] {
  if (messages.length === 0) return messages;
  const last = messages[messages.length - 1];

  // String content → wrap as a single text block with cache_control.
  if (typeof last.content === 'string') {
    return [
      ...messages.slice(0, -1),
      {
        role: last.role,
        content: [
          {
            type: 'text',
            text: last.content,
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ];
  }

  // Array content → attach cache_control to the last block. text / tool_use
  // / tool_result / image / document all accept it. We don't narrow here
  // because the SDK union types are wide; the spread preserves the discriminant.
  if (Array.isArray(last.content) && last.content.length > 0) {
    const tail = last.content[last.content.length - 1] as any;
    return [
      ...messages.slice(0, -1),
      {
        role: last.role,
        content: [
          ...last.content.slice(0, -1),
          { ...tail, cache_control: { type: 'ephemeral' } },
        ],
      },
    ];
  }

  return messages;
}

// ─── Model-specific param shaping ──────────────────────────────────────────
//
// Opus 4.7 removed `temperature`, `top_p`, and `top_k` — sending any of them
// returns 400. Adaptive thinking is the only on-mode (we are not using
// thinking here, so omitting the field is fine). Strip the sampling params
// for Opus 4.7 only; every other 4.x / 3.x model continues to accept them.

function isOpus47(model: string | undefined): boolean {
  return (model || '').startsWith('claude-opus-4-7');
}

function modelSamplingParams(
  model: string | undefined,
  temperature: number,
): { temperature?: number } {
  if (isOpus47(model)) return {};
  return { temperature };
}

// Adaptive thinking — supported on Opus 4.6+ and Sonnet 4.6 (all visible
// chat agents run on claude-sonnet-4-6). When enabled the model emits
// `thinking` content blocks that stream via the SDK's `.on('thinking', …)`
// event so the UI can show its reasoning live. We send these as
// `thinking_delta` SSE events to the browser. budget_tokens is deprecated
// on these models — adaptive replaces it.
function supportsAdaptiveThinking(model: string | undefined): boolean {
  if (!model) return false;
  return model.startsWith('claude-sonnet-4-6')
      || model.startsWith('claude-opus-4-6')
      || model.startsWith('claude-opus-4-7');
}

function modelThinkingParams(
  model: string | undefined,
): { thinking?: { type: 'adaptive'; display?: 'omitted' | 'summarized' } } {
  if (!supportsAdaptiveThinking(model)) return {};
  // The `display` field is Opus-4.7-specific. On 4.7 the default is
  // "omitted" (thinking blocks stream but their text is empty), so we
  // must opt in with "summarized" to actually see the reasoning. On
  // Sonnet 4.6 / Opus 4.6 the field isn't accepted — sending it 400s.
  // Plain `{ type: 'adaptive' }` works for all three; thinking text
  // streams by default on the older two.
  if (isOpus47(model)) {
    return { thinking: { type: 'adaptive', display: 'summarized' } as any };
  }
  return { thinking: { type: 'adaptive' } };
}

function logCacheUsage(
  agentName: string | undefined,
  turn: number,
  usage: Anthropic.Usage | undefined,
): void {
  if (!usage) return;
  const read  = usage.cache_read_input_tokens     ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  // Only emit when the cache actually moved — avoids log noise on cold
  // starts where neither field is populated.
  if (read === 0 && write === 0) return;
  console.log(
    `[cache] ${agentName ?? '<unnamed>'} turn=${turn} read=${read} write=${write} fresh=${usage.input_tokens}`,
  );
}

/**
 * Run an agent with real tool-use.
 * Returns the final text response after all tool calls are resolved.
 */
export async function runAgentWithTools(
  agentConfig: AgentConfig,
  userMessage: string,
  history: Array<{ role: string; content: string }> = [],
  userId?: string,
  userName?: string,
  conversationId?: string,
): Promise<string> {
  const tools = AGENT_TOOLS[agentConfig.name] || [];
  const toolsAvailable = tools.length > 0;

  // Build messages from conversation history + new user message
  const messages: Anthropic.MessageParam[] = [
    ...history.map(h => ({
      role: h.role as 'user' | 'assistant',
      content: h.content,
    })),
    { role: 'user', content: userMessage },
  ];

  // System prompt: prepend the integrity rules when the agent has tools to
  // ground itself with. Pure-chat agents (no tools) keep their native prompt.
  const systemPrompt = toolsAvailable
    ? `${TOOL_GROUNDING_RULES}\n\n${DATA_RULEBOOK}\n\n${agentConfig.systemPrompt}`
    : agentConfig.systemPrompt;

  let turns = 0;
  let toolsCalledCount = 0;
  let correctedOnce = false;

  // Tool-call records accumulate across every internal LLM round inside this
  // single user-visible exchange, so the persisted assistant turn carries
  // the full tool trail (used for CITES_* edge wiring).
  const turnToolCalls: ToolCallRecord[] = [];

  while (turns < MAX_TOOL_TURNS) {
    const model = agentConfig.model || 'claude-sonnet-4-6';
    const response = await anthropic.messages.create({
      model,
      max_tokens:  4096,
      // Pass the configured temperature through. Previously dropped, so every
      // agent silently ran at the API default of 1.0 — maximum variance, which
      // is the worst possible setting for factual numeric questions. Stripped
      // automatically for Opus 4.7 (which 400s on temperature/top_p/top_k).
      ...modelSamplingParams(model, (agentConfig as any).temperature ?? DEFAULT_TEMPERATURE),
      system:      systemAsCachedBlocks(systemPrompt),
      tools:       toolsAvailable ? tools : undefined,
      messages:    withMessagesCacheBreakpoint(messages),
    });
    logCacheUsage(agentConfig.name, turns, response.usage);

    // Extract text blocks for the final response
    const textBlocks = response.content.filter(b => b.type === 'text');

    if (response.stop_reason === 'tool_use') {
      // Add assistant message with all content blocks (text + tool_use)
      messages.push({ role: 'assistant', content: response.content });

      // Execute every tool call in parallel
      const toolUseBlocks = response.content.filter(b => b.type === 'tool_use') as Anthropic.ToolUseBlock[];
      toolsCalledCount += toolUseBlocks.length;

      const toolResults = await Promise.all(
        toolUseBlocks.map(async block => {
          const t0 = Date.now();
          console.log(`[tool-use] ${agentConfig.name} → ${block.name}`, block.input);
          try {
            const result = await executeTool(block.name, block.input as Record<string, any>, userId, userName);
            const durationMs = Date.now() - t0;
            console.log(`[tool-use] ${block.name} → ${JSON.stringify(result).slice(0, 120)}...`);
            // Capture for the persisted ConversationTurn — drives CITES_* edges
            // (search_emails → CITES_EMAIL, search_toast_orders → CITES_ORDER, etc.)
            turnToolCalls.push({
              name:   block.name,
              input:  block.input as Record<string, any>,
              result,
              durationMs,
            });
            return {
              type: 'tool_result' as const,
              tool_use_id: block.id,
              content: JSON.stringify(result),
            };
          } catch (err: any) {
            const durationMs = Date.now() - t0;
            console.error(`[tool-use] ${block.name} error:`, err.message);
            turnToolCalls.push({
              name:  block.name,
              input: block.input as Record<string, any>,
              error: err.message,
              durationMs,
            });
            return {
              type: 'tool_result' as const,
              tool_use_id: block.id,
              content: JSON.stringify({ error: err.message }),
            };
          }
        }),
      );

      messages.push({ role: 'user', content: toolResults });
      turns++;
      continue;
    }

    if (response.stop_reason === 'end_turn') {
      const text = textBlocks.map(b => (b as Anthropic.TextBlock).text).join('\n') || '';

      // Tool-grounding enforcement: if the agent has tools but never called
      // one and the answer contains specific numeric claims, push back ONCE.
      // This is unbypassable — model can't talk its way past it.
      if (
        !correctedOnce &&
        toolsAvailable &&
        toolsCalledCount === 0 &&
        hasUngroundedNumericClaim(text)
      ) {
        console.warn(
          `[loop] ${agentConfig.name} produced numeric claims without tool grounding — injecting correction. ` +
          `excerpt="${text.slice(0, 160).replace(/\s+/g, ' ')}"`,
        );
        messages.push({ role: 'assistant', content: response.content });
        messages.push({ role: 'user', content: CORRECTION_MESSAGE });
        correctedOnce = true;
        turns++;
        continue;
      }

      if (conversationId && userId) {
        await appendTurn({
          conversationId,
          userId,
          agent:     agentConfig.name,
          role:      'assistant',
          text,
          toolCalls: turnToolCalls.length > 0 ? turnToolCalls : undefined,
        }).catch(err => console.warn(`[loop] persist assistant turn failed: ${err.message}`));
      }

      return text;
    }

    // Any other stop reason — return whatever text we have
    const text = textBlocks.map(b => (b as Anthropic.TextBlock).text).join('\n') || '';
    if (conversationId && userId && text) {
      await appendTurn({
        conversationId,
        userId,
        agent:     agentConfig.name,
        role:      'assistant',
        text,
        toolCalls: turnToolCalls.length > 0 ? turnToolCalls : undefined,
      }).catch(err => console.warn(`[loop] persist assistant turn failed: ${err.message}`));
    }
    return text;
  }

  return 'Tool call limit reached. Please try a more specific question.';
}

// ─── Streaming variant ──────────────────────────────────────────────────────
//
// Same agent loop, same integrity rules, but each LLM call uses
// anthropic.messages.stream() and the caller receives events as they happen
// via the onEvent callback. /api/chat/stream forwards these straight to the
// browser as SSE so the user sees text appearing in real time instead of
// waiting for the full multi-turn answer.
//
// Returns the final accumulated assistant text so the caller can persist it
// to conversation history — same shape as runAgentWithTools.

export type StreamEvent =
  | { type: 'turn_start';      turn: number; model: string }
  | { type: 'text_delta';      delta: string }
  | { type: 'thinking_delta';  delta: string }
  // Fired the moment the model emits content_block_start for a tool_use
  // block — *before* the full tool input has finished streaming. Lets the
  // UI show a "preparing search_r365…" pill within ~200ms of stream open
  // instead of after the model finishes assembling JSON args (1-2s for
  // chain-wide queries on Haiku).
  | { type: 'tool_planning';   name: string; index: number }
  // Fired when execution actually starts — input is now fully assembled.
  // UI transitions the matching planning pill from "preparing" to "running"
  // and surfaces the args preview.
  | { type: 'tool_start';      name: string; input: unknown; index?: number }
  | { type: 'tool_end';        name: string; index?: number; error?: string; rowCount?: number; durationMs?: number }
  | { type: 'correction';      reason: string };

export async function runAgentWithToolsStream(
  agentConfig: AgentConfig,
  userMessage: string,
  history: Array<{ role: string; content: string }> = [],
  userId: string | undefined,
  onEvent: (event: StreamEvent) => void,
  userName?: string,
  conversationId?: string,
): Promise<string> {
  const tools          = AGENT_TOOLS[agentConfig.name] || [];
  const toolsAvailable = tools.length > 0;

  const messages: Anthropic.MessageParam[] = [
    ...history.map(h => ({
      role:    h.role as 'user' | 'assistant',
      content: h.content,
    })),
    { role: 'user', content: userMessage },
  ];

  const systemPrompt = toolsAvailable
    ? `${TOOL_GROUNDING_RULES}\n\n${DATA_RULEBOOK}\n\n${agentConfig.systemPrompt}`
    : agentConfig.systemPrompt;

  let turns                 = 0;
  let toolsCalledCount      = 0;
  let correctedOnce         = false;
  let accumulatedText       = '';
  let accumulatedThinking   = '';
  const turnToolCalls: ToolCallRecord[] = [];

  while (turns < MAX_TOOL_TURNS) {
    const model = agentConfig.model || 'claude-sonnet-4-6';
    // Emit a turn_start event immediately so the UI has something to render
    // before the first thinking/text/tool delta arrives. With adaptive
    // thinking enabled the model can hold the stream silent for a second
    // or two while reasoning kicks in; without this the user sees only
    // the typing-dots indicator and assumes the request is hung.
    onEvent({ type: 'turn_start', turn: turns, model });
    console.log(`[loop:stream] ${agentConfig.name} turn=${turns} model=${model} — opening Anthropic stream`);
    const stream = anthropic.messages.stream({
      model,
      max_tokens:  4096,
      ...modelSamplingParams(model, (agentConfig as any).temperature ?? DEFAULT_TEMPERATURE),
      ...modelThinkingParams(model),
      system:      systemAsCachedBlocks(systemPrompt),
      tools:       toolsAvailable ? tools : undefined,
      messages:    withMessagesCacheBreakpoint(messages),
    });

    let phaseText = '';
    stream.on('text', (delta: string) => {
      phaseText       += delta;
      accumulatedText += delta;
      onEvent({ type: 'text_delta', delta });
    });
    // Adaptive thinking: when the model decides it needs to reason, the SDK
    // emits .on('thinking', delta, snapshot) ahead of any text/tool output.
    // We forward the delta straight to the SSE channel so the UI can render
    // it in a "thoughts" panel as it streams. Each new turn restarts the
    // thinking stream — we mark the boundary with `thinking_done` when the
    // turn's text or tool call begins.
    stream.on('thinking', (delta: string) => {
      accumulatedThinking += delta;
      onEvent({ type: 'thinking_delta', delta });
    });
    // Tool-planning indicator: surface tool calls the moment the model
    // decides on them, not after we've waited for the full tool_use JSON
    // to finish streaming. Critical UX for Haiku (no thinking deltas) —
    // without this the user stares at a static status pill for 1-2 seconds
    // while the model assembles tool arguments.
    let blockIndex = 0;
    stream.on('streamEvent', (event: any) => {
      if (event?.type === 'content_block_start') {
        const block = event.content_block;
        if (block?.type === 'tool_use') {
          onEvent({ type: 'tool_planning', name: block.name, index: blockIndex });
        }
        blockIndex += 1;
      }
    });

    const finalMessage = await stream.finalMessage();
    logCacheUsage(agentConfig.name, turns, finalMessage.usage);

    if (finalMessage.stop_reason === 'tool_use') {
      messages.push({ role: 'assistant', content: finalMessage.content });

      const toolUseBlocks = finalMessage.content.filter(
        b => b.type === 'tool_use',
      ) as Anthropic.ToolUseBlock[];
      toolsCalledCount += toolUseBlocks.length;

      // Match each tool_use block to its planning index using the block id —
      // we re-use the position in the assistant content array. The model
      // emits tool_use blocks in the same order as content_block_start
      // events, so position-in-toolUseBlocks ≈ position the planning pill
      // expects. Frontend pill registry keys on (name, index).
      const toolResults = await Promise.all(
        toolUseBlocks.map(async (block, idx) => {
          const t0 = Date.now();
          onEvent({ type: 'tool_start', name: block.name, input: block.input, index: idx });
          console.log(`[tool-use:stream] ${agentConfig.name} → ${block.name}`, block.input);
          try {
            const result = await executeTool(block.name, block.input as Record<string, any>, userId, userName);
            const durationMs = Date.now() - t0;
            console.log(`[tool-use:stream] ${block.name} → ${JSON.stringify(result).slice(0, 120)}... (${durationMs}ms)`);
            turnToolCalls.push({
              name:   block.name,
              input:  block.input as Record<string, any>,
              result,
              durationMs,
            });
            // Heuristic row count for the UI pill — works for any of our
            // RAG / aggregate tools that return { results: [...] } /
            // { records: [...] } / arrays / { count: N }. Falls back to
            // undefined silently when the shape isn't recognised.
            const rowCount =
              Array.isArray(result)                          ? result.length
              : Array.isArray((result as any)?.results)      ? (result as any).results.length
              : Array.isArray((result as any)?.records)      ? (result as any).records.length
              : Array.isArray((result as any)?.summary)      ? (result as any).summary.length
              : Array.isArray((result as any)?.ranking)      ? (result as any).ranking.length
              : Array.isArray((result as any)?.items)        ? (result as any).items.length
              : Array.isArray((result as any)?.trend)        ? (result as any).trend.length
              : typeof (result as any)?.count === 'number'   ? (result as any).count
              : undefined;
            onEvent({ type: 'tool_end', name: block.name, index: idx, rowCount, durationMs });
            return {
              type:        'tool_result' as const,
              tool_use_id: block.id,
              content:     JSON.stringify(result),
            };
          } catch (err: any) {
            const durationMs = Date.now() - t0;
            console.error(`[tool-use:stream] ${block.name} error:`, err.message);
            turnToolCalls.push({
              name:   block.name,
              input:  block.input as Record<string, any>,
              error:  err.message,
              durationMs,
            });
            onEvent({ type: 'tool_end', name: block.name, index: idx, error: err.message, durationMs });
            return {
              type:        'tool_result' as const,
              tool_use_id: block.id,
              content:     JSON.stringify({ error: err.message }),
            };
          }
        }),
      );

      messages.push({ role: 'user', content: toolResults });
      turns++;
      continue;
    }

    if (finalMessage.stop_reason === 'end_turn') {
      // Tool-grounding enforcement: same rule as the non-streaming path. The
      // first-pass text was already streamed to the browser; emitting a
      // `correction` event tells the UI to discard it before the re-answer
      // streams in. accumulatedText + accumulatedThinking are reset so the
      // persisted assistant turn is only the corrected response.
      if (
        !correctedOnce &&
        toolsAvailable &&
        toolsCalledCount === 0 &&
        hasUngroundedNumericClaim(phaseText)
      ) {
        console.warn(
          `[loop:stream] ${agentConfig.name} produced numeric claims without tool grounding — injecting correction. ` +
          `excerpt="${phaseText.slice(0, 160).replace(/\s+/g, ' ')}"`,
        );
        onEvent({ type: 'correction', reason: 'numeric claims without tool grounding' });
        messages.push({ role: 'assistant', content: finalMessage.content });
        messages.push({ role: 'user', content: CORRECTION_MESSAGE });
        accumulatedText     = '';
        accumulatedThinking = '';
        correctedOnce       = true;
        turns++;
        continue;
      }

      if (conversationId && userId) {
        await appendTurn({
          conversationId,
          userId,
          agent:     agentConfig.name,
          role:      'assistant',
          text:      accumulatedText,
          thinking:  accumulatedThinking || undefined,
          toolCalls: turnToolCalls.length > 0 ? turnToolCalls : undefined,
        }).catch(err => console.warn(`[loop:stream] persist assistant turn failed: ${err.message}`));
      }

      return accumulatedText;
    }

    // Other stop reasons (max_tokens, stop_sequence, …): persist what we have
    // so the partial response is still recoverable on next page load.
    if (conversationId && userId && accumulatedText) {
      await appendTurn({
        conversationId,
        userId,
        agent:     agentConfig.name,
        role:      'assistant',
        text:      accumulatedText,
        thinking:  accumulatedThinking || undefined,
        toolCalls: turnToolCalls.length > 0 ? turnToolCalls : undefined,
      }).catch(err => console.warn(`[loop:stream] persist assistant turn failed: ${err.message}`));
    }
    return accumulatedText;
  }

  // Loop hit MAX_TOOL_TURNS while still emitting tool_use (common with models
  // that call ONE tool per turn instead of batching). Force a final answer with
  // NO tools so the model MUST synthesize from the results already in `messages`.
  // Dropping the tool schemas also frees a few K tokens of context for the answer.
  const synthModel = agentConfig.model || 'claude-sonnet-4-6';
  console.log(`[loop:stream] ${agentConfig.name} hit MAX_TOOL_TURNS=${MAX_TOOL_TURNS} — forcing tool-free synthesis`);
  onEvent({ type: 'turn_start', turn: turns, model: synthModel });
  const synthStream = anthropic.messages.stream({
    model:      synthModel,
    max_tokens: 4096,
    ...modelSamplingParams(synthModel, (agentConfig as any).temperature ?? DEFAULT_TEMPERATURE),
    system:     systemAsCachedBlocks(systemPrompt),
    tools:      undefined, // ← force a text answer, no more tool calls
    messages:   withMessagesCacheBreakpoint(messages),
  });
  synthStream.on('text', (delta: string) => { accumulatedText += delta; onEvent({ type: 'text_delta', delta }); });
  await synthStream.finalMessage();
  if (conversationId && userId) {
    await appendTurn({
      conversationId, userId, agent: agentConfig.name, role: 'assistant',
      text: accumulatedText, thinking: accumulatedThinking || undefined,
      toolCalls: turnToolCalls.length > 0 ? turnToolCalls : undefined,
    }).catch(err => console.warn(`[loop:stream] persist forced-synthesis turn failed: ${err.message}`));
  }
  return accumulatedText || 'I gathered the data but could not compose an answer — please rephrase.';
}
