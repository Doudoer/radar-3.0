import type { Pool, RowDataPacket } from 'mysql2/promise';

export const WEB_REQUEST_TYPES = ['part_lookup', 'cart_reservation', 'yard_pull'] as const;
export type WebRequestType = (typeof WEB_REQUEST_TYPES)[number];

export const WEB_REQUEST_STATUSES = ['nueva', 'contactada', 'cotizada', 'convertida', 'cerrada'] as const;
export type WebRequestStatus = (typeof WEB_REQUEST_STATUSES)[number];

export interface WebRequestItem {
  partId?: string;
  name: string;
  oem?: string;
  quantity: number;
  unitPrice?: number;
}

export interface WebRequestInput {
  type: WebRequestType;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  vehicle: string | null;
  part: string | null;
  vin: string | null;
  oem: string | null;
  fulfillment: string | null;
  shippingAddress: string | null;
  donorInfo: string | null;
  message: string | null;
  items: WebRequestItem[];
}

export interface WebRequestRecord extends WebRequestInput {
  id: number;
  code: string;
  status: WebRequestStatus;
  adminNotes: string | null;
  assignedUserId: number | null;
  orderId: string | null;
  createdAt: string;
  updatedAt: string;
}

const MAX_ITEMS = 25;
const FULFILLMENTS = new Set(['will_call', 'freight', 'parcel']);

const text = (value: unknown, max: number): string => {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
};

const optionalText = (value: unknown, max: number): string | null => {
  const clean = text(value, max);
  return clean || null;
};

export const normalizePhone = (value: unknown): string => {
  const raw = typeof value === 'string' ? value : '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return '';
  return raw.trim().slice(0, 40);
};

const normalizeItems = (value: unknown): WebRequestItem[] => {
  if (!Array.isArray(value)) return [];
  const items: WebRequestItem[] = [];
  for (const entry of value.slice(0, MAX_ITEMS)) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const name = text(row.name, 160);
    const quantity = Number(row.quantity);
    if (!name) continue;
    items.push({
      partId: optionalText(row.partId, 64) ?? undefined,
      name,
      oem: optionalText(row.oem, 64) ?? undefined,
      quantity: Number.isFinite(quantity) ? Math.min(99, Math.max(1, Math.trunc(quantity))) : 1,
      unitPrice: Number.isFinite(Number(row.unitPrice)) ? Math.max(0, Number(row.unitPrice)) : undefined,
    });
  }
  return items;
};

export type WebRequestValidationResult =
  | { ok: true; value: WebRequestInput }
  | { ok: false; message: string };

export const validateWebRequestPayload = (payload: unknown): WebRequestValidationResult => {
  if (!payload || typeof payload !== 'object') return { ok: false, message: 'Solicitud inválida.' };
  const body = payload as Record<string, unknown>;
  const type = String(body.type ?? '') as WebRequestType;
  if (!WEB_REQUEST_TYPES.includes(type)) return { ok: false, message: 'Tipo de solicitud inválido.' };

  const customerName = text(body.customerName, 160);
  if (customerName.length < 2) return { ok: false, message: 'Escribe tu nombre o el de tu taller.' };

  const customerPhone = normalizePhone(body.customerPhone);
  if (!customerPhone) return { ok: false, message: 'Escribe un teléfono válido de 10 dígitos.' };

  const rawEmail = optionalText(body.customerEmail, 190);
  if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
    return { ok: false, message: 'El correo electrónico no es válido.' };
  }

  const vehicle = optionalText(body.vehicle, 190);
  const part = optionalText(body.part, 190);
  const vin = optionalText(body.vin, 64);
  const oem = optionalText(body.oem, 64);
  const donorInfo = optionalText(body.donorInfo, 190);
  const items = normalizeItems(body.items);
  const fulfillmentRaw = optionalText(body.fulfillment, 32);
  const fulfillment = fulfillmentRaw && FULFILLMENTS.has(fulfillmentRaw) ? fulfillmentRaw : null;

  if (type === 'part_lookup' && (!vehicle || !part)) {
    return { ok: false, message: 'Indica el vehículo y la pieza que buscas.' };
  }
  if (type === 'cart_reservation' && items.length === 0) {
    return { ok: false, message: 'El carrito está vacío.' };
  }
  if (type === 'yard_pull' && (!donorInfo || !part)) {
    return { ok: false, message: 'Selecciona al menos un ensamble o escribe la pieza que buscas.' };
  }

  return {
    ok: true,
    value: {
      type,
      customerName,
      customerPhone,
      customerEmail: rawEmail,
      vehicle,
      part,
      vin,
      oem,
      fulfillment,
      shippingAddress: fulfillment === 'freight' ? optionalText(body.shippingAddress, 255) : null,
      donorInfo,
      message: optionalText(body.message, 1000),
      items,
    },
  };
};

