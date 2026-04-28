#!/usr/bin/env node
// Run: npx tsx src/email/setup-check.ts <userId>
// Checks OAuth token status for a user's accounts

import { google } from 'googleapis';
import { getAuthenticatedClient, hasToken } from './oauth.js';
import { query } from '../graph/driver.js';
import { EMAIL_QUERIES } from '../graph/schemas/email.js';

async function checkAccount(userId: string, accountId: string) {
  if (!(await hasToken(userId, accountId))) {
    return { ok: false, error: 'No token — needs authorization at /auth/setup' };
  }
  try {
    const auth = await getAuthenticatedClient(userId, accountId);
    const gmail = google.gmail({ version: 'v1', auth });
    const profile = await gmail.users.getProfile({ userId: 'me' });
    return {
      ok: true,
      authorizedEmail: profile.data.emailAddress,
      totalMessages: profile.data.messagesTotal,
    };
  } catch (err: any) {
    return { ok: false, error: err.message };
  }
}

async function main() {
  const userId = process.argv[2];
  if (!userId) {
    console.log('Usage: npx tsx src/email/setup-check.ts <userId>');
    process.exit(1);
  }

  console.log(`\n=== Email Setup Check for user ${userId} ===\n`);

  const accounts = await query<{ id: string; email: string; label: string }>(
    EMAIL_QUERIES.getUserAccounts,
    { userId },
  );

  if (accounts.length === 0) {
    console.log('  No accounts registered. Sign in at the web UI first.\n');
    return;
  }

  for (const account of accounts) {
    process.stdout.write(`  ${account.label.padEnd(22)} (${account.email}) ... `);
    const result = await checkAccount(userId, account.id);
    if (result.ok) {
      console.log(`OK  ${result.authorizedEmail} | ${result.totalMessages} messages`);
    } else {
      console.log(`FAIL  ${result.error}`);
    }
  }

  console.log('');
}

main().catch(console.error);
