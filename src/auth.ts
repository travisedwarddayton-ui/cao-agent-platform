// Google OAuth login — user authentication (separate from email account OAuth)
// Signs the user in with their Google account and stores identity in session.

import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';

const LOGIN_SCOPES = [
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];

export interface UserSession {
  email: string;
  name: string;
  picture?: string;
  googleId: string;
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

/** Generate the Google consent URL for user login */
export function getLoginUrl(): string {
  const client = buildLoginClient();
  return client.generateAuthUrl({
    access_type: 'online',
    scope: LOGIN_SCOPES,
    prompt: 'select_account',
    state: 'login',
  });
}

/** Exchange the auth code for user info */
export async function handleLoginCallback(code: string): Promise<UserSession> {
  const client = buildLoginClient();
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);

  const oauth2 = google.oauth2({ version: 'v2', auth: client });
  const { data } = await oauth2.userinfo.get();

  if (!data.email) {
    throw new Error('Could not retrieve email from Google account');
  }

  return {
    email: data.email,
    name: data.name || data.email.split('@')[0],
    picture: data.picture || undefined,
    googleId: data.id || '',
    authenticatedAt: new Date().toISOString(),
  };
}
