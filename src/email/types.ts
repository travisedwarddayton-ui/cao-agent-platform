// Email types for the unified inbox

export type EmailPriority = 'urgent' | 'high' | 'normal' | 'low' | 'junk';
export type EmailCategory =
  | 'action_required'
  | 'financial'
  | 'legal_compliance'
  | 'operations'
  | 'hr_staffing'
  | 'vendor_supplier'
  | 'customer'
  | 'newsletter_promo'
  | 'internal'
  | 'notification'
  | 'spam_junk'
  | 'other';

export interface TriagedEmail {
  uid: string;
  accountId: string;
  accountLabel: string;
  businessLine: string;
  from: string;
  fromName: string;
  to: string;
  subject: string;
  snippet: string;          // first ~200 chars of body
  receivedAt: Date;
  isRead: boolean;
  hasAttachments: boolean;
  attachmentNames: string[];
  attachmentTexts: string[];   // extracted text from readable attachments

  // AI triage fields
  priority: EmailPriority;
  category: EmailCategory;
  summary: string;          // 1-2 sentence AI summary
  actionNeeded: string;     // what the user needs to do, if anything
  suggestedReply?: string;  // AI-drafted reply, if applicable
  tags: string[];           // e.g. ['lease', 'urgent', 'rent']
  notifyWhatsApp: boolean;  // true for urgent items
}

export interface InboxSummary {
  fetchedAt: Date;
  totalUnread: number;
  byAccount: Record<string, { label: string; unread: number; total: number }>;
  urgent: TriagedEmail[];
  high: TriagedEmail[];
  normal: TriagedEmail[];
  low: TriagedEmail[];
  junk: TriagedEmail[];
  reauthRequired: Array<{ accountId: string; label: string; provider: string }>;
}
