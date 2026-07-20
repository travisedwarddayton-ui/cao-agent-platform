// Google + Microsoft OAuth login flows
// On login: registers user in MongoDB, creates Neo4j node, saves email token.

import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import { emailToAccountId } from './email/accounts.js';
import { saveToken } from './email/oauth.js';
import type { StoredToken } from './email/oauth.js';
import {
  getMicrosoftAuthUrl,
  saveOutlookToken,
} from './email/outlook-oauth.js';
import { write } from './graph/driver.js';
import { EMAIL_QUERIES } from './graph/schemas/email.js';
import { upsertUser, upsertEmailAccount } from './db/mongo.js';

// LOGIN uses only NON-SENSITIVE scopes (email + profile) so sign-in needs no
// Google app-verification and never trips the restricted-scope "Something went
// wrong" screen. Gmail access (restricted: readonly/modify/send) is requested
// SEPARATELY when a user explicitly connects an inbox — see src/email/oauth.ts.
const LOGIN_SCOPES = [
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];

export interface UserSession {
  userId: string;
  email: string;
  name: string;
  picture?: string;
  authenticatedAt: string;
}

function buildLoginClient(): OAuth2Client {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_LOGIN_REDIRECT_URI
    || process.env.GOOGLE_REDIRECT_URI?.replace('/auth/google/callback', '/auth/login/callback')
    || 'http://localhost:3100/auth/login/callback';

  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in .env');
  }

  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

/** Generate the Google consent URL for user login + Gmail access */
export function getLoginUrl(): string {
  const client = buildLoginClient();
  return client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: LOGIN_SCOPES,
    state: 'login',
  });
}

/** Exchange the auth code for user info, register in Neo4j, save Gmail token */
export async function handleLoginCallback(code: string): Promise<UserSession> {
  const client = buildLoginClient();
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);

  // Get user identity
  const oauth2 = google.oauth2({ version: 'v2', auth: client });
  const { data } = await oauth2.userinfo.get();

  if (!data.email || !data.id) {
    throw new Error('Could not retrieve email/ID from Google account');
  }

  const userId = data.id;
  const userEmail = data.email;
  const userName = data.name || userEmail.split('@')[0];
  const accountId = emailToAccountId(userEmail);
  const businessLine = userEmail;

  // Primary store: MongoDB
  await upsertUser({ _id: userId, email: userEmail, name: userName, picture: data.picture || '' });
  await upsertEmailAccount({
    _id: accountId,
    userId,
    address: userEmail,
    provider: 'gmail',
    label: userName,
    businessLine,
  });

  // Lightweight Neo4j node for graph traversals (User → Account → Email refs)
  await write(EMAIL_QUERIES.registerUser, {
    userId,
    email: userEmail,
    name: userName,
    picture: data.picture || '',
  });
  await write(EMAIL_QUERIES.registerEmailAccount, {
    userId,
    accountId,
    address: userEmail,
    label: userName,
    businessLine,
  });

  console.log(`[auth] Registered user ${userName} (${userEmail}) → account ${accountId}`);

  // Save OAuth token for immediate Gmail API access
  if (tokens.refresh_token) {
    const storedToken: StoredToken = {
      access_token: tokens.access_token || '',
      refresh_token: tokens.refresh_token,
      expiry_date: tokens.expiry_date || 0,
      token_type: tokens.token_type || 'Bearer',
      email: userEmail,
    };
    await saveToken(userId, accountId, storedToken);
    console.log(`[auth] Saved Gmail token for ${accountId}`);
  } else {
    console.warn(`[auth] No refresh_token received for ${userEmail} — Gmail access may not persist`);
  }

  return {
    userId,
    email: userEmail,
    name: userName,
    picture: data.picture || undefined,
    authenticatedAt: new Date().toISOString(),
  };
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