const mapRow = (row: RowDataPacket): WebRequestRecord => {
  let items: WebRequestItem[] = [];
  if (Array.isArray(row.items)) items = normalizeItems(row.items);
  else if (typeof row.items === 'string') {
    try {
      items = normalizeItems(JSON.parse(row.items));
    } catch {
      items = [];
    }
  }
  return {
    id: Number(row.id),
    code: String(row.code ?? ''),
    type: row.type as WebRequestType,
    customerName: String(row.customer_name ?? ''),
    customerPhone: String(row.customer_phone ?? ''),
    customerEmail: row.customer_email ?? null,
    vehicle: row.vehicle ?? null,
    part: row.part ?? null,
    vin: row.vin ?? null,
    oem: row.oem ?? null,
    fulfillment: row.fulfillment ?? null,
    shippingAddress: row.shipping_address ?? null,
    donorInfo: row.donor_info ?? null,
    message: row.message ?? null,
    items,
    status: row.status as WebRequestStatus,
    adminNotes: row.admin_notes ?? null,
    assignedUserId: row.assigned_user_id ?? null,
    orderId: row.order_id ?? null,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
};

export const createWebRequest = async (pool: Pool, input: WebRequestInput): Promise<WebRequestRecord> => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [result] = await connection.query(
      `INSERT INTO web_requests
        (type, customer_name, customer_phone, customer_email, vehicle, part, vin, oem,
         fulfillment, shipping_address, donor_info, message, items)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.type,
        input.customerName,
        input.customerPhone,
        input.customerEmail,
        input.vehicle,
        input.part,
        input.vin,
        input.oem,
        input.fulfillment,
        input.shippingAddress,
        input.donorInfo,
        input.message,
        input.items.length ? JSON.stringify(input.items) : null,
      ],
    );
    const insertId = Number((result as { insertId?: number }).insertId);
    await connection.query("UPDATE web_requests SET code = CONCAT('WEB-', LPAD(id, 4, '0')) WHERE id = ?", [insertId]);
    const [rows] = await connection.query<RowDataPacket[]>('SELECT * FROM web_requests WHERE id = ?', [insertId]);
    await connection.commit();
    return mapRow(rows[0]);
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

export interface WebRequestCounts {
  nueva: number;
  contactada: number;
  cotizada: number;
  convertida: number;
  cerrada: number;
  total: number;
}

export const emptyWebRequestCounts = (): WebRequestCounts => ({
  nueva: 0,
  contactada: 0,
  cotizada: 0,
  convertida: 0,
  cerrada: 0,
  total: 0,
});

export const readWebRequestCounts = async (pool: Pool): Promise<WebRequestCounts> => {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT status, COUNT(*) AS total FROM web_requests GROUP BY status',
  );
  const counts = emptyWebRequestCounts();
  for (const row of rows) {
    const status = String(row.status) as WebRequestStatus;
    const total = Number(row.total) || 0;
    if (WEB_REQUEST_STATUSES.includes(status)) counts[status] = total;
    counts.total += total;
  }
  return counts;
};

export interface ListWebRequestsOptions {
  status?: WebRequestStatus | 'all';
  query?: string;
  limit?: number;
  offset?: number;
}

export const listWebRequests = async (pool: Pool, options: ListWebRequestsOptions = {}) => {
  const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const where: string[] = [];
  const params: unknown[] = [];
  if (options.status && options.status !== 'all') {
    where.push('status = ?');
    params.push(options.status);
  }
  const query = (options.query ?? '').trim();
  if (query) {
    where.push('(code LIKE ? OR customer_name LIKE ? OR customer_phone LIKE ? OR vehicle LIKE ? OR part LIKE ? OR donor_info LIKE ?)');
    const like = `%${query.slice(0, 80)}%`;
    params.push(like, like, like, like, like, like);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT * FROM web_requests ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  const counts = await readWebRequestCounts(pool);
  return { requests: rows.map(mapRow), counts };
};

export const getWebRequest = async (pool: Pool, id: number): Promise<WebRequestRecord | null> => {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM web_requests WHERE id = ?', [id]);
  return rows[0] ? mapRow(rows[0]) : null;
};

export type WebRequestUpdateResult =
  | { ok: true; request: WebRequestRecord; previous: WebRequestRecord }
  | { ok: false; message: string; status?: number };

export const updateWebRequest = async (
  pool: Pool,
  id: number,
  patch: unknown,
): Promise<WebRequestUpdateResult> => {
  const previous = await getWebRequest(pool, id);
  if (!previous) return { ok: false, message: 'Solicitud no encontrada.', status: 404 };
  if (!patch || typeof patch !== 'object') return { ok: false, message: 'Datos inválidos.' };
  const body = patch as Record<string, unknown>;

  const sets: string[] = [];
  const params: unknown[] = [];

  if (body.status !== undefined) {
    const status = String(body.status) as WebRequestStatus;
    if (!WEB_REQUEST_STATUSES.includes(status)) return { ok: false, message: 'Estatus inválido.' };
    sets.push('status = ?');
    params.push(status);
  }
  if (body.adminNotes !== undefined) {
    sets.push('admin_notes = ?');
    params.push(optionalText(body.adminNotes, 2000));
  }
  if (body.assignedUserId !== undefined) {
    const value = Number(body.assignedUserId);
    sets.push('assigned_user_id = ?');
    params.push(Number.isFinite(value) && value > 0 ? Math.trunc(value) : null);
  }
  if (body.orderId !== undefined) {
    sets.push('order_id = ?');
    params.push(optionalText(body.orderId, 64));
  }

  if (!sets.length) return { ok: true, request: previous, previous };

  await pool.query(`UPDATE web_requests SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
  const request = await getWebRequest(pool, id);
  return { ok: true, request: request ?? previous, previous };
};
