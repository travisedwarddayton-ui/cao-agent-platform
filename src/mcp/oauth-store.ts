// Storage for the MCP authorization server.
//
// Follows the shape already established by src/auth/extension-token.ts: random
// bytes, sha256 stored, never the raw value, timing-safe comparison. A second
// scheme for the same job would be a second thing to get subtly wrong.
//
// Three collections, three lifetimes:
//   clients — pre-registered, effectively permanent. There is no Dynamic Client
//             Registration endpoint: DCR is a SHOULD, and claude.ai lets an
//             operator paste a client id and secret. Omitting it means no
//             unauthenticated endpoint mints credentials on a server holding a
//             client's books.
//   codes   — single-use, 60 seconds. Deleted on redemption, so a replayed code
//             finds nothing.
//   tokens  — access (1h) and refresh (30d), both audience-bound.

import type { Collection } from 'mongodb';
import { randomBytes, createHash, timingSafeEqual } from 'crypto';
import { getDb } from '../db/mongo.js';

const CLIENTS = 'cao_mcp_clients';
const CODES = 'cao_mcp_auth_codes';
const TOKENS = 'cao_mcp_tokens';

export const ACCESS_TTL_SECONDS = Number(process.env.MCP_ACCESS_TTL || 3600);
export const REFRESH_TTL_SECONDS = Number(process.env.MCP_REFRESH_TTL || 60 * 60 * 24 * 30);
const CODE_TTL_SECONDS = 60;

