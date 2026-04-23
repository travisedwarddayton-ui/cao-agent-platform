// Toast restaurant-info ingest. One singleton doc per bakery collection.

import { fetchRestaurantInfo, RESTAURANTS } from '../toast/client.js';
import { infoFromToast, upsertInfo } from './info_store.js';

const PER_LOCATION_CONCURRENCY = 5;

export interface InfoIngestResult {
  location: string;
  ok:       boolean;
  error:    string | null;
}

export async function ingestLocationInfo(location: string, restaurantGuid: string): Promise<InfoIngestResult> {
  try {
    const r = await fetchRestaurantInfo(restaurantGuid);
    const doc = infoFromToast(r, location, restaurantGuid);
    await upsertInfo(doc);
    return { location, ok: true, error: null };
  } catch (err: any) {
    return { location, ok: false, error: err.message ?? String(err) };
  }
}

export async function ingestAllBakeriesInfo(): Promise<InfoIngestResult[]> {
  const all = Object.entries(RESTAURANTS);
  const out: InfoIngestResult[] = [];
  for (let i = 0; i < all.length; i += PER_LOCATION_CONCURRENCY) {
    const batch = all.slice(i, i + PER_LOCATION_CONCURRENCY);
    const results = await Promise.all(batch.map(([name, guid]) => ingestLocationInfo(name, guid)));
    out.push(...results);
  }
  return out;
}
