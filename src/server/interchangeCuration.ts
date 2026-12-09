import type { RowDataPacket } from 'mysql2/promise';
import type {
  CompatibleVehicleItem,
  InterchangeCurationDetail,
  InterchangeCurationFilter,
  InterchangeCurationList,
} from '../types';
import { normalizePartType } from './interchange';
import { getVinEngineDigit } from './vinEngineCode';

// Curaduría manual de interchange: el administrador abre cada venta histórica,
// consulta Car-Part por su cuenta y registra los vehículos compatibles. Estas
// capturas viven en interchange_entries, separadas de orders.yard_compatibility.

export interface CurationQuery {
  (sql: string, values?: unknown[]): Promise<[RowDataPacket[], unknown]>;
}

const SOLD_STATUSES = ['Entregado', 'Pagado'];
const MAX_LIMIT = 500;
const MAX_VEHICLES = 300;

const cleanText = (value: unknown): string =>
  String(value ?? '').replace(/\s+/g, ' ').trim();

const parseYear = (value: unknown): number | null => {
  const year = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(year) && year >= 1900 && year <= 2100 ? year : null;
};

const escapeLikePattern = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`);

export const sanitizeInterchangeVehicles = (raw: unknown[]): CompatibleVehicleItem[] => {
  const merged = new Map<string, CompatibleVehicleItem>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const source = item as Record<string, unknown>;
    const make = cleanText(source.make).slice(0, 60);
    const model = cleanText(source.model).slice(0, 60);
    if (!make || !model) continue;
    const from = parseYear(source.yearFrom) ?? parseYear(source.yearTo);
    const to = parseYear(source.yearTo) ?? parseYear(source.yearFrom);
    if (from === null || to === null) continue;
    const yearFrom = Math.min(from, to);
    const yearTo = Math.max(from, to);
    const notes = cleanText(source.notes).slice(0, 300);
    const key = `${make.toLowerCase()}|${model.toLowerCase()}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { make, model, yearFrom, yearTo, ...(notes ? { notes } : {}) });
      continue;
    }
    existing.yearFrom = Math.min(existing.yearFrom, yearFrom);
    existing.yearTo = Math.max(existing.yearTo, yearTo);
    if (!existing.notes && notes) existing.notes = notes;
  }
  return Array.from(merged.values()).slice(0, MAX_VEHICLES);
};

const parseStoredVehicles = (value: unknown): CompatibleVehicleItem[] => {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    if (!value.trim()) return [];
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return sanitizeInterchangeVehicles(parsed);
};

