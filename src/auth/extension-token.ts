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
