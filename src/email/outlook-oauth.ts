// Microsoft OAuth2 — per-user Outlook token storage and refresh.
// Mirrors the Gmail oauth.ts pattern; tokens live in MongoDB (`oauth_tokens`).
// Uses Microsoft Identity Platform v2.0 (no MSAL dependency needed).

import {
  loadOAuthTokenDoc,
  saveOAuthTokenDoc,
  hasOAuthTokenDoc,
  deleteOAuthTokenDoc,
} from '../db/mongo.js';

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

function buildClient() {
  const clientId = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  const redirectUri = process.env.MICROSOFT_REDIRECT_URI || 'http://localhost:3100/auth/microsoft/callback';
  if (!clientId || !clientSecret) {
    throw new Error('MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET must be set in .env');
  }
  return { clientId, clientSecret, redirectUri };
}

/**
 * True only when Microsoft/Outlook OAuth is actually configured (client id +
 * secret present). Callers that merely OFFER an "Add Outlook" affordance must
 * gate on this — otherwise getMicrosoftAuthUrl() throws on a Google-only tenant
 * and 500s the whole page/endpoint (e.g. /auth/setup, /api/email/accounts).
 * getMicrosoftAuthUrl itself still throws when unconfigured (fail-closed on use).
 */
export function microsoftOAuthConfigured(): boolean {
  return Boolean(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET);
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

  await saveOutlookToken(userId, accountId, token);
  return token;
}

/** Refresh an expired access token using the stored refresh token. */
export async function refreshOutlookToken(userId: string, accountId: string): Promise<OutlookToken> {
  const existing = await loadOutlookToken(userId, accountId);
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

  await saveOutlookToken(userId, accountId, updated);
  return updated;
}

/** Get a valid access token, refreshing if needed. */
export async function getValidAccessToken(userId: string, accountId: string): Promise<string> {
  const token = await loadOutlookToken(userId, accountId);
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

export async function loadOutlookToken(userId: string, accountId: string): Promise<OutlookToken | null> {
  const doc = await loadOAuthTokenDoc(userId, accountId);
  if (!doc || doc.provider !== 'outlook') return null;
  return {
    access_token: doc.access_token,
    refresh_token: doc.refresh_token,
    expires_at: doc.expires_at ?? 0,
    token_type: doc.token_type,
    email: doc.email,
    display_name: doc.display_name,
  };
}

export async function saveOutlookToken(userId: string, accountId: string, token: OutlookToken): Promise<void> {
  await saveOAuthTokenDoc(userId, accountId, 'outlook', {
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    expires_at: token.expires_at,
    token_type: token.token_type,
    email: token.email,
    display_name: token.display_name,
  });
}

export async function hasOutlookToken(userId: string, accountId: string): Promise<boolean> {
  return hasOAuthTokenDoc(userId, accountId);
}

export async function deleteOutlookToken(userId: string, accountId: string): Promise<void> {
  await deleteOAuthTokenDoc(userId, accountId);
}
