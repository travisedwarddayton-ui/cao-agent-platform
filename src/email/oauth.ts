// Gmail OAuth2 — per-user, per-account token storage and refresh.
// Tokens live in the MongoDB `oauth_tokens` collection (see src/db/mongo.ts).
// One-time browser consent flow, then fully automatic forever.

import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import {
  loadOAuthTokenDoc,
  saveOAuthTokenDoc,
  hasOAuthTokenDoc,
  deleteOAuthTokenDoc,
} from '../db/mongo.js';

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
    // `select_account` is not decoration. With `consent` alone Google re-uses
    // whatever account the browser is already signed into and never shows the
    // chooser — which is precisely how a reconnect meant for the deposit mailbox
    // completed on a personal account on 2026-07-31 and captured the money path
    // for three days. Always make the human name the account.
    prompt: 'consent select_account',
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

  await saveToken(userId, accountId, stored);
  return stored;
}

/**
 * Get an authenticated OAuth2 client for an account (auto-refreshes if needed).
 */
export async function getAuthenticatedClient(userId: string, accountId: string): Promise<OAuth2Client> {
  const token = await loadToken(userId, accountId);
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

  // googleapis emits 'tokens' whenever it auto-refreshes the access_token.
  // Persist the new credentials so the next instance/request reads the fresh
  // value out of Mongo instead of trying to refresh an already-spent grant.
  client.on('tokens', (newTokens) => {
    const updated: StoredToken = {
      access_token: newTokens.access_token || token.access_token,
      refresh_token: newTokens.refresh_token || token.refresh_token,
      expiry_date: newTokens.expiry_date ?? token.expiry_date,
      token_type: newTokens.token_type || token.token_type,
      email: token.email,
    };
    saveToken(userId, accountId, updated).catch(err => {
      console.error(`[oauth] failed to persist refreshed Gmail token for ${accountId}:`, err.message);
    });
  });

  return client;
}

export async function loadToken(userId: string, accountId: string): Promise<StoredToken | null> {
  const doc = await loadOAuthTokenDoc(userId, accountId);
  if (!doc || doc.provider !== 'gmail') return null;
  return {
    access_token: doc.access_token,
    refresh_token: doc.refresh_token,
    expiry_date: doc.expiry_date ?? 0,
    token_type: doc.token_type,
    email: doc.email,
  };
}

export async function saveToken(userId: string, accountId: string, token: StoredToken): Promise<void> {
  await saveOAuthTokenDoc(userId, accountId, 'gmail', {
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    expiry_date: token.expiry_date,
    token_type: token.token_type,
    email: token.email,
  });
}

export async function hasToken(userId: string, accountId: string): Promise<boolean> {
  return hasOAuthTokenDoc(userId, accountId);
}

export async function deleteToken(userId: string, accountId: string): Promise<void> {
  await deleteOAuthTokenDoc(userId, accountId);
}
