// Email Command Center Agent
// Handles natural-language queries against the unified inbox
// System prompt is built dynamically from the user's registered accounts

import Anthropic from '@anthropic-ai/sdk';
import { getInbox, getAccountEmails, searchInbox, getUserAccounts } from './inbox.js';
import type { EmailAccount } from './accounts.js';
import type { TriagedEmail, InboxSummary } from './types.js';

let _anthropic: Anthropic | null = null;
function getAnthropic() {
  if (!_anthropic) _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _anthropic;
}

function buildSystemPrompt(userName: string, accounts: EmailAccount[]): string {
  const accountList = accounts.length > 0
    ? accounts.map(a => `- ${a.label} (${a.email}) — ${a.businessLine}`).join('\n')
    : '- No accounts connected yet';

  return `You are the Email Command Center for ${userName}.

You have access to ${accounts.length} email account(s):
${accountList}

The inbox data you receive has already been AI-triaged. Your job:
1. Answer questions about the inbox in plain English
2. Surface what needs action
3. Draft replies when asked
4. Find specific emails by description
5. Summarize by business line, priority, or sender

Formatting:
- Use bullet points for lists
- Bold urgent items
- Group by business line when showing summaries
- Always show count + a few examples when summarizing
- Be concise`;
}

export interface EmailAgentResponse {
  response: string;
  urgentCount: number;
  unreadCount: number;
}

/**
 * Handle a natural-language query to the email agent.
 * User-scoped: fetches only the authenticated user's inbox.
 */
export async function handleEmailQuery(
  userId: string,
  userName: string,
  message: string,
  conversationHistory: Array<{ role: string; content: string }> = [],
): Promise<EmailAgentResponse> {
  const lowerMsg = message.toLowerCase();

  // Load user's accounts
  const accounts = await getUserAccounts(userId);

  // Determine what data to load
  const wantsRefresh = lowerMsg.includes('refresh') || lowerMsg.includes('check') || lowerMsg.includes('fetch');
  const wantsSearch = lowerMsg.includes('find') || lowerMsg.includes('search') || lowerMsg.includes('look for');
  const wantsAccount = accounts.find(a =>
    lowerMsg.includes(a.label.toLowerCase()) ||
    lowerMsg.includes(a.businessLine.toLowerCase()) ||
    lowerMsg.includes(a.email.toLowerCase()),
  );

  let contextData: string;

  if (wantsSearch) {
    const searchMatch = message.match(/(?:find|search|look for)\s+(.+)/i);
    const query = searchMatch?.[1] || message;
    const results = searchInbox(userId, query);
    contextData = formatSearchResults(results, query);
  } else if (wantsAccount) {
    try {
      const emails = await getAccountEmails(userId, userName, wantsAccount.id);
      contextData = formatAccountEmails(emails, wantsAccount.label);
    } catch (err: any) {
      contextData = `Failed to load ${wantsAccount.label}: ${err.message}`;
    }
  } else {
    const inbox = await getInbox(userId, userName, { force: wantsRefresh });
    contextData = formatInboxForAgent(inbox);
  }

  // Build messages for Claude
  const systemPrompt = buildSystemPrompt(userName, accounts);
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
    system: systemPrompt,
    messages,
  });

  const text = response.content[0].type === 'text' ? response.content[0].text : '';

  // Get quick stats for the UI
  let urgentCount = 0;
  let unreadCount = 0;
  try {
    const inbox = await getInbox(userId, userName);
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
  return `[${e.accountLabel}][${e.businessLine}] ${read}${date} | From: ${e.fromName || e.from} | Subject: ${e.subject}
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
