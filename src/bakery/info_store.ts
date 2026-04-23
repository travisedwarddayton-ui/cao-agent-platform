// Per-bakery restaurant info. One Mongo collection per bakery, named
// `bakery_<slug>_info`. Each collection holds exactly one document
// (`_id: "info"`) with the restaurant metadata: address, timezone,
// currency, management group, first-business-date.
//
// One-doc-per-collection looks wasteful but keeps the per-bakery model
// uniform — every "what do I know about Coral Way?" query is one db.coll
// access by collection name. Cost is trivial: 15 docs total.
//
// Refreshed on the backfill tier (60 min). Restaurant metadata is static
// for practical purposes — the refresh exists so renames or address
// corrections propagate within an hour.

import type { Collection } from 'mongodb';
import { getDb } from '../db/mongo.js';
import { eachBakeryLocation, locationSlug } from './labor_store.js';
import type { ToastRestaurantInfo } from '../toast/client.js';

export interface RestaurantInfoDoc {
  _id:                  'info';            // singleton
  restaurantGuid:       string;
  location:             string;            // CAO short name
  toastLocationName:    string;            // Toast's "locationName" field
  timeZone:             string;
  currencyCode:         string;
  firstBusinessDate:    number | null;
  managementGroupGuid:  string | null;
  address1:             string;
  city:                 string;
  stateCode:            string;
  zipCode:              string;
  fetchedAt:            Date;
}

export function infoCollectionName(location: string): string {
  return `bakery_${locationSlug(location)}_info`;
}

export async function infoCol(location: string): Promise<Collection<RestaurantInfoDoc>> {
  return (await getDb()).collection<RestaurantInfoDoc>(infoCollectionName(location));
}

export async function ensureInfoIndexes(): Promise<void> {
  const db = await getDb();
  // Single-doc collection — only the default _id index is needed. We still
  // call createIndex on _id explicitly so the collection materializes even
  // before the first ingest writes a doc.
  for (const b of eachBakeryLocation()) {
    const c = db.collection<RestaurantInfoDoc>(infoCollectionName(b.name));
    await c.createIndex({ _id: 1 });
  }
  console.log(`[info] Indexes ensured on ${eachBakeryLocation().length} per-bakery collections`);
}

export function infoFromToast(r: ToastRestaurantInfo, location: string, restaurantGuid: string): RestaurantInfoDoc {
  return {
    _id:                  'info',
    restaurantGuid,
    location,
    toastLocationName:    r.general?.locationName ?? r.general?.name ?? '',
    timeZone:             r.general?.timeZone ?? '',
    currencyCode:         r.general?.currencyCode ?? 'USD',
    firstBusinessDate:    r.general?.firstBusinessDate ?? null,
    managementGroupGuid:  r.general?.managementGroupGuid ?? null,
    address1:             r.location?.address1 ?? '',
    city:                 r.location?.city ?? '',
    stateCode:            r.location?.stateCode ?? '',
    zipCode:              r.location?.zipCode ?? '',
    fetchedAt:            new Date(),
  };
}

export async function upsertInfo(doc: RestaurantInfoDoc): Promise<void> {
  const col = await infoCol(doc.location);
  await col.replaceOne({ _id: 'info' }, doc, { upsert: true });
}

export async function getInfo(location: string): Promise<RestaurantInfoDoc | null> {
  const col = await infoCol(location);
  return col.findOne({ _id: 'info' });
}
