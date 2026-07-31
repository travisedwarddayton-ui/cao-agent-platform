// Google login flow, modeled as a LangGraph StateGraph.
//
// This replaces the old inline `handleLoginCallback` imperative function. The
// login flow has a real decision point — whether the grant carries Gmail scope
// — so it is expressed as a graph with an explicit branch, not a buried `if`:
//
//   exchange_code → fetch_identity → classify_grant → register_identity
//                                                        │
//                          hasGmailScope && refresh_token?
//                                       ┌────────────────┴───────────────┐
//                              persist_gmail_token                skip_gmail_persist
//                                       └────────────────┬───────────────┘
//                                            maybe_bind_deposit_source
//                                                        │
//                                                     finalize → END
//
// Design decision (one-step login, chosen 2026-07-25): LOGIN requests the FULL
// Gmail scopes, so signing in also connects the inbox — no separate "add account"
// step. The `persist_gmail_token` vs `skip_gmail_persist` branch makes the old
// "login clobbers the Gmail token" bug STRUCTURALLY impossible: the token is only
// written to oauth_tokens when the grant actually carries Gmail scope. If a future
// change ever narrows LOGIN_SCOPES back to identity-only, the graph routes to
// skip_gmail_persist and the real full-scope token is left intact.
//
// Added 2026-07-31 — `maybe_bind_deposit_source`. Because login already delivers
// the full-scope token, signing in AS the deposit mailbox is a complete reauth of
// the money path, and until now the last mile was manual: the token landed and
// `winin_deposit_source` kept pointing somewhere else. It is a node rather than a
// tail call inside persist_gmail_token because it is a decision with its own
// refusals, and a decision the money path depends on belongs on the graph where
// it can be read. BOTH branches route through it, so an identity-only login also
// produces an explicit "did not bind, here is why" line instead of silence.
// The decision itself is pure and lives in ../winin/deposit_source_binding.ts.

import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import type { Credentials } from 'google-auth-library';
import { StateGraph, Annotation, START, END } from '@langchain/langgraph';

import { emailToAccountId } from '../email/accounts.js';
import { saveToken, GMAIL_SCOPES } from '../email/oauth.js';
import type { StoredToken } from '../email/oauth.js';
import { write } from '../graph/driver.js';
import { EMAIL_QUERIES } from '../graph/schemas/email.js';
import { upsertUser, upsertEmailAccount, markAccountHealthy } from '../db/mongo.js';
import { getWininDepositSource, setWininDepositSource } from '../winin/user_config.js';
import {
  decideDepositSourceBinding,
  readDesignatedMailboxes,
  bindingIsCurrent,
} from '../winin/deposit_source_binding.js';

export interface UserSession {
  userId: string;
  email: string;
  name: string;
  picture?: string;
  authenticatedAt: string;
}

// LOGIN now requests the SAME restricted Gmail scopes as the explicit connect
// flow (readonly/modify/send + userinfo.email) plus userinfo.profile for the
// display name/picture. Signing in therefore connects the inbox in one step.
// Trade-off (accepted): restricted scopes require the user to be a Google OAuth
// "test user" (or the app to be published); non-test users are blocked at login.
export const LOGIN_SCOPES = [
  ...GMAIL_SCOPES,
  'https://www.googleapis.com/auth/userinfo.profile',
];

const GMAIL_SCOPE_PREFIX = 'https://www.googleapis.com/auth/gmail.';

