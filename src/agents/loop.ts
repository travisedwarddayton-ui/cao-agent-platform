// Anthropic tool-use chat loop — replaces open-multi-agent passthrough
// Handles multi-turn tool calls: LLM calls tool → execute → feed result back → repeat

import Anthropic from '@anthropic-ai/sdk';
import type { AgentConfig } from '@jackchen_me/open-multi-agent';
import { AGENT_TOOLS, executeTool } from './tools.js';

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const MAX_TOOL_TURNS = 8; // prevent runaway loops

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

  // Build messages from conversation history + new user message
  const messages: Anthropic.MessageParam[] = [
    ...history.map(h => ({
      role: h.role as 'user' | 'assistant',
      content: h.content,
    })),
    { role: 'user', content: userMessage },
  ];

  let turns = 0;

  while (turns < MAX_TOOL_TURNS) {
    const response = await anthropic.messages.create({
      model:      agentConfig.model || 'claude-sonnet-4-6',
      max_tokens: 4096,
      system:     agentConfig.systemPrompt,
      tools:      tools.length > 0 ? tools : undefined,
      messages,
    });

    // Extract text blocks for the final response
    const textBlocks = response.content.filter(b => b.type === 'text');

    if (response.stop_reason === 'end_turn') {
      return textBlocks.map(b => (b as Anthropic.TextBlock).text).join('\n') || '';
    }

    if (response.stop_reason === 'tool_use') {
      // Add assistant message with all content blocks (text + tool_use)
      messages.push({ role: 'assistant', content: response.content });

      // Execute every tool call in parallel
      const toolUseBlocks = response.content.filter(b => b.type === 'tool_use') as Anthropic.ToolUseBlock[];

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

    // Any other stop reason — return whatever text we have
    return textBlocks.map(b => (b as Anthropic.TextBlock).text).join('\n') || '';
  }

  return 'Tool call limit reached. Please try a more specific question.';
}
