// Gmail OAuth2 — per-account token storage and refresh
// Tokens live in tokens/<accountId>.json (gitignored)
// One-time browser consent flow, then fully automatic forever

import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import type { EmailAccount } from './accounts.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOKENS_DIR = join(__dirname, '../../tokens');

// Gmail scopes — readonly for now, modify + send for later features
export const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/userinfo.email',
];

export interface StoredToken {
  access_token: string;
  refresh_token: string;
  expiry_date: number;
  token_type: string;
  email?: string;
}

function tokenPath(accountId: string): string {
  return join(TOKENS_DIR, `${accountId}.token.json`);
}

function ensureTokensDir() {
  if (!existsSync(TOKENS_DIR)) {
    mkdirSync(TOKENS_DIR, { recursive: true });
  }
}

export function buildOAuthClient(): OAuth2Client {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3100/auth/google/callback';

  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in .env');
  }

  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

/**
 * Generate the Google OAuth consent URL for a specific account.
 * The `state` param encodes which accountId we're authorizing.
 */
export function getAuthUrl(accountId: string, loginHint?: string): string {
  const client = buildOAuthClient();
  return client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',   // always show consent screen to get refresh_token
    scope: GMAIL_SCOPES,
    state: accountId,
    login_hint: loginHint, // pre-fills the email on Google's consent screen
  });
}

/**
 * Exchange an authorization code for tokens and persist them.
 */
export async function handleCallback(code: string, accountId: string): Promise<StoredToken> {
  const client = buildOAuthClient();
  const { tokens } = await client.getToken(code);

  if (!tokens.refresh_token) {
    throw new Error('No refresh token received — user may have already authorized. Revoke access at myaccount.google.com/permissions and try again.');
  }

  const stored: StoredToken = {
    access_token: tokens.access_token || '',
    refresh_token: tokens.refresh_token,
    expiry_date: tokens.expiry_date || 0,
    token_type: tokens.token_type || 'Bearer',
  };

  // Fetch the actual email address to verify it matches the account
  client.setCredentials(tokens);
  const oauth2 = google.oauth2({ version: 'v2', auth: client });
  const userInfo = await oauth2.userinfo.get();
  stored.email = userInfo.data.email || '';

  saveToken(accountId, stored);
  return stored;
}

/**
 * Get an authenticated OAuth2 client for an account (auto-refreshes if needed).
 */
export function getAuthenticatedClient(accountId: string): OAuth2Client {
  const token = loadToken(accountId);
  if (!token) {
    throw new Error(`No token for account ${accountId}. Visit /auth/setup to authorize.`);
  }

  const client = buildOAuthClient();
  client.setCredentials({
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    expiry_date: token.expiry_date,
    token_type: token.token_type,
  });

  // Auto-save refreshed tokens
  client.on('tokens', (newTokens) => {
    const updated = { ...token, ...newTokens };
    saveToken(accountId, updated as StoredToken);
  });

  return client;
}

export function loadToken(accountId: string): StoredToken | null {
  const path = tokenPath(accountId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

export function saveToken(accountId: string, token: StoredToken): void {
  ensureTokensDir();
  writeFileSync(tokenPath(accountId), JSON.stringify(token, null, 2));
}

export function hasToken(accountId: string): boolean {
  return existsSync(tokenPath(accountId));
}

/**
 * Status of all accounts: which have tokens, which need auth.
 */
export function getTokenStatus(accounts: EmailAccount[]): Array<{
  id: string;
  label: string;
  email: string;
  authorized: boolean;
  tokenEmail?: string;
}> {
  return accounts.map(a => {
    const token = loadToken(a.id);
    return {
      id: a.id,
      label: a.label,
      email: a.email,
      authorized: !!token,
      tokenEmail: token?.email,
    };
  });
}
