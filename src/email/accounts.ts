// Email account types and helpers — no hardcoded data
// Accounts are registered dynamically when users log in with Google

export interface EmailAccount {
  id: string;
  email: string;
  label: string;
  businessLine: string;
  active: boolean;
  provider?: string; // 'gmail' | 'outlook'

  // Token health (mirrored from MongoDB EmailAccountDoc).
  needsReauth?: boolean;
  lastRefreshAt?: Date;
  lastRefreshError?: string;
  lastRefreshErrorAt?: Date;
}

/**
 * Derive a deterministic account ID from an email address.
 * e.g. "user@example.com" → "user-at-example-com"
 */
export function emailToAccountId(email: string): string {
  return email
    .toLowerCase()
    .replace('@', '-at-')
    .replace(/\./g, '-')
    .replace(/[^a-z0-9-]/g, '');
}