const toIso = (value: unknown): string | null => {
  if (!value) return null;
  const date = new Date(value as string | number | Date);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

interface CurationListRow extends RowDataPacket {
  id: number;
  order_code: string | null;
  status: string | null;
  year: unknown;
  brand: string | null;
  model: string | null;
  sub_model: string | null;
  product_type: string | null;
  product_specs: string | null;
  entry_order_id: number | null;
  compatible_vehicles: unknown;
  entry_updated_at: unknown;
}

interface CurationDetailRow extends RowDataPacket {
  id: number;
  order_code: string | null;
  status: string | null;
  created_at: unknown;
  year: unknown;
  brand: string | null;
  model: string | null;
  sub_model: string | null;
  vin_nr: string | null;
  color: string | null;
  mileage: unknown;
  transmission_type: string | null;
  product_type: string | null;
  product_specs: string | null;
  stock_nr: string | null;
  description: string | null;
  entry_order_id: number | null;
  compatible_vehicles: unknown;
  entry_updated_at: unknown;
}

export const listInterchangeOrders = async (
  runQuery: CurationQuery,
  options: { limit?: number; offset?: number; q?: string; filter?: InterchangeCurationFilter } = {},
): Promise<InterchangeCurationList> => {
  const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? 200)), MAX_LIMIT);
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const filter = options.filter ?? 'all';
  const conditions = ['o.deleted_at IS NULL', 'o.status IN (?)'];
  const params: (string | number | string[])[] = [SOLD_STATUSES];
  const search = options.q?.trim();
  if (search) {
    const like = `%${escapeLikePattern(search)}%`;
    conditions.push(`(o.order_code LIKE ? OR o.vin_nr LIKE ? OR o.brand LIKE ? OR o.model LIKE ?
      OR o.product_type LIKE ? OR CONCAT_WS(' ', o.year, o.brand, o.model) LIKE ?)`);
    params.push(like, like, like, like, like, like);
  }
  if (filter === 'pending') conditions.push('ie.order_id IS NULL');
  if (filter === 'captured') conditions.push('ie.order_id IS NOT NULL');

  const [rows] = await runQuery(
    `SELECT o.id, o.order_code, o.status, o.year, o.brand, o.model, o.sub_model,
       o.product_type, o.product_specs,
       ie.order_id AS entry_order_id, ie.compatible_vehicles, ie.updated_at AS entry_updated_at
     FROM orders o
     LEFT JOIN interchange_entries ie ON ie.order_id = o.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY (ie.order_id IS NOT NULL) ASC, o.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit + 1, offset],
  );

  const [countRows] = await runQuery(
    `SELECT COUNT(*) AS total, COALESCE(SUM(ie.order_id IS NOT NULL), 0) AS captured
     FROM orders o
     LEFT JOIN interchange_entries ie ON ie.order_id = o.id
     WHERE o.deleted_at IS NULL AND o.status IN (?)`,
    [SOLD_STATUSES],
  );
  const countRow = countRows[0] as RowDataPacket | undefined;

  const page = rows as CurationListRow[];
  return {
    orders: page.slice(0, limit).map((row) => {
      const vehicles = parseStoredVehicles(row.compatible_vehicles);
      return {
        id: String(row.id),
        code: row.order_code || String(row.id),
        status: row.status || '',
        year: parseYear(row.year),
        make: row.brand || '',
        model: row.model || '',
        trim: row.sub_model || '',
        partType: normalizePartType(row.product_type),
        productSpecs: row.product_specs || '',
        captured: row.entry_order_id !== null && row.entry_order_id !== undefined,
        vehicleCount: vehicles.length,
        updatedAt: toIso(row.entry_updated_at),
      };
    }),
    counts: {
      total: Number(countRow?.total) || 0,
      captured: Number(countRow?.captured) || 0,
    },
    nextOffset: page.length > limit ? offset + limit : null,
  };
};

export const getInterchangeOrder = async (
  runQuery: CurationQuery,
  orderRef: string,
): Promise<InterchangeCurationDetail | null> => {
  const [rows] = await runQuery(
    `SELECT o.id, o.order_code, o.status, o.created_at, o.year, o.brand, o.model, o.sub_model,
       o.vin_nr, o.color, o.mileage, o.transmission_type,
       o.product_type, o.product_specs, o.stock_nr, o.description,
       ie.order_id AS entry_order_id, ie.compatible_vehicles, ie.updated_at AS entry_updated_at
     FROM orders o
     LEFT JOIN interchange_entries ie ON ie.order_id = o.id
     WHERE (o.id = ? OR o.order_code = ?) AND o.deleted_at IS NULL
     LIMIT 1`,
    [orderRef, orderRef],
  );
  const row = rows[0] as CurationDetailRow | undefined;
  if (!row) return null;

  const captured = row.entry_order_id !== null && row.entry_order_id !== undefined;
  return {
    id: String(row.id),
    code: row.order_code || String(row.id),
    status: row.status || '',
    createdAt: toIso(row.created_at),
    vehicle: {
      vin: row.vin_nr || '',
      engineDigit: getVinEngineDigit(row.vin_nr || '', row.brand || ''),
      year: parseYear(row.year),
      make: row.brand || '',
      model: row.model || '',
      trim: row.sub_model || '',
      color: row.color || '',
      mileage: row.mileage === null || row.mileage === undefined ? '' : String(row.mileage),
      transmission: row.transmission_type || '',
    },
    part: {
      type: normalizePartType(row.product_type),
      specs: row.product_specs || '',
      description: row.description || '',
      stockNumber: row.stock_nr || '',
    },
    entry: captured
      ? {
          compatibleVehicles: parseStoredVehicles(row.compatible_vehicles),
          updatedAt: toIso(row.entry_updated_at),
        }
      : null,
    captured,
  };
};

export const saveInterchangeEntry = async (
  runQuery: CurationQuery,
  orderRef: string,
  vehicles: CompatibleVehicleItem[],
  userId: number | null,
): Promise<{ orderId: number; orderCode: string; vehicles: CompatibleVehicleItem[] } | null> => {
  const [rows] = await runQuery(
    'SELECT id, order_code FROM orders WHERE (id = ? OR order_code = ?) AND deleted_at IS NULL LIMIT 1',
    [orderRef, orderRef],
  );
  const order = rows[0] as RowDataPacket | undefined;
  if (!order) return null;

  const sanitized = sanitizeInterchangeVehicles(vehicles);
  await runQuery(
    `INSERT INTO interchange_entries (order_id, compatible_vehicles, created_by, updated_by)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE compatible_vehicles = VALUES(compatible_vehicles), updated_by = VALUES(updated_by)`,
    [Number(order.id), JSON.stringify(sanitized), userId, userId],
  );

  return {
    orderId: Number(order.id),
    orderCode: String(order.order_code || order.id),
    vehicles: sanitized,
  };
};
