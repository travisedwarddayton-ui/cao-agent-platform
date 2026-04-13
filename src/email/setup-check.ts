#!/usr/bin/env node
// Run: npx tsx src/email/setup-check.ts
// Checks OAuth token status for all active accounts and tests Gmail API access

import { google } from 'googleapis';
import { ACTIVE_ACCOUNTS } from './accounts.js';
import { getAuthenticatedClient, hasToken, loadToken } from './oauth.js';

async function checkAccount(accountId: string, email: string) {
  if (!hasToken(accountId)) {
    return { ok: false, error: 'No token — needs authorization at /auth/setup' };
  }
  try {
    const auth = getAuthenticatedClient(accountId);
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
  console.log('\n=== Cao Holdings — Gmail OAuth Setup Check ===\n');

  for (const account of ACTIVE_ACCOUNTS) {
    process.stdout.write(`  ${account.label.padEnd(22)} (${account.email}) ... `);
    const result = await checkAccount(account.id, account.email);
    if (result.ok) {
      console.log(`✅  ${result.authorizedEmail} | ${result.totalMessages} messages`);
    } else {
      console.log(`❌  ${result.error}`);
    }
  }

  console.log('\n--- To authorize missing accounts ---');
  console.log('1. Start the server: npm run dev');
  console.log('2. Open: http://localhost:3100/auth/setup');
  console.log('3. Click "Connect with Google" for each account\n');
}

main().catch(console.error);
