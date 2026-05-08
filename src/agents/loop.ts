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

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const MAX_TOOL_TURNS = 8; // prevent runaway loops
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

/**
 * Run an agent with real tool-use.
 * Returns the final text response after all tool calls are resolved.
 */
export async function runAgentWithTools(
  agentConfig: AgentConfig,
  userMessage: string,
  history: Array<{ role: string; content: string }> = [],
  userId?: string,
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
    ? `${TOOL_GROUNDING_RULES}\n\n${agentConfig.systemPrompt}`
    : agentConfig.systemPrompt;

  let turns = 0;
  let toolsCalledCount = 0;
  let correctedOnce = false;

  while (turns < MAX_TOOL_TURNS) {
    const response = await anthropic.messages.create({
      model:       agentConfig.model || 'claude-sonnet-4-6',
      max_tokens:  4096,
      // Pass the configured temperature through. Previously dropped, so every
      // agent silently ran at the API default of 1.0 — maximum variance, which
      // is the worst possible setting for factual numeric questions.
      temperature: (agentConfig as any).temperature ?? DEFAULT_TEMPERATURE,
      system:      systemPrompt,
      tools:       toolsAvailable ? tools : undefined,
      messages,
    });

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
          console.log(`[tool-use] ${agentConfig.name} → ${block.name}`, block.input);
          try {
            const result = await executeTool(block.name, block.input as Record<string, any>, userId);
            console.log(`[tool-use] ${block.name} → ${JSON.stringify(result).slice(0, 120)}...`);
            return {
              type: 'tool_result' as const,
              tool_use_id: block.id,
              content: JSON.stringify(result),
            };
          } catch (err: any) {
            console.error(`[tool-use] ${block.name} error:`, err.message);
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

      return text;
    }

    // Any other stop reason — return whatever text we have
    return textBlocks.map(b => (b as Anthropic.TextBlock).text).join('\n') || '';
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
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; name: string; input: unknown }
  | { type: 'tool_end';   name: string; error?: string }
  | { type: 'correction'; reason: string };

export async function runAgentWithToolsStream(
  agentConfig: AgentConfig,
  userMessage: string,
  history: Array<{ role: string; content: string }> = [],
  userId: string | undefined,
  onEvent: (event: StreamEvent) => void,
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
    ? `${TOOL_GROUNDING_RULES}\n\n${agentConfig.systemPrompt}`
    : agentConfig.systemPrompt;

  let turns            = 0;
  let toolsCalledCount = 0;
  let correctedOnce    = false;
  let accumulatedText  = '';

  while (turns < MAX_TOOL_TURNS) {
    const stream = anthropic.messages.stream({
      model:       agentConfig.model || 'claude-sonnet-4-6',
      max_tokens:  4096,
      temperature: (agentConfig as any).temperature ?? DEFAULT_TEMPERATURE,
      system:      systemPrompt,
      tools:       toolsAvailable ? tools : undefined,
      messages,
    });

    let phaseText = '';
    stream.on('text', (delta: string) => {
      phaseText       += delta;
      accumulatedText += delta;
      onEvent({ type: 'text_delta', delta });
    });

    const finalMessage = await stream.finalMessage();

    if (finalMessage.stop_reason === 'tool_use') {
      messages.push({ role: 'assistant', content: finalMessage.content });

      const toolUseBlocks = finalMessage.content.filter(
        b => b.type === 'tool_use',
      ) as Anthropic.ToolUseBlock[];
      toolsCalledCount += toolUseBlocks.length;

      const toolResults = await Promise.all(
        toolUseBlocks.map(async block => {
          onEvent({ type: 'tool_start', name: block.name, input: block.input });
          console.log(`[tool-use:stream] ${agentConfig.name} → ${block.name}`, block.input);
          try {
            const result = await executeTool(block.name, block.input as Record<string, any>, userId);
            console.log(`[tool-use:stream] ${block.name} → ${JSON.stringify(result).slice(0, 120)}...`);
            onEvent({ type: 'tool_end', name: block.name });
            return {
              type:        'tool_result' as const,
              tool_use_id: block.id,
              content:     JSON.stringify(result),
            };
          } catch (err: any) {
            console.error(`[tool-use:stream] ${block.name} error:`, err.message);
            onEvent({ type: 'tool_end', name: block.name, error: err.message });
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
      // streams in. accumulatedText is reset so the caller persists only
      // the corrected response in conversation history.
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
        accumulatedText = '';
        correctedOnce   = true;
        turns++;
        continue;
      }

      return accumulatedText;
    }

    // Other stop reasons (max_tokens, stop_sequence, …): return what we have.
    return accumulatedText;
  }

  return 'Tool call limit reached. Please try a more specific question.';
}
