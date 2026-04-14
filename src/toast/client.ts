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

/** Fetch all orders for a business date (YYYYMMDD). Handles pagination via pageToken. */
export async function fetchOrders(restaurantGuid: string, businessDate: string): Promise<ToastOrder[]> {
  const all: ToastOrder[] = [];
  let pageToken: string | undefined;

  do {
    const url = `/orders/v2/ordersBulk?businessDate=${businessDate}${pageToken ? `&pageToken=${pageToken}` : ''}`;
    const data = await toastFetch(url, restaurantGuid) as any;
    const orders: ToastOrder[] = Array.isArray(data) ? data : (data.orders || []);
    all.push(...orders);
    pageToken = data.nextPageToken;
  } while (pageToken);

  return all;
}

export async function fetchMenu(restaurantGuid: string): Promise<ToastMenu> {
  return toastFetch('/menus/v2/menus', restaurantGuid);
}

export async function fetchEmployees(restaurantGuid: string): Promise<ToastEmployee[]> {
  return toastFetch('/labor/v1/employees', restaurantGuid);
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

export interface ToastMenu {
  restaurantGuid: string;
  menus: Array<{
    name: string;
    guid: string;
    groups: Array<{
      name: string;
      guid: string;
      items: Array<{
        name: string;
        guid: string;
        price: number;
        description?: string;
      }>;
    }>;
  }>;
}

export interface ToastEmployee {
  guid: string;
  firstName: string;
  lastName: string;
  email?: string;
  jobReferences?: Array<{ title: string; wageBased?: boolean }>;
}
