// Toast POS API client — authentication + data fetching
// All 15 CAO Bakery locations, concurrent fetches, auto token refresh

const BASE = 'https://ws-api.toasttab.com';
const CLIENT_ID = '8jqDjshf3jKzq6aM8es6jeLgS8iOPPFE';
const CLIENT_SECRET = 'g69euMemQ5iky2PGFbPGw-k30ReCnIJTxxtnGSYOhKrQ5_cN4T5kJLXHnHDlugZy';

export const RESTAURANTS: Record<string, string> = {
  'Kendall':       'd9d41244-4999-474a-aad8-3f0174a04577',
  'Quail Roost':   '00e527ae-8073-4d8b-94f0-fe4646aa2fe2',
  'Bird Road':     '3986b31d-c177-49f9-8a29-2e6d3cba5204',
  'Hollywood':     'de595764-97b9-4d9e-8141-d8aaf34d529c',
  'Islamorada':    'a0deddab-181f-44c1-8b8c-9108ebb1741b',
  'Flagler':       '5527828b-c458-428b-8a25-8e476fb420f6',
  'Tampa':         'a51bc824-034e-4627-b25d-9ab6735eb343',
  'N Miami Beach': '576c6b92-6e8d-46e4-9623-ba1090af8703',
  'Pinecrest':     '8e67691d-382d-4e67-822f-ebf364ee779f',
  'Miramar':       '86c987a8-4778-4aa9-8688-7e5edeced2f2',
  'Ft Lauderdale': 'bb6ea71d-3b50-407f-9ffc-146cee7b7862',
  'Hallandale':    'dc65f4d6-356b-44d9-8c93-907a98a412be',
  'Miami Beach':   '666affb4-6e35-4425-9895-ba871439d721',
  'Coral Way':     'a056cdfb-f36b-420d-bab1-d7bf8e437c74',
  'Sunset':        '9aa67604-7d05-49f2-a421-180df6f846c4',
};

let _token: string | null = null;
let _tokenExpiry = 0;
let _tokenPromise: Promise<string> | null = null; // deduplicates concurrent callers

