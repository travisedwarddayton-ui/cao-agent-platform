// Toast employee directory ingest — fetches /labor/v1/employees per bakery
// and upserts into per-bakery Mongo collections. Concurrency 5 to match
// orders/labor ingest (shared Toast token bucket).

import { fetchEmployees, RESTAURANTS } from '../toast/client.js';
import { employeeFromToast, upsertEmployees } from './employees_store.js';

const PER_LOCATION_CONCURRENCY = 5;

export interface EmployeesIngestResult {
  location:      string;
  fetched:       number;
  upserts:       number;
  modifications: number;
  error:         string | null;
}

export async function ingestLocationEmployees(
  location: string,
  restaurantGuid: string,
): Promise<EmployeesIngestResult> {
  try {
    const raw  = await fetchEmployees(restaurantGuid);
    const docs = raw.map(e => employeeFromToast(e, location, restaurantGuid));
    const { upserts, modifications } = await upsertEmployees(location, docs);
    return { location, fetched: docs.length, upserts, modifications, error: null };
  } catch (err: any) {
    return { location, fetched: 0, upserts: 0, modifications: 0, error: err.message ?? String(err) };
  }
}

export async function ingestAllBakeriesEmployees(): Promise<EmployeesIngestResult[]> {
  const all = Object.entries(RESTAURANTS);
  const out: EmployeesIngestResult[] = [];
  for (let i = 0; i < all.length; i += PER_LOCATION_CONCURRENCY) {
    const batch = all.slice(i, i + PER_LOCATION_CONCURRENCY);
    const results = await Promise.all(
      batch.map(([name, guid]) => ingestLocationEmployees(name, guid)),
    );
    out.push(...results);
  }
  return out;
}
