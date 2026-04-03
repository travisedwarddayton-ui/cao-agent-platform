// Cao Holdings — Open Multi-Agent Orchestrator
// Wraps open-multi-agent for single-agent chat and multi-agent team tasks

import { OpenMultiAgent } from '@jackchen_me/open-multi-agent';
import type { AgentConfig, AgentRunResult, TeamRunResult } from '@jackchen_me/open-multi-agent';
import { ALL_AGENTS } from './agents/index.js';

// Conversation history per (user, agent) pair
const conversationHistory: Map<string, Array<{ role: string; content: string }>> = new Map();

const orchestrator = new OpenMultiAgent({
  defaultModel: 'claude-sonnet-4-6',
  onProgress: (event) => {
    if (event.type === 'error') {
      console.error('[orchestrator]', event);
    }
  },
});

export interface ChatRequest {
  message: string;
  agent: string;
  conversation_id: string | null;
  user: string;
}

export interface ChatResponse {
  response: string;
  conversation_id: string;
  agent: string;
}

function getConversationKey(user: string, agent: string, conversationId: string): string {
  return `${user}:${agent}:${conversationId}`;
}

export async function handleChat(req: ChatRequest): Promise<ChatResponse> {
  const agentConfig = ALL_AGENTS[req.agent];
  if (!agentConfig) {
    throw new Error(`Unknown agent: ${req.agent}`);
  }

  const conversationId = req.conversation_id || crypto.randomUUID();
  const convKey = getConversationKey(req.user, req.agent, conversationId);

  // Get or create conversation history
  let history = conversationHistory.get(convKey);
  if (!history) {
    history = [];
    conversationHistory.set(convKey, history);
  }

  // Add user message to history
  history.push({ role: 'user', content: req.message });

  // Build the prompt with conversation context
  const contextPrompt = history.length > 1
    ? `Previous conversation:\n${history.slice(0, -1).map(m => `${m.role}: ${m.content}`).join('\n')}\n\nCurrent message: ${req.message}`
    : req.message;

  try {
    // Use runAgent for single-agent chat
    const result = await orchestrator.runAgent(agentConfig, contextPrompt);

    const agentResult = result as AgentRunResult;
    const responseText = agentResult.output;

    // Add agent response to history
    history.push({ role: 'assistant', content: responseText });

    // Cap history at 20 messages to prevent context overflow
    if (history.length > 20) {
      history.splice(0, history.length - 20);
    }

    return {
      response: responseText,
      conversation_id: conversationId,
      agent: req.agent,
    };
  } catch (err: any) {
    console.error(`[chat] Agent ${req.agent} error:`, err.message);

    return {
      response: `I encountered an issue processing your request. Error: ${err.message}`,
      conversation_id: conversationId,
      agent: req.agent,
    };
  }
}

// Multi-agent team task — for complex cross-functional requests
export async function handleTeamTask(goal: string, user: string): Promise<string> {
  const team = orchestrator.createTeam('cao-team', {
    name: 'cao-team',
    agents: Object.values(ALL_AGENTS),
    sharedMemory: true,
    maxConcurrency: 3,
  });

  const result = await orchestrator.runTeam(team, goal) as TeamRunResult;
  const coordinatorResult = result.agentResults.get('coordinator');
  return coordinatorResult?.output || 'Team task completed but no summary was generated.';
}
