export interface WebRequestPayload {
  type: 'part_lookup' | 'cart_reservation' | 'yard_pull';
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  vehicle?: string;
  part?: string;
  vin?: string;
  oem?: string;
  fulfillment?: 'will_call' | 'freight' | 'parcel';
  shippingAddress?: string;
  donorInfo?: string;
  message?: string;
  items?: { partId?: string; name: string; oem?: string; quantity: number; unitPrice?: number }[];
}

export interface WebRequestReceipt {
  id: number;
  code: string;
}

let csrfToken: string | null = null;
let csrfRequest: Promise<string> | undefined;

const getCsrfToken = (): Promise<string> => {
  if (csrfToken) return Promise.resolve(csrfToken);
  if (!csrfRequest) {
    csrfRequest = fetch('/api/auth/csrf', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('security');
        const body: { token?: string } = await response.json();
        if (!body.token) throw new Error('security');
        csrfToken = body.token;
        return csrfToken;
      })
      .finally(() => { csrfRequest = undefined; });
  }
  return csrfRequest;
};

const post = async (payload: WebRequestPayload) => {
  const token = await getCsrfToken();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    return await fetch('/api/public/part-requests', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
};

export const submitWebRequest = async (payload: WebRequestPayload): Promise<WebRequestReceipt> => {
  let response = await post(payload);
  if (response.status === 403) {
    const body = await response.clone().json().catch(() => ({}));
    if (body?.code === 'CSRF_INVALID') {
      csrfToken = null;
      response = await post(payload);
    }
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body?.message === 'string' ? body.message : 'request_failed');
  }
  const body = await response.json().catch(() => ({}));
  if (!body?.code) throw new Error('request_failed');
  return { id: Number(body.id) || 0, code: String(body.code) };
};

export interface PublicCatalogPart {
  id: number;
  partType: string;
  category: 'engines' | 'transmissions' | 'other';
  year: string;
  brand: string;
  model: string;
  vin: string | null;
  engineSpecs: string | null;
  palletNumber: string | null;
  location: string | null;
  price: number;
  photoUrl: string | null;
  yearFrom: string | null;
  yearTo: string | null;
  exactYearOnly: boolean;
  notes: string | null;
  updatedAt: string;
}

export const fetchPublicParts = async (): Promise<PublicCatalogPart[]> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6_000);
  try {
    const response = await fetch('/api/public/parts', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const body: { parts?: PublicCatalogPart[] } = await response.json();
    return Array.isArray(body.parts) ? body.parts : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
};
