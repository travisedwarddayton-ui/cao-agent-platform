// Microsoft OAuth2 — per-user Outlook token storage and refresh
// Mirrors the Gmail oauth.ts pattern: tokens/<userId>/<accountId>.outlook.json
// Uses Microsoft Identity Platform v2.0 (no MSAL dependency needed)

import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TOKENS_DIR = join(__dirname, '../../tokens');

const MS_TENANT = 'common'; // Works for work/school + personal Microsoft accounts
const MS_AUTH_URL = `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/authorize`;
const MS_TOKEN_URL = `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/token`;

export const OUTLOOK_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'User.Read',
  'Mail.Read',
  'Mail.ReadWrite',
  'Mail.Send',
];

export interface OutlookToken {
  access_token: string;
  refresh_token: string;
  expires_at: number; // epoch ms
  token_type: string;
  email?: string;
  display_name?: string;
}

function tokenPath(userId: string, accountId: string): string {
  return join(TOKENS_DIR, userId, `${accountId}.outlook.json`);
}

function ensureDir(userId: string) {
  const dir = join(TOKENS_DIR, userId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function buildClient() {
  const clientId = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  const redirectUri = process.env.MICROSOFT_REDIRECT_URI || 'http://localhost:3100/auth/microsoft/callback';
  if (!clientId || !clientSecret) {
    throw new Error('MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET must be set in .env');
  }
  return { clientId, clientSecret, redirectUri };
}

/** Generate the Microsoft consent URL for adding an account. State encodes userId for the callback. */
export function getMicrosoftAuthUrl(userId: string): string {
  const { clientId } = buildClient();
  // Use a dedicated redirect URI for add-account flow (separate from login callback)
  const redirectUri = process.env.MICROSOFT_ADD_REDIRECT_URI
    || process.env.MICROSOFT_REDIRECT_URI?.replace('/auth/microsoft/callback', '/auth/outlook/callback')
    || 'http://localhost:3100/auth/outlook/callback';
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: OUTLOOK_SCOPES.join(' '),
    response_mode: 'query',
    state: `add:${userId}`,
    prompt: 'consent',
  });
  return `${MS_AUTH_URL}?${params}`;
}

/** Exchange an auth code for tokens and persist them. */
export async function handleOutlookCallback(
  code: string,
  userId: string,
  accountId: string,
): Promise<OutlookToken> {
  const { clientId, clientSecret, redirectUri } = buildClient();

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    scope: OUTLOOK_SCOPES.join(' '),
  });

  const resp = await fetch(MS_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Microsoft token exchange failed: ${err}`);
  }

  const data = await resp.json() as any;

  if (!data.refresh_token) {
    throw new Error('No refresh_token received from Microsoft. Re-authorize at /auth/microsoft/setup');
  }

  const token: OutlookToken = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + (data.expires_in * 1000),
    token_type: data.token_type || 'Bearer',
  };

  // Fetch user profile to get email + display name
  const profile = await fetchUserProfile(token.access_token);
  token.email = profile.email;
  token.display_name = profile.displayName;

  saveOutlookToken(userId, accountId, token);
  return token;
}

/** Refresh an expired access token using the stored refresh token. */
export async function refreshOutlookToken(userId: string, accountId: string): Promise<OutlookToken> {
  const existing = loadOutlookToken(userId, accountId);
  if (!existing) throw new Error(`No Outlook token for ${accountId}`);

  const { clientId, clientSecret } = buildClient();

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: existing.refresh_token,
    grant_type: 'refresh_token',
    scope: OUTLOOK_SCOPES.join(' '),
  });

  const resp = await fetch(MS_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Microsoft token refresh failed: ${err}`);
  }

  const data = await resp.json() as any;
  const updated: OutlookToken = {
    ...existing,
    access_token: data.access_token,
    expires_at: Date.now() + (data.expires_in * 1000),
    refresh_token: data.refresh_token || existing.refresh_token,
  };

  saveOutlookToken(userId, accountId, updated);
  return updated;
}

/** Get a valid access token, refreshing if needed. */
export async function getValidAccessToken(userId: string, accountId: string): Promise<string> {
  const token = loadOutlookToken(userId, accountId);
  if (!token) throw new Error(`No Outlook token for ${accountId}. Visit /auth/microsoft/setup`);

  // Refresh if expiring within 5 minutes
  if (Date.now() > token.expires_at - 5 * 60 * 1000) {
    const refreshed = await refreshOutlookToken(userId, accountId);
    return refreshed.access_token;
  }

  return token.access_token;
}

async function fetchUserProfile(accessToken: string): Promise<{ email: string; displayName: string }> {
  const resp = await fetch('https://graph.microsoft.com/v1.0/me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!resp.ok) return { email: '', displayName: '' };
  const data = await resp.json() as any;
  return {
    email: data.mail || data.userPrincipalName || '',
    displayName: data.displayName || '',
  };
}

export function loadOutlookToken(userId: string, accountId: string): OutlookToken | null {
  const path = tokenPath(userId, accountId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

export function saveOutlookToken(userId: string, accountId: string, token: OutlookToken): void {
  ensureDir(userId);
  writeFileSync(tokenPath(userId, accountId), JSON.stringify(token, null, 2));
}

export function hasOutlookToken(userId: string, accountId: string): boolean {
  return existsSync(tokenPath(userId, accountId));
}

export function deleteOutlookToken(userId: string, accountId: string): void {
  const path = tokenPath(userId, accountId);
  if (existsSync(path)) unlinkSync(path);
}