export function buildLoginClient(): OAuth2Client {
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

// ─── Graph state ───────────────────────────────────────────────────────────
const LoginState = Annotation.Root({
  code:          Annotation<string>(),
  tokens:        Annotation<Credentials | null>(),
  email:         Annotation<string | null>(),
  googleId:      Annotation<string | null>(),
  name:          Annotation<string | null>(),
  picture:       Annotation<string | null>(),
  accountId:     Annotation<string | null>(),
  grantedScopes: Annotation<string[]>(),
  hasGmailScope: Annotation<boolean>(),
  persisted:     Annotation<boolean>(),
  /** Did this login connect the deposit mailbox, and on what grounds. Kept on
   *  the state (not just logged) so the callback can tell the operator what the
   *  sign-in actually did to the money path. */
  depositBound:      Annotation<boolean>(),
  depositBindReason: Annotation<string | null>(),
  session:       Annotation<UserSession | null>(),
  error:         Annotation<string | null>(),
});
type LoginStateT = typeof LoginState.State;

// ─── Nodes ─────────────────────────────────────────────────────────────────
async function exchangeCode(state: LoginStateT): Promise<Partial<LoginStateT>> {
  try {
    const client = buildLoginClient();
    const { tokens } = await client.getToken(state.code);
    return { tokens };
  } catch (err: any) {
    // Surfaced to the user as "Sign-in failed: <message>" (e.g. invalid_grant).
    return { error: err?.message || 'Token exchange failed' };
  }
}

async function fetchIdentity(state: LoginStateT): Promise<Partial<LoginStateT>> {
  const client = buildLoginClient();
  client.setCredentials(state.tokens as Credentials);
  const oauth2 = google.oauth2({ version: 'v2', auth: client });
  const { data } = await oauth2.userinfo.get();
  if (!data.email || !data.id) {
    return { error: 'Could not retrieve email/ID from Google account' };
  }
  return {
    email:    data.email,
    googleId: data.id,
    name:     data.name || data.email.split('@')[0],
    picture:  data.picture || '',
  };
}

async function classifyGrant(state: LoginStateT): Promise<Partial<LoginStateT>> {
  const grantedScopes = String(state.tokens?.scope || '').split(/\s+/).filter(Boolean);
  const hasGmailScope = grantedScopes.some(s => s.startsWith(GMAIL_SCOPE_PREFIX));
  return { grantedScopes, hasGmailScope, accountId: emailToAccountId(state.email!) };
}

async function registerIdentity(state: LoginStateT): Promise<Partial<LoginStateT>> {
  const { email, googleId, name, picture, accountId } = state;
  // Mongo is the source of truth — these must succeed.
  await upsertUser({ _id: googleId!, email: email!, name: name!, picture: picture || '' });
  await upsertEmailAccount({
    _id: accountId!, userId: googleId!, address: email!, provider: 'gmail', label: name!, businessLine: email!,
  });
  // Neo4j is a secondary graph reference — never fail login if it's down.
  try {
    await write(EMAIL_QUERIES.registerUser, { userId: googleId, email, name, picture: picture || '' });
    await write(EMAIL_QUERIES.registerEmailAccount, { userId: googleId, accountId, address: email, label: name, businessLine: email });
  } catch (err: any) {
    console.warn(`[login-graph] Neo4j identity write failed (non-fatal): ${err?.message || err}`);
  }
  console.log(`[login-graph] Registered ${name} (${email}) → account ${accountId}`);
  return {};
}

async function persistGmailToken(state: LoginStateT): Promise<Partial<LoginStateT>> {
  const t = state.tokens!;
  const stored: StoredToken = {
    access_token: t.access_token || '',
    refresh_token: t.refresh_token!,
    expiry_date: t.expiry_date || 0,
    token_type: t.token_type || 'Bearer',
    email: state.email!,
  };
  await saveToken(state.googleId!, state.accountId!, stored);
  // Login just delivered a valid full-scope token — clear any prior reauth flag
  // so the "reconnect" banner disappears immediately.
  await markAccountHealthy(state.accountId!);
  console.log(`[login-graph] Persisted full-scope Gmail token for ${state.accountId} + cleared reauth`);
  return { persisted: true };
}

async function skipGmailPersist(state: LoginStateT): Promise<Partial<LoginStateT>> {
  // Grant carried no Gmail scope (or no refresh_token). Writing it to oauth_tokens
  // would OVERWRITE the account's real full-scope Gmail token — the exact bug this
  // graph is built to prevent. Leave the token store untouched.
  console.warn(`[login-graph] identity-only grant for ${state.email} (gmailScope=${state.hasGmailScope}, refresh=${!!state.tokens?.refresh_token}) — NOT writing oauth_tokens`);
  return { persisted: false };
}

async function maybeBindDepositSource(state: LoginStateT): Promise<Partial<LoginStateT>> {
  // NEVER fail a login on this. A person who can sign in gets to sign in, and a
  // binding that could not be written leaves the previous one exactly where it
  // was — refusing is always the safe direction for the money path.
  try {
    const current  = await getWininDepositSource();
    const decision = decideDepositSourceBinding({
      loginEmail:     state.email!,
      persisted:      state.persisted,
      currentAddress: current?.address ?? null,
      designated:     readDesignatedMailboxes(),
    });

    if (!decision.bind) {
      console.log(`[login-graph] deposit source unchanged (${decision.reason}): ${decision.detail}`);
      return { depositBound: false, depositBindReason: decision.reason };
    }

    const next = {
      userId:    state.googleId!,
      accountId: state.accountId!,
      address:   state.email!,
      provider:  'gmail',
      // Login tokens are written to oauth_tokens by persist_gmail_token, so the
      // poller must read them through the first-party OAuth path, not Composio.
      backend:   'oauth' as const,
    };

    // Idempotent: signing in as the deposit mailbox twice is not an event.
    if (bindingIsCurrent(current, next)) {
      console.log(`[login-graph] deposit source already bound to ${next.address} (${next.accountId}) — no write`);
      return { depositBound: false, depositBindReason: 'already_bound' };
    }

    await setWininDepositSource(next);
    // WARN, not log: the mailbox the money path reads just changed. That belongs
    // in the same band of the journal as the failure it exists to prevent, and
    // it names what it replaced so the change is legible after the fact.
    console.warn(
      `[login-graph] deposit source CONNECTED → ${next.address} ` +
      `(user=${next.userId}, account=${next.accountId}, previous=${current?.address ?? 'unbound'}, reason=${decision.reason})`,
    );
    return { depositBound: true, depositBindReason: decision.reason };
  } catch (err: any) {
    console.error(
      `[login-graph] deposit-source binding failed — login unaffected, existing binding left in place: ${err?.message || err}`,
    );
    return { depositBound: false, depositBindReason: 'error' };
  }
}

async function finalize(state: LoginStateT): Promise<Partial<LoginStateT>> {
  if (state.error) return {};
  return {
    session: {
      userId: state.googleId!,
      email: state.email!,
      name: state.name!,
      picture: state.picture || undefined,
      authenticatedAt: new Date().toISOString(),
    },
  };
}

// ─── Routers ───────────────────────────────────────────────────────────────
const gate = (next: string) => (state: LoginStateT): string => (state.error ? 'finalize' : next);

function routePersist(state: LoginStateT): string {
  if (state.error) return 'finalize';
  return state.hasGmailScope && state.tokens?.refresh_token ? 'persist_gmail_token' : 'skip_gmail_persist';
}

function buildLoginGraph() {
  return new StateGraph(LoginState)
    .addNode('exchange_code',       exchangeCode)
    .addNode('fetch_identity',      fetchIdentity)
    .addNode('classify_grant',      classifyGrant)
    .addNode('register_identity',   registerIdentity)
    .addNode('persist_gmail_token', persistGmailToken)
    .addNode('skip_gmail_persist',  skipGmailPersist)
    .addNode('maybe_bind_deposit_source', maybeBindDepositSource)
    .addNode('finalize',            finalize)
    .addEdge(START, 'exchange_code')
    .addConditionalEdges('exchange_code',     gate('fetch_identity'),    ['fetch_identity', 'finalize'])
    .addConditionalEdges('fetch_identity',    gate('classify_grant'),    ['classify_grant', 'finalize'])
    .addConditionalEdges('classify_grant',    gate('register_identity'), ['register_identity', 'finalize'])
    .addConditionalEdges('register_identity', routePersist,              ['persist_gmail_token', 'skip_gmail_persist', 'finalize'])
    .addEdge('persist_gmail_token', 'maybe_bind_deposit_source')
    .addEdge('skip_gmail_persist',  'maybe_bind_deposit_source')
    .addEdge('maybe_bind_deposit_source', 'finalize')
    .addEdge('finalize', END);
}

let _compiled: ReturnType<ReturnType<typeof buildLoginGraph>['compile']> | null = null;

/** Public entry: run the Google login callback graph, return the UserSession.
 *  Throws (as the old handleLoginCallback did) so the caller renders "Sign-in failed". */
export async function runLoginCallbackGraph(code: string): Promise<UserSession> {
  if (!code) throw new Error('Missing authorization code');
  if (!_compiled) _compiled = buildLoginGraph().compile();
  const final = await _compiled.invoke({
    code, tokens: null, email: null, googleId: null, name: null, picture: null,
    accountId: null, grantedScopes: [], hasGmailScope: false, persisted: false,
    depositBound: false, depositBindReason: null,
    session: null, error: null,
  });
  if (final.error) throw new Error(final.error);
  if (!final.session) throw new Error('login-graph produced no session');
  return final.session;
}
