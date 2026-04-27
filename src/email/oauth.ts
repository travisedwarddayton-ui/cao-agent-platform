// Gmail OAuth2 — per-user, per-account token storage and refresh
// Tokens live in tokens/<userId>/<accountId>.json (gitignored)
// One-time browser consent flow, then fully automatic forever

import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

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

function tokenPath(userId: string, accountId: string): string {
  return join(TOKENS_DIR, userId, `${accountId}.token.json`);
}

function ensureTokensDir(userId: string) {
  const userDir = join(TOKENS_DIR, userId);
  if (!existsSync(userDir)) {
    mkdirSync(userDir, { recursive: true });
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
 * Generate the Google OAuth consent URL for adding an email account.
 * State encodes userId:accountId for the callback.
 */
export function getAuthUrl(userId: string, loginHint?: string): string {
  const client = buildOAuthClient();
  return client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: GMAIL_SCOPES,
    state: `add:${userId}`,
    login_hint: loginHint,
  });
}

/**
 * Exchange an authorization code for tokens and persist them.
 */
export async function handleCallback(code: string, userId: string, accountId: string): Promise<StoredToken> {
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

  // Fetch the actual email address to verify
  client.setCredentials(tokens);
  const oauth2 = google.oauth2({ version: 'v2', auth: client });
  const userInfo = await oauth2.userinfo.get();
  stored.email = userInfo.data.email || '';

  saveToken(userId, accountId, stored);
  return stored;
}

/**
 * Get an authenticated OAuth2 client for an account (auto-refreshes if needed).
 */
export function getAuthenticatedClient(userId: string, accountId: string): OAuth2Client {
  const token = loadToken(userId, accountId);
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
    saveToken(userId, accountId, updated as StoredToken);
  });

  return client;
}

export function loadToken(userId: string, accountId: string): StoredToken | null {
  const path = tokenPath(userId, accountId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

export function saveToken(userId: string, accountId: string, token: StoredToken): void {
  ensureTokensDir(userId);
  writeFileSync(tokenPath(userId, accountId), JSON.stringify(token, null, 2));
}

export function hasToken(userId: string, accountId: string): boolean {
  return existsSync(tokenPath(userId, accountId));
}

export function deleteToken(userId: string, accountId: string): void {
  const path = tokenPath(userId, accountId);
  if (existsSync(path)) unlinkSync(path);
}
