// AI triage engine — classifies, summarizes, and prioritizes emails using Claude
// Processes emails in batches to minimize API calls

import Anthropic from '@anthropic-ai/sdk';
import type { EmailAccount } from './accounts.js';
import type { TriagedEmail, EmailPriority, EmailCategory } from './types.js';

// Minimal shape we need for triage — compatible with both Gmail and any future source
export interface RawEmail {
  uid: string;
  accountId: string;
  from: string;
  fromName: string;
  to: string;
  subject: string;
  body: string;
  snippet: string;
  receivedAt: Date;
  isRead: boolean;
  hasAttachments: boolean;
  attachmentNames: string[];
}

// Lazy init so dotenv has loaded by the time this is first called
let _anthropic: Anthropic | null = null;
function getAnthropic() {
  if (!_anthropic) _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _anthropic;
}

const TRIAGE_SYSTEM_PROMPT = `You are an executive email triage assistant for Carlos de Varona, CEO of Cao Holdings.
Carlos manages these business lines:
- Personal (gmail)
- Duo Recovery (wellness/gym)
- RPM Miami (property management)
- Winin PR (sportsbook, Puerto Rico)
- Cao Bakery & Café (~20 locations)

Your job: analyze each email and return structured JSON triage data.

Priority levels:
- urgent: requires action today, time-sensitive, legal/financial risk
- high: needs response within 24-48h, important business matter
- normal: routine business communication, no hard deadline
- low: informational, FYI, non-urgent
- junk: newsletters, promotions, spam, automated notifications with no action needed

Categories:
action_required, financial, legal_compliance, operations, hr_staffing, vendor_supplier, customer, newsletter_promo, internal, notification, spam_junk, other

Rules:
- notifyWhatsApp = true only for urgent items
- suggestedReply only if action_required or if a quick response clearly helps
- summary must be 1-2 sentences max, plain English
- actionNeeded: what Carlos specifically needs to do (or "None" if no action needed)
- tags: 3-5 lowercase keywords relevant to this email

Respond ONLY with a JSON array, one object per email, in the same order as input.`;

interface TriageInput {
  idx: number;
  account: string;
  businessLine: string;
  from: string;
  subject: string;
  snippet: string;
  hasAttachments: boolean;
  attachmentNames: string[];
}

interface TriageOutput {
  idx: number;
  priority: EmailPriority;
  category: EmailCategory;
  summary: string;
  actionNeeded: string;
  suggestedReply?: string;
  tags: string[];
  notifyWhatsApp: boolean;
}

const BATCH_SIZE = 20;

export async function triageEmails(
  emails: RawEmail[],
  accountMap: Record<string, EmailAccount>,
): Promise<TriagedEmail[]> {
  const results: TriagedEmail[] = [];

  // Process in batches
  for (let i = 0; i < emails.length; i += BATCH_SIZE) {
    const batch = emails.slice(i, i + BATCH_SIZE);
    const triaged = await triageBatch(batch, accountMap, i);
    results.push(...triaged);
  }

  return results;
}

async function triageBatch(
  batch: RawEmail[],
  accountMap: Record<string, EmailAccount>,
  offset: number,
): Promise<TriagedEmail[]> {
  const inputs: TriageInput[] = batch.map((email, idx) => {
    const account = accountMap[email.accountId];
    return {
      idx: offset + idx,
      account: account?.label || email.accountId,
      businessLine: account?.businessLine || 'Unknown',
      from: `${email.fromName} <${email.from}>`,
      subject: email.subject,
      snippet: email.snippet,
      hasAttachments: email.hasAttachments,
      attachmentNames: email.attachmentNames,
    };
  });

  const userContent = JSON.stringify(inputs, null, 2);

  let triageOutputs: TriageOutput[] = [];

  try {
    const response = await getAnthropic().messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 4096,
      system: TRIAGE_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: `Triage these ${batch.length} emails:\n\n${userContent}`,
        },
      ],
    });

    const text = response.content[0].type === 'text' ? response.content[0].text : '';

    // Extract JSON from response (Claude sometimes wraps in ```json)
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      triageOutputs = JSON.parse(jsonMatch[0]);
    }
  } catch (err: any) {
    console.error('[triage] AI batch error:', err.message);
    // Fallback: mark all as normal/other
    triageOutputs = batch.map((_, idx) => ({
      idx: offset + idx,
      priority: 'normal' as EmailPriority,
      category: 'other' as EmailCategory,
      summary: 'Could not triage — review manually.',
      actionNeeded: 'Review manually',
      tags: ['unprocessed'],
      notifyWhatsApp: false,
    }));
  }

  // Merge triage results with raw email data
  return batch.map((email, batchIdx) => {
    const account = accountMap[email.accountId];
    const triage = triageOutputs.find(t => t.idx === offset + batchIdx) || {
      priority: 'normal' as EmailPriority,
      category: 'other' as EmailCategory,
      summary: email.subject,
      actionNeeded: 'None',
      suggestedReply: undefined,
      tags: [],
      notifyWhatsApp: false,
    };

    return {
      uid: email.uid,
      accountId: email.accountId,
      accountLabel: account?.label || email.accountId,
      businessLine: account?.businessLine || 'Unknown',
      from: email.from,
      fromName: email.fromName,
      to: email.to,
      subject: email.subject,
      snippet: email.snippet,
      receivedAt: email.receivedAt,
      isRead: email.isRead,
      hasAttachments: email.hasAttachments,
      attachmentNames: email.attachmentNames,
      priority: triage.priority,
      category: triage.category,
      summary: triage.summary,
      actionNeeded: triage.actionNeeded,
      suggestedReply: triage.suggestedReply,
      tags: triage.tags || [],
      notifyWhatsApp: triage.notifyWhatsApp,
    };
  });
}