function hash(v: string): string {
  return createHash('sha256').update(v).digest('hex');
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

// ─── clients ──────────────────────────────────────────────────────────────────

export interface ClientDoc {
  _id: string;                 // client_id
  secretHash: string;
  name: string;
  redirectUris: string[];
  createdAt: Date;
}

async function clients(): Promise<Collection<ClientDoc>> {
  return (await getDb()).collection<ClientDoc>(CLIENTS);
}

export async function ensureMcpOAuthIndexes(): Promise<void> {
  const db = await getDb();
  await db.collection(CODES).createIndex({ codeHash: 1 }, { unique: true });
  // Mongo evicts on expiresAt, so an abandoned code or a token nobody revoked
  // does not accumulate. Expiry is still CHECKED on use — a TTL monitor runs
  // about once a minute and must never be the only thing standing between an
  // expired token and the warehouse.
  await db.collection(CODES).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection(TOKENS).createIndex({ tokenHash: 1 }, { unique: true });
  await db.collection(TOKENS).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection(TOKENS).createIndex({ userId: 1 });
  console.log(`[mcp-oauth] Indexes ensured on ${CLIENTS}, ${CODES}, ${TOKENS}`);
}

/** Register (or rotate) a client. Returns the secret ONCE — it is not stored raw. */
export async function upsertClient(args: {
  clientId: string; name: string; redirectUris: string[];
}): Promise<{ clientId: string; clientSecret: string }> {
  const secret = randomBytes(32).toString('base64url');
  await (await clients()).updateOne(
    { _id: args.clientId },
    { $set: { secretHash: hash(secret), name: args.name, redirectUris: args.redirectUris, createdAt: new Date() } },
    { upsert: true },
  );
  return { clientId: args.clientId, clientSecret: secret };
}

export async function getClient(clientId: string): Promise<ClientDoc | null> {
  if (!clientId) return null;
  return (await clients()).findOne({ _id: clientId });
}

export async function verifyClientSecret(clientId: string, secret: string): Promise<boolean> {
  const c = await getClient(clientId);
  if (!c || !secret) return false;
  return sameHash(c.secretHash, hash(secret));
}

// ─── authorization codes ──────────────────────────────────────────────────────

export interface AuthCodeDoc {
  codeHash: string;
  clientId: string;
  userId: string;
  userEmail: string;
  redirectUri: string;
  codeChallenge: string;
  /** RFC 8707 resource indicator — carried through to the token's audience. */
  resource: string;
  scope: string;
  expiresAt: Date;
}

export async function issueAuthCode(args: Omit<AuthCodeDoc, 'codeHash' | 'expiresAt'>): Promise<string> {
  const code = randomBytes(32).toString('base64url');
  await (await getDb()).collection<AuthCodeDoc>(CODES).insertOne({
    ...args,
    codeHash: hash(code),
    expiresAt: new Date(Date.now() + CODE_TTL_SECONDS * 1000),
  });
  return code;
}

/**
 * Redeem a code, deleting it in the same operation.
 *
 * findOneAndDelete rather than find-then-delete: two clients racing the same
 * stolen code must not both succeed, and an authorization code is single-use by
 * definition. Returns null when the code is unknown, already spent, or expired.
 */
export async function redeemAuthCode(code: string): Promise<AuthCodeDoc | null> {
  if (!code) return null;
  const doc = await (await getDb()).collection<AuthCodeDoc>(CODES)
    .findOneAndDelete({ codeHash: hash(code) });
  const found = (doc as any)?.value ?? doc;
  if (!found || !found.codeHash) return null;
  if (new Date(found.expiresAt).getTime() <= Date.now()) return null;
  return found as AuthCodeDoc;
}

// ─── tokens ───────────────────────────────────────────────────────────────────

export interface TokenDoc {
  tokenHash: string;
  type: 'access' | 'refresh';
  clientId: string;
  userId: string;
  userEmail: string;
  /** The tenant this token may read. Passed to the lakehouse sidecar verbatim. */
  tenantId: string;
  /** RFC 8707 audience. Re-checked on every request; see oauth-core.checkToken. */
  audience: string;
  scope: string;
  expiresAt: Date;
  createdAt: Date;
  lastUsedAt: Date | null;
}

async function tokens(): Promise<Collection<TokenDoc>> {
  return (await getDb()).collection<TokenDoc>(TOKENS);
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export async function issueTokens(args: {
  clientId: string; userId: string; userEmail: string; tenantId: string;
  audience: string; scope: string;
}): Promise<IssuedTokens> {
  const access = 'cao_at_' + randomBytes(32).toString('base64url');
  const refresh = 'cao_rt_' + randomBytes(32).toString('base64url');
  const now = new Date();
  const base = { ...args, createdAt: now, lastUsedAt: null };
  await (await tokens()).insertMany([
    { ...base, tokenHash: hash(access), type: 'access', expiresAt: new Date(now.getTime() + ACCESS_TTL_SECONDS * 1000) },
    { ...base, tokenHash: hash(refresh), type: 'refresh', expiresAt: new Date(now.getTime() + REFRESH_TTL_SECONDS * 1000) },
  ]);
  return { accessToken: access, refreshToken: refresh, expiresIn: ACCESS_TTL_SECONDS };
}

/** Look up an access token. Expiry and audience are judged by checkToken(). */
export async function findAccessToken(raw: string): Promise<TokenDoc | null> {
  if (!raw || !raw.startsWith('cao_at_')) return null;
  const doc = await (await tokens()).findOne({ tokenHash: hash(raw), type: 'access' });
  if (doc) {
    (await tokens()).updateOne({ tokenHash: doc.tokenHash }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
  }
  return doc;
}

/**
 * Exchange a refresh token for a new pair, invalidating the old one.
 *
 * Rotation is required for public clients and is worth doing for all of them:
 * a leaked refresh token is usable exactly once before the legitimate client's
 * next refresh invalidates it, which turns silent theft into a visible failure.
 */
export async function rotateRefreshToken(raw: string): Promise<{ doc: TokenDoc; issued: IssuedTokens } | null> {
  if (!raw || !raw.startsWith('cao_rt_')) return null;
  const col = await tokens();
  const res = await col.findOneAndDelete({ tokenHash: hash(raw), type: 'refresh' });
  const doc = ((res as any)?.value ?? res) as TokenDoc | null;
  if (!doc || !doc.tokenHash) return null;
  if (new Date(doc.expiresAt).getTime() <= Date.now()) return null;
  // The old access token dies with its refresh token: a rotation is a new
  // session, and leaving the previous access token live would widen the window
  // a stolen refresh token buys.
  await col.deleteMany({ userId: doc.userId, clientId: doc.clientId, type: 'access', createdAt: { $lte: doc.createdAt } });
  const issued = await issueTokens({
    clientId: doc.clientId, userId: doc.userId, userEmail: doc.userEmail,
    tenantId: doc.tenantId, audience: doc.audience, scope: doc.scope,
  });
  return { doc, issued };
}

/** Drop every token for a user, for /oauth/revoke and for unlinking. */
export async function revokeTokensForUser(userId: string): Promise<number> {
  const r = await (await tokens()).deleteMany({ userId });
  return r.deletedCount ?? 0;
}

export async function revokeToken(raw: string): Promise<boolean> {
  const r = await (await tokens()).deleteOne({ tokenHash: hash(raw) });
  return (r.deletedCount ?? 0) > 0;
}
