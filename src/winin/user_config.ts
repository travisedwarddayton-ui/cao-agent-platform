// Deployment-wide designation of which linked email account supplies
// deposit emails. Singleton — one record per deployment, stored in the
// `winin_deposit_source` collection at _id = "source".
//
// The authenticated user who sets it becomes the "ops user" on whose
// behalf the worker reads the inbox: the Gmail OAuth tokens live in the
// MongoDB `oauth_tokens` collection (see docs/oauth-tokens.md) and the
// worker's fetches use that same userId/accountId pair. Scope is
// intentionally MVP — if Winin later needs separate operators per LOB,
// this collection grows a secondary index.

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';

export const WININ_DEPOSIT_SOURCE_COLLECTION = 'winin_deposit_source';

export interface WininDepositSource {
  _id:       'source';         // literal — enforces singleton
  userId:    string;           // owner of the OAuth token (also the Composio user_id)
  accountId: string;           // accountId from EmailAccountDoc (synthetic for composio)
  address:   string;           // the email address, for display
  provider:  string;           // 'gmail' | 'outlook'
  /** Where the tokens/reads live. 'oauth' (default) = cao's own Google OAuth +
   *  googleapis. 'composio' = Composio's verified app holds the tokens and cao
   *  reads/replies via Composio's Gmail tools (no "unverified app" screen). */
  backend?:  'oauth' | 'composio';
  setAt:     Date;
}

export async function wininDepositSourceCol(): Promise<Collection<WininDepositSource>> {
  return (await getDb()).collection<WininDepositSource>(WININ_DEPOSIT_SOURCE_COLLECTION);
}

export async function getWininDepositSource(): Promise<WininDepositSource | null> {
  const col = await wininDepositSourceCol();
  return col.findOne({ _id: 'source' });
}

export async function setWininDepositSource(
  source: Omit<WininDepositSource, '_id' | 'setAt'>,
): Promise<WininDepositSource> {
  if (!source.userId)    throw new Error('userId is required');
  if (!source.accountId) throw new Error('accountId is required');
  if (!source.address)   throw new Error('address is required');
  if (!source.provider)  throw new Error('provider is required');
  const col = await wininDepositSourceCol();
  const now = new Date();
  const doc: WininDepositSource = {
    _id: 'source',
    ...source,
    setAt: now,
  };
  await col.replaceOne({ _id: 'source' }, doc, { upsert: true });
  return doc;
}

export async function clearWininDepositSource(): Promise<void> {
  const col = await wininDepositSourceCol();
  await col.deleteOne({ _id: 'source' });
}
