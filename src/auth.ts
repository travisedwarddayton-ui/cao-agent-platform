// Google + Microsoft OAuth login flows.
// Google login is modeled as a LangGraph — see ./auth/login-graph.ts:
//   exchange_code → fetch_identity → classify_grant → register_identity
//                → (persist_gmail_token | skip_gmail_persist) → finalize
// One-step design: login requests the full Gmail scopes and connects the inbox,
// and the persist/skip branch makes the old "login clobbers the Gmail token" bug
// structurally impossible. Microsoft login remains inline below (its scopes
// already include Mail.*), and still persists its token directly.

import { emailToAccountId } from './email/accounts.js';
import { saveOutlookToken } from './email/outlook-oauth.js';
import { write } from './graph/driver.js';
import { EMAIL_QUERIES } from './graph/schemas/email.js';
import { upsertUser, upsertEmailAccount } from './db/mongo.js';
import { buildLoginClient, LOGIN_SCOPES, runLoginCallbackGraph, type UserSession } from './auth/login-graph.js';

export type { UserSession };

/** Generate the Google consent URL for user login + Gmail access */
export function getLoginUrl(): string {
  const client = buildLoginClient();
  return client.generateAuthUrl({
    access_type: 'offline',
    // See the same change in email/oauth.ts getAuthUrl: `consent` alone lets
    // Google silently re-use the account the browser is already on. Signing in
    // now always shows the chooser, because which account signs in decides which
    // mailbox the deposit poller can be pointed at.
    prompt: 'consent select_account',
    scope: LOGIN_SCOPES,
    state: 'login',
  });
}

/** Handle the Google login callback. Delegates to the login LangGraph
 *  (./auth/login-graph.ts): it exchanges the code, registers the identity, and —
 *  because login now carries the full Gmail scopes — connects the inbox in the
 *  same step (persisting the token only when the grant actually includes Gmail). */
export function handleLoginCallback(code: string): Promise<UserSession> {
  return runLoginCallbackGraph(code);
}

// ─── Microsoft / Outlook Login ────────────────────────────────────────────────

const MS_TENANT = 'common';
const MS_TOKEN_URL = `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/token`;

function buildMicrosoftLoginRedirectUri(): string {
  return process.env.MICROSOFT_REDIRECT_URI || 'http://localhost:3100/auth/microsoft/callback';
}

/** Generate the Microsoft consent URL for user login + Outlook access */
export function getMicrosoftLoginUrl(): string {
  const clientId = process.env.MICROSOFT_CLIENT_ID;
  if (!clientId) throw new Error('MICROSOFT_CLIENT_ID must be set in .env');

  const redirectUri = buildMicrosoftLoginRedirectUri();
  const scopes = [
    'openid', 'profile', 'email', 'offline_access',
    'User.Read', 'Mail.Read', 'Mail.ReadWrite', 'Mail.Send',
  ];

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: scopes.join(' '),
    response_mode: 'query',
    state: 'login',
    prompt: 'consent',
  });

  return `https://login.microsoftonline.com/${MS_TENANT}/oauth2/v2.0/authorize?${params}`;
}

/** Exchange the Microsoft auth code for user info, register in DB, save Outlook token */
export async function handleMicrosoftLoginCallback(code: string): Promise<UserSession> {
  const clientId = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error('MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET must be set in .env');
  }

  const redirectUri = buildMicrosoftLoginRedirectUri();

  // Exchange code for tokens
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    scope: 'openid profile email offline_access User.Read Mail.Read Mail.ReadWrite Mail.Send',
  });

  const tokenResp = await fetch(MS_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!tokenResp.ok) {
    const err = await tokenResp.text();
    throw new Error(`Microsoft token exchange failed: ${err}`);
  }

  const tokens = await tokenResp.json() as any;

  // Fetch user profile from Microsoft Graph
  const profileResp = await fetch('https://graph.microsoft.com/v1.0/me', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const profile = await profileResp.json() as any;

  const userEmail: string = profile.mail || profile.userPrincipalName || '';
  const userName: string = profile.displayName || userEmail.split('@')[0];
  const userId: string = profile.id;

  if (!userEmail || !userId) {
    throw new Error('Could not retrieve email/ID from Microsoft account');
  }

  const accountId = emailToAccountId(userEmail);
  const businessLine = userEmail;

  // Register in MongoDB + Neo4j (same as Google flow)
  await upsertUser({ _id: userId, email: userEmail, name: userName, picture: '' });
  await upsertEmailAccount({
    _id: accountId,
    userId,
    address: userEmail,
    provider: 'outlook',
    label: userName,
    businessLine,
  });

  await write(EMAIL_QUERIES.registerUser, { userId, email: userEmail, name: userName, picture: '' });
  await write(EMAIL_QUERIES.registerEmailAccount, { userId, accountId, address: userEmail, label: userName, businessLine });

  console.log(`[auth] Registered Microsoft user ${userName} (${userEmail}) → account ${accountId}`);

  // Save Outlook token directly (code already exchanged above — don't call again)
  if (tokens.refresh_token) {
    await saveOutlookToken(userId, accountId, {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: Date.now() + (tokens.expires_in * 1000),
      token_type: tokens.token_type || 'Bearer',
      email: userEmail,
      display_name: userName,
    });
    console.log(`[auth] Saved Outlook token for ${accountId}`);
  } else {
    console.warn(`[auth] No refresh_token from Microsoft for ${userEmail}`);
  }

  return {
    userId,
    email: userEmail,
    name: userName,
    authenticatedAt: new Date().toISOString(),
  };
}