export async function getToken(): Promise<string> {
  if (_token && Date.now() < _tokenExpiry) return _token;
  if (!_tokenPromise) {
    _tokenPromise = (async () => {
      const resp = await fetch(`${BASE}/authentication/v1/authentication/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          userAccessType: 'TOAST_MACHINE_CLIENT',
        }),
      });
      const data = await resp.json() as any;
      _token = data.token.accessToken;
      _tokenExpiry = Date.now() + (data.token.expiresIn - 300) * 1000;
      return _token!;
    })().finally(() => { _tokenPromise = null; });
  }
  return _tokenPromise;
}

async function toastFetch(path: string, restaurantGuid: string): Promise<any> {
  const token = await getToken();
  const resp = await fetch(`${BASE}${path}`, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Toast-Restaurant-External-ID': restaurantGuid,
    },
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({})) as any;
    throw new Error(`Toast API ${resp.status}: ${err.message || resp.statusText} — ${path}`);
  }
  return resp.json();
}

/** Fetch all orders for a business date (YYYYMMDD).
 *
 *  Toast paginates `/orders/v2/ordersBulk` via RFC-5988 Link headers with
 *  query params `?page=N&pageSize=100` (max page size 100). The original
 *  implementation read a `data.nextPageToken` that doesn't exist on this
 *  endpoint — silently capped every store at the first 100 orders, missing
 *  ~70-90% of revenue on busy days. Audit results 2026-04-23: Coral Way Sat
 *  had 752 real orders vs 100 ingested. We now iterate `?page=N` until a
 *  short page is returned (length < pageSize ⇒ last page). */
export async function fetchOrders(restaurantGuid: string, businessDate: string): Promise<ToastOrder[]> {
  const PAGE_SIZE = 100;
  const all: ToastOrder[] = [];
  let page = 1;
  for (;;) {
    const url = `/orders/v2/ordersBulk?businessDate=${businessDate}&pageSize=${PAGE_SIZE}&page=${page}`;
    const data = await toastFetch(url, restaurantGuid) as any;
    const orders: ToastOrder[] = Array.isArray(data) ? data : (data.orders || []);
    if (orders.length === 0) break;
    all.push(...orders);
    if (orders.length < PAGE_SIZE) break;
    page++;
    // Safety cap — no single restaurant-day should ever realistically exceed
    // 5,000 orders. If we hit it, the loop is broken; fail loudly.
    if (page > 50) {
      throw new Error(`fetchOrders: ${restaurantGuid} ${businessDate} exceeded 50 pages (${all.length} orders) — pagination loop suspected`);
    }
  }
  return all;
}

export async function fetchMenu(restaurantGuid: string): Promise<ToastMenu> {
  return toastFetch('/menus/v2/menus', restaurantGuid);
}

/** Fetch cash management entries for a business date (YYYYMMDD).
 *  Drawer close-outs, paid-ins/outs, deposits, no-sales — anything that
 *  moves cash in or out of the drawer outside of order payments.
 *  Used by DSS reconciliation to compute Expected Deposit. */
export async function fetchCashEntries(restaurantGuid: string, businessDate: string): Promise<ToastCashEntry[]> {
  const all: ToastCashEntry[] = [];
  let pageToken: string | undefined;

  do {
    const url = `/cashmgmt/v1/entries?businessDate=${businessDate}${pageToken ? `&pageToken=${pageToken}` : ''}`;
    const data = await toastFetch(url, restaurantGuid) as any;
    const entries: ToastCashEntry[] = Array.isArray(data) ? data : (data.entries || []);
    all.push(...entries);
    pageToken = data.nextPageToken;
  } while (pageToken);

  return all;
}

export async function fetchEmployees(restaurantGuid: string): Promise<ToastEmployee[]> {
  return toastFetch('/labor/v1/employees', restaurantGuid);
}

/** Fetch the job-title catalog for a restaurant (Cashier, Baker, Manager, …).
 *  Time entries reference these via jobReference.guid; without this lookup
 *  we can't translate a shift to a role. Low-churn — refresh hourly is fine. */
export async function fetchJobs(restaurantGuid: string): Promise<ToastJob[]> {
  return toastFetch('/labor/v1/jobs', restaurantGuid);
}

/** Fetch *scheduled* shifts (forecast) for a restaurant in a date range.
 *  Note: this endpoint takes startDate/endDate (ISO 8601 yyyy-MM-dd), NOT
 *  businessDate. Compare against TimeEntry actuals to compute schedule
 *  variance per location. */
export async function fetchScheduledShifts(restaurantGuid: string, startDateIso: string, endDateIso: string): Promise<ToastScheduledShift[]> {
  const data = await toastFetch(`/labor/v1/shifts?startDate=${startDateIso}&endDate=${endDateIso}`, restaurantGuid);
  return Array.isArray(data) ? data : [];
}

/** Fetch all clock-in/clock-out time entries for a business date (YYYYMMDD).
 *  Source of truth for labor cost — each entry has regularHours / overtimeHours
 *  and a per-shift hourlyWage that we multiply to derive cost. Entries with
 *  outDate=null are currently-clocked-in employees. Pagination unused here
 *  (the endpoint returns all entries for the date in one call). */
export async function fetchTimeEntries(restaurantGuid: string, businessDate: string): Promise<ToastTimeEntry[]> {
  const data = await toastFetch(`/labor/v1/timeEntries?businessDate=${businessDate}`, restaurantGuid);
  return Array.isArray(data) ? data : [];
}

export async function fetchRestaurantInfo(restaurantGuid: string): Promise<ToastRestaurantInfo> {
  return toastFetch(`/restaurants/v1/restaurants/${restaurantGuid}`, restaurantGuid);
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ToastRestaurantInfo {
  guid: string;
  general: {
    name: string;
    locationName: string;
    timeZone: string;
    currencyCode: string;
    firstBusinessDate: number;
    managementGroupGuid: string;
  };
  location: {
    address1: string;
    city: string;
    stateCode: string;
    zipCode: string;
  };
}

export interface ToastOrder {
  guid: string;
  businessDate: number;
  openedDate: string;
  closedDate?: string;
  paidDate?: string;
  voided: boolean;
  deleted: boolean;
  source: string;
  diningOption?: { name: string; guid: string };
  server?: { guid: string; firstName?: string; lastName?: string };
  table?: { name: string; guid: string };
  numberOfGuests?: number;
  checks: ToastCheck[];
  revenueCenter?: { name: string };
}

export interface ToastCheck {
  guid: string;
  amount: number;
  totalAmount: number;
  taxAmount: number;
  tipAmount?: number;
  appliedDiscounts?: Array<{ name: string; discountAmount: number }>;
  selections: ToastSelection[];
  payments: ToastPayment[];
}

export interface ToastSelection {
  guid: string;
  displayName: string;
  quantity: number;
  price: number;
  preDiscountPrice: number;
  voided: boolean;
  modifiers?: Array<{ displayName: string; price: number }>;
}

export interface ToastPayment {
  guid: string;
  type: 'CREDIT' | 'CASH' | 'GIFT_CARD' | 'OTHER';
  amount: number;
  tipAmount?: number;
}

/** Toast /menus/v2/menus response shape.
 *  IMPORTANT: Toast uses `menuGroups` and `menuItems` (camelCase), and
 *  menuGroups can nest. Earlier this interface declared `groups`/`items`
 *  which compiled fine but never matched runtime data → every MenuItem
 *  defaulted to category="Other". See getMenuCategoryMap in toast/ingest.ts. */
export interface ToastMenu {
  restaurantGuid: string;
  menus: Array<{
    name: string;
    guid: string;
    menuGroups: Array<ToastMenuGroup>;
  }>;
}

export interface ToastMenuGroup {
  name: string;
  guid: string;
  menuItems?: Array<ToastMenuItem>;
  menuGroups?: Array<ToastMenuGroup>;   // nested sub-categories
}

export interface ToastMenuItem {
  name: string;
  guid: string;
  price?: number;
  description?: string;
}

export interface ToastCashEntry {
  guid: string;
  businessDate: number;
  date?: string;
  type: string;
  amount: number;
  employee?: { guid: string };
  cashDrawer?: { guid: string };
  noSale?: boolean;
  reason?: { name?: string; guid?: string };
}

export interface ToastJob {
  guid: string;
  entityType: 'RestaurantJob';
  externalId: string | null;
  title: string;
  /** True when the job is paid by hourly wage (vs salary or non-wage). */
  wageBased: boolean;
  /** Default hourly wage when no per-employee override is set. */
  defaultWage: number | null;
  tipped: boolean;
  exemptFromBreakAttestation: boolean;
  deleted: boolean;
  deletedDate: string | null;
  createdDate: string;
  modifiedDate: string;
}

export interface ToastScheduledShift {
  guid: string;
  entityType: 'Shift';
  externalId: string | null;
  /** Calendar date the shift falls on (YYYYMMDD). */
  businessDate?: string | number;
  /** Scheduled clock-in / clock-out (ISO 8601). */
  inDate:  string;
  outDate: string;
  /** Optional break window scheduled inside the shift. */
  scheduledBreakInDate?:  string | null;
  scheduledBreakOutDate?: string | null;
  employee:      { guid: string; entityType: 'RestaurantUser'; externalId: string | null };
  jobReference:  { guid: string; entityType: 'RestaurantJob';  externalId: string | null };
  deleted: boolean;
  deletedDate: string | null;
  createdDate: string;
  modifiedDate: string;
}

export interface ToastTimeEntry {
  guid: string;
  entityType: 'TimeEntry';
  externalId: string | null;
  businessDate: string | number;            // Toast returns string YYYYMMDD
  inDate: string;                           // ISO 8601
  outDate: string | null;                   // null = currently clocked in
  regularHours: number;
  overtimeHours: number;
  hourlyWage: number;
  breaks: Array<{
    inDate: string; outDate: string | null;
    paid?: boolean; auditResponse?: string | null;
  }>;
  cashSales: number;
  nonCashSales: number;
  declaredCashTips: number | null;
  nonCashTips: number;
  cashGratuityServiceCharges: number;
  nonCashGratuityServiceCharges: number;
  tipsWithheld: number;
  autoClockedOut: boolean;
  deleted: boolean;
  deletedDate: string | null;
  createdDate: string;
  modifiedDate: string;
  employeeReference: { guid: string; entityType: 'RestaurantUser'; externalId: string | null };
  jobReference:      { guid: string; entityType: 'RestaurantJob';  externalId: string | null };
  shiftReference:    { guid: string; entityType: 'Shift';          externalId: string | null } | null;
}

export interface ToastEmployee {
  guid: string;
  firstName: string;
  lastName: string;
  email?: string;
  jobReferences?: Array<{ title: string; wageBased?: boolean }>;
}
