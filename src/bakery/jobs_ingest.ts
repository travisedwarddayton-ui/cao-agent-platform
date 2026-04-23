// Toast job-title catalog ingest. One pass per bakery; concurrency 5 to
// match other Toast ingests sharing the same token bucket.

import { fetchJobs, RESTAURANTS } from '../toast/client.js';
import { jobFromToast, upsertJobs } from './jobs_store.js';

const PER_LOCATION_CONCURRENCY = 5;

export interface JobsIngestResult {
  location:      string;
  fetched:       number;
  upserts:       number;
  modifications: number;
  error:         string | null;
}

export async function ingestLocationJobs(location: string, restaurantGuid: string): Promise<JobsIngestResult> {
  try {
    const raw  = await fetchJobs(restaurantGuid);
    const docs = raw.map(j => jobFromToast(j, location, restaurantGuid));
    const { upserts, modifications } = await upsertJobs(location, docs);
    return { location, fetched: docs.length, upserts, modifications, error: null };
  } catch (err: any) {
    return { location, fetched: 0, upserts: 0, modifications: 0, error: err.message ?? String(err) };
  }
}

export async function ingestAllBakeriesJobs(): Promise<JobsIngestResult[]> {
  const all = Object.entries(RESTAURANTS);
  const out: JobsIngestResult[] = [];
  for (let i = 0; i < all.length; i += PER_LOCATION_CONCURRENCY) {
    const batch = all.slice(i, i + PER_LOCATION_CONCURRENCY);
    const results = await Promise.all(batch.map(([name, guid]) => ingestLocationJobs(name, guid)));
    out.push(...results);
  }
  return out;
}
