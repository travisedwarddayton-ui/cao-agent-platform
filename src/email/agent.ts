// Email Command Center Agent
// Handles natural-language queries against the unified inbox

import Anthropic from '@anthropic-ai/sdk';
import { getInbox, getAccountEmails, searchInbox } from './inbox.js';
import { ACTIVE_ACCOUNTS } from './accounts.js';
import type { TriagedEmail, InboxSummary } from './types.js';

let _anthropic: Anthropic | null = null;
function getAnthropic() {
  if (!_anthropic) _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _anthropic;
}

const AGENT_SYSTEM_PROMPT = `You are the Email Command Center for Carlos de Varona, CEO of Cao Holdings.

You have access to Carlos's 6 active email accounts:
- Personal (Cdevarona5@gmail.com)
- Duo Recovery (Carlos@duorecovery.com) — Wellness/Gym
- RPM Miami (Carlos@rpmmiami.com) — Property Management
- Winin PR / Carlos (Cdevarona@wininpr.com) — Sportsbook
- Winin PR / Accounting (Accounting@wininpr.com) — Sportsbook
- Cao Bakery & Café (Caorlos@caobakerycafe.com) — Bakery

The inbox data you receive has already been AI-triaged. Your job:
1. Answer questions about the inbox in plain English
2. Surface what Carlos needs to act on
3. Draft replies when asked
4. Find specific emails by description
5. Summarize by business line, priority, or sender

Formatting:
- Use bullet points for lists
- Bold urgent items
- Group by business line when showing summaries
- Always show count + a few examples when summarizing
- Be concise — Carlos is busy`;

export interface EmailAgentResponse {
  response: string;
  urgentCount: number;
  unreadCount: number;
}

/**
 * Handle a natural-language query to the email agent.
 * Fetches inbox if needed, then answers the query.
 */
export async function handleEmailQuery(
  message: string,
  conversationHistory: Array<{ role: string; content: string }> = [],
): Promise<EmailAgentResponse> {
  const lowerMsg = message.toLowerCase();

  // Determine what data to load
  const wantsRefresh = lowerMsg.includes('refresh') || lowerMsg.includes('check') || lowerMsg.includes('fetch');
  const wantsSearch = lowerMsg.includes('find') || lowerMsg.includes('search') || lowerMsg.includes('look for');
  const wantsAccount = ACTIVE_ACCOUNTS.find(a =>
    lowerMsg.includes(a.label.toLowerCase()) ||
    lowerMsg.includes(a.businessLine.toLowerCase()) ||
    lowerMsg.includes(a.email.toLowerCase()),
  );

  let contextData: string;

  if (wantsSearch) {
    // Extract search query (rough heuristic)
    const searchMatch = message.match(/(?:find|search|look for)\s+(.+)/i);
    const query = searchMatch?.[1] || message;
    const results = searchInbox(query);
    contextData = formatSearchResults(results, query);
  } else if (wantsAccount) {
    // Focus on a specific account
    try {
      const emails = await getAccountEmails(wantsAccount.id);
      contextData = formatAccountEmails(emails, wantsAccount.label);
    } catch (err: any) {
      contextData = `Failed to load ${wantsAccount.label}: ${err.message}`;
    }
  } else {
    // Load the unified inbox
    const inbox = await getInbox({ force: wantsRefresh });
    contextData = formatInboxForAgent(inbox);
  }

  // Build messages for Claude
  const messages: Anthropic.MessageParam[] = [
    ...conversationHistory.map(m => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    })),
    {
      role: 'user',
      content: `Inbox data (as of now):\n${contextData}\n\nUser request: ${message}`,
    },
  ];

  const response = await getAnthropic().messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 2048,
    system: AGENT_SYSTEM_PROMPT,
    messages,
  });

  const text = response.content[0].type === 'text' ? response.content[0].text : '';

  // Get quick stats for the UI
  let urgentCount = 0;
  let unreadCount = 0;
  try {
    const inbox = await getInbox();
    urgentCount = inbox.urgent.length;
    unreadCount = inbox.totalUnread;
  } catch {
    // best-effort
  }

  return { response: text, urgentCount, unreadCount };
}

// ─── Formatters ───────────────────────────────────────────────────────────────

function formatInboxForAgent(inbox: InboxSummary): string {
  const lines: string[] = [
    `Fetched: ${inbox.fetchedAt.toLocaleString('en-US', { timeZone: 'America/New_York' })}`,
    `Total unread: ${inbox.totalUnread}`,
    '',
    '=== BY ACCOUNT ===',
  ];

  for (const [id, data] of Object.entries(inbox.byAccount)) {
    lines.push(`${data.label}: ${data.unread} unread / ${data.total} total`);
  }

  if (inbox.urgent.length > 0) {
    lines.push('', '=== URGENT ===');
    inbox.urgent.forEach(e => lines.push(formatEmailLine(e)));
  }

  if (inbox.high.length > 0) {
    lines.push('', '=== HIGH PRIORITY ===');
    inbox.high.slice(0, 15).forEach(e => lines.push(formatEmailLine(e)));
    if (inbox.high.length > 15) lines.push(`... and ${inbox.high.length - 15} more`);
  }

  if (inbox.normal.length > 0) {
    lines.push('', '=== NORMAL ===');
    inbox.normal.slice(0, 10).forEach(e => lines.push(formatEmailLine(e)));
    if (inbox.normal.length > 10) lines.push(`... and ${inbox.normal.length - 10} more`);
  }

  lines.push('', `=== JUNK / LOW (${inbox.junk.length + inbox.low.length} total — not shown) ===`);

  return lines.join('\n');
}

function formatEmailLine(e: TriagedEmail): string {
  const date = e.receivedAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const read = e.isRead ? '' : '[UNREAD] ';
  const attach = e.hasAttachments ? ' 📎' : '';
  return `[${e.accountLabel}][${e.businessLine}] ${read}${date} | From: ${e.fromName || e.from} | Subject: ${e.subject}${attach}
  → ${e.summary} | Action: ${e.actionNeeded} | Tags: ${e.tags.join(', ')}`;
}

function formatSearchResults(results: TriagedEmail[], query: string): string {
  if (results.length === 0) return `No emails found matching "${query}"`;

  const lines = [`Found ${results.length} emails matching "${query}":`, ''];
  results.slice(0, 20).forEach(e => lines.push(formatEmailLine(e)));
  if (results.length > 20) lines.push(`... and ${results.length - 20} more`);
  return lines.join('\n');
}

function formatAccountEmails(emails: TriagedEmail[], label: string): string {
  if (emails.length === 0) return `No emails found for ${label}`;

  const lines = [`${label}: ${emails.length} emails`, ''];
  emails.slice(0, 30).forEach(e => lines.push(formatEmailLine(e)));
  return lines.join('\n');
}
