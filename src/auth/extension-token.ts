// Operator bearer tokens for the CAO Uber Bridge Chrome extension.
//
// The extension runs in Chrome's privileged context and POSTs to our server
// from a different origin (chrome-extension://...) than the dashboard.
// SameSite=Lax session cookies don't attach on that cross-origin request,
// so the extension can't authenticate by sharing the operator's browser
// session. Instead, the operator mints a long-lived bearer token from the
// dashboard once and pastes it into the extension's options.
//
// Tokens are random 32-byte values stored in Mongo, keyed by operator
// userId. One active token per operator; minting again rotates (the old
// token stops working). Revocation drops the document.

import type { Collection } from 'mongodb';
import { randomBytes, createHash, timingSafeEqual } from 'crypto';
// `cookie-signature` is a transitive dep of express-session; we use it to
// unsign the session cookie value that the Chrome extension forwards as a
// bearer token.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import signature from 'cookie-signature';

import { getDb } from '../db/mongo.js';

const COLLECTION = 'cao_extension_tokens';

interface ExtensionTokenDoc {
  _id:           string;          // userId (one token per operator)
  tokenHash:     string;          // sha256 of the raw token; never store raw
  tokenPrefix:   string;          // first 8 chars of the token, for UI display
  createdAt:     Date;
  lastUsedAt:    Date | null;
  /** Cached so we don't fan out across collections to show the operator who
   *  this token belongs to in the dashboard. */
  userEmail:     string;
}

async function col(): Promise<Collection<ExtensionTokenDoc>> {
  return (await getDb()).collection<ExtensionTokenDoc>(COLLECTION);
}

export async function ensureExtensionTokenIndexes(): Promise<void> {
  const c = await col();
  await c.createIndex({ tokenHash: 1 }, { unique: true });
  console.log(`[extension-token] Indexes ensured on ${COLLECTION}`);
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface ExtensionTokenStatus {
  configured:  boolean;
  tokenPrefix: string | null;     // for dashboard display, e.g. "cao_8a3f…"
  createdAt:   string | null;
  lastUsedAt:  string | null;
}

export async function getExtensionTokenStatus(userId: string): Promise<ExtensionTokenStatus> {
  const doc = await (await col()).findOne({ _id: userId });
  if (!doc) return { configured: false, tokenPrefix: null, createdAt: null, lastUsedAt: null };
  return {
    configured:  true,
    tokenPrefix: doc.tokenPrefix,
    createdAt:   doc.createdAt.toISOString(),
    lastUsedAt:  doc.lastUsedAt ? doc.lastUsedAt.toISOString() : null,
  };
}

/** Mint a new bearer token, rotating any prior one. The raw token is
 *  returned ONCE — caller (dashboard) shows it to the operator who pastes
 *  it into the extension. After that, only the hash lives in Mongo. */
export async function mintExtensionToken(args: { userId: string; userEmail: string }): Promise<{
  token: string;
  status: ExtensionTokenStatus;
}> {
  const raw = 'cao_' + randomBytes(32).toString('hex');
  const tokenPrefix = raw.slice(0, 12) + '…';
  const tokenHash   = hash(raw);
  const now = new Date();
  await (await col()).updateOne(
    { _id: args.userId },
    {
      $set: {
        tokenHash,
        tokenPrefix,
        createdAt:  now,
        lastUsedAt: null,
        userEmail:  args.userEmail,
      },
    },
    { upsert: true },
  );
  return {
    token:  raw,
    status: {
      configured:  true,
      tokenPrefix,
      createdAt:   now.toISOString(),
      lastUsedAt:  null,
    },
  };
}

export async function revokeExtensionToken(userId: string): Promise<boolean> {
  const result = await (await col()).deleteOne({ _id: userId });
  return result.deletedCount > 0;
}

export interface VerifiedExtensionToken {
  userId:    string;
  userEmail: string;
}

/** Verify a raw bearer token sent by the extension and bump lastUsedAt.
 *  Returns the owning user info if valid; null otherwise. */
export async function verifyExtensionToken(rawToken: string): Promise<VerifiedExtensionToken | null> {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const expectedPrefix = 'cao_';
  if (!rawToken.startsWith(expectedPrefix)) return null;
  const candidateHash = hash(rawToken);
  // Constant-time compare against every active token. With one token per
  // operator and a handful of operators total, this is fine. If the
  // operator count grows past O(100) we'd index by a token-id derived
  // from the prefix instead.
  const all = await (await col()).find({}).toArray();
  for (const doc of all) {
    const stored   = Buffer.from(doc.tokenHash, 'hex');
    const provided = Buffer.from(candidateHash,  'hex');
    if (stored.length === provided.length && timingSafeEqual(stored, provided)) {
      // Async bump; don't gate the response on it.
      (await col()).updateOne({ _id: doc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
      return { userId: doc._id, userEmail: doc.userEmail };
    }
  }
  return null;
}

// ─── Session-cookie-as-bearer ─────────────────────────────────────────────
//
// The Chrome extension authenticates by forwarding the operator's CAO
// session cookie (`connect.sid`) as `Authorization: Bearer …`. This lets
// the extension authenticate without minting a separate token — the
// operator is already signed in to CAO via Google OAuth.
//
// Express-session signs the cookie value as `s:<sid>.<sig>` (after a
// URL-decode pass the browser does). `cookie-signature.unsign()` verifies
// the signature using the same SESSION_SECRET env var that signs them on
// the way out, and returns the bare session id.
//
// Once unsigned, we look the session up in the same Mongo store
// express-session uses, validate the user, and return it.

export interface VerifiedSessionUser {
  userId:    string;
  userEmail: string;
  /** Full express-session.user shape so callers that previously read
   *  req.session.user can keep working unchanged. */
  raw: { userId: string; name?: string; email?: string };
}

/** Verify a Bearer token that's actually a signed express-session cookie
 *  value (the URL-decoded form, like `s:abc123.signature…`). Returns the
 *  session's `user` field if valid; null otherwise. */
export async function verifySessionCookieBearer(rawValue: string): Promise<VerifiedSessionUser | null> {
  if (!rawValue || typeof rawValue !== 'string') return null;
  // The browser sends the cookie URL-encoded; the extension reads via
  // chrome.cookies which returns it as-is (unencoded). Handle both —
  // strip a leading `s:` after URL-decoding if needed.
  let candidate = rawValue;
  if (candidate.startsWith('s%3A')) candidate = decodeURIComponent(candidate);
  if (!candidate.startsWith('s:')) return null;

  const secret = process.env.SESSION_SECRET || 'cao-platform-secret-change-me';
  const sid = (signature as any).unsign(candidate.slice(2), secret);
  if (sid === false || typeof sid !== 'string') return null;

  // Look up the session in the same Mongo collection express-session
  // writes to. We avoid a circular dependency on the live MongoStore
  // instance by querying the raw collection.
  try {
    const sess = await (await getDb()).collection('sessions').findOne({ _id: sid as any });
    if (!sess) return null;
    // express-session stores `session` as a JSON string field on the doc.
    let parsed: any;
    if (typeof (sess as any).session === 'string') {
      try { parsed = JSON.parse((sess as any).session); } catch { return null; }
    } else {
      parsed = (sess as any).session ?? sess;
    }
    const user = parsed?.user;
    if (!user || !user.userId) return null;
    return {
      userId:    user.userId,
      userEmail: user.email ?? user.userId,
      raw:       { userId: user.userId, name: user.name, email: user.email },
    };
  } catch {
    return null;
  }
}
