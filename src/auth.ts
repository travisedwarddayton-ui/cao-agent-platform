// Google OAuth login — handles user auth + Gmail access in one flow
// On login: registers user in MongoDB (document store), creates lightweight
// Neo4j User node (for graph traversals), saves Gmail token.

import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import { emailToAccountId } from './email/accounts.js';
import { saveToken } from './email/oauth.js';
import type { StoredToken } from './email/oauth.js';
import { write } from './graph/driver.js';
import { EMAIL_QUERIES } from './graph/schemas/email.js';
import { upsertUser, upsertEmailAccount } from './db/mongo.js';

// Combined scopes: profile + Gmail access
const LOGIN_SCOPES = [
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.send',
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

  // Use the email address as the business line so inboxes are grouped separately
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

  // Save OAuth token for Gmail API access
  if (tokens.refresh_token) {
    const storedToken: StoredToken = {
      access_token: tokens.access_token || '',
      refresh_token: tokens.refresh_token,
      expiry_date: tokens.expiry_date || 0,
      token_type: tokens.token_type || 'Bearer',
      email: userEmail,
    };
    saveToken(userId, accountId, storedToken);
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
