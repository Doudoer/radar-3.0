import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { normalizeAuthRole, roleIs, type Claims } from './auth';
import { readBody, sendJson } from './http';
import { recordAuditLog } from './audit';
import { statusFromDatabase, statusToDatabase } from './orders';
import {
  businessDate,
  computePromisedWindow,
  isValidDateText,
  validateAppointmentInput,
} from '../utils/businessCalendar';
import { queueAppointmentRescheduleNotice } from './deliveryReminderScheduler';

export type Queryable = Pick<Pool, 'query'> | Pick<PoolConnection, 'query'>;

type SqlParam = string | number | null;

const CLOSED_PROMISE_STATUSES = new Set(['cancelado', 'archivado', 'reembolsado']);
const CLOSED_APPOINTMENT_STATUSES = new Set(['cancelado', 'archivado', 'reembolsado', 'entregado']);

const calendarDateSchema = z.string().trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Indica una fecha válida (YYYY-MM-DD).')
  .refine((value) => isValidDateText(value), 'Indica una fecha válida (YYYY-MM-DD).');

export const businessHolidaySchema = z.object({
  date: calendarDateSchema,
  location: z.literal('NC', { error: 'La sede del feriado debe ser NC.' }).optional(),
  name: z.string().trim()
    .min(2, 'El nombre del feriado debe tener al menos 2 caracteres.')
    .max(120, 'El nombre del feriado no puede superar 120 caracteres.'),
  notes: z.string().trim().max(500, 'Las notas no pueden superar 500 caracteres.').optional(),
});

export const deliveryPromiseSchema = z.object({
  from: calendarDateSchema,
  date: calendarDateSchema,
  note: z.string().trim()
    .min(5, 'La nota debe explicar el motivo del cambio (mínimo 5 caracteres).')
    .max(500, 'La nota no puede superar 500 caracteres.'),
});

export const appointmentRequestSchema = z.object({
  status: z.enum(['confirmed', 'pending_confirmation'], {
    error: 'El estado de la cita debe ser confirmed o pending_confirmation.',
  }),
  date: z.string().nullable().optional(),
  time: z.string().nullable().optional(),
  modality: z.enum(['retiro_tienda', 'envio_domicilio'], {
    error: 'La modalidad debe ser retiro_tienda o envio_domicilio.',
  }).optional(),
  reason: z.string().max(500, 'El motivo no puede superar 500 caracteres.').optional(),
  customerNotes: z.string().max(1000, 'Las notas del cliente no pueden superar 1000 caracteres.').optional(),
});

const isAdminClaim = (claims: Claims) => normalizeAuthRole(claims.role) === 'admin';
const isOperatorClaim = (claims: Claims) => normalizeAuthRole(claims.role) === 'operator';
const isOrderOwner = (claims: Claims, order: RowDataPacket) => {
  const userId = Number(claims.sub);
  return Number.isFinite(userId) && order.user_id !== null && order.user_id !== undefined && Number(order.user_id) === userId;
};

const canManageDeliveryPromise = (claims: Claims, order: RowDataPacket) =>
  isAdminClaim(claims) || (isOrderOwner(claims, order) && isOperatorClaim(claims));

const canManageAppointment = (claims: Claims, order: RowDataPacket) =>
  isAdminClaim(claims)
  || (isOrderOwner(claims, order) && (isOperatorClaim(claims) || normalizeAuthRole(claims.role) === 'vendedor_yarda'));

const toDateText = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  }
  const match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match && isValidDateText(match[1]) ? match[1] : null;
};

const toTimeText = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(11, 16);
  }
  const match = String(value).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
};

const parsePreparationDetails = (value: unknown): Record<string, unknown> | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
};

const customerNameFromRow = (row: RowDataPacket): string =>
  String(
    row.customer_name
    || row.contact_name
    || [row.first_name, row.last_name].filter(Boolean).join(' ')
    || 'Cliente sin nombre',
  ).trim();

const modalityFromToggle = (toggle: unknown): 'retiro_tienda' | 'envio_domicilio' =>
  Number(toggle) === 1 || toggle === true ? 'envio_domicilio' : 'retiro_tienda';

const isDuplicateEntryError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  const errno = (error as { errno?: unknown }).errno;
  return code === 'ER_DUP_ENTRY' || Number(errno) === 1062;
};

const monthEnd = (dateText: string): string => {
  const [year, month] = dateText.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
};

const daysBetweenInclusive = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1;

const normalizeAppointmentStatus = (value: unknown): string => {
  const normalized = String(value || '').trim().toLowerCase();
  return normalized || 'unscheduled';
};

const mapHolidayRow = (row: RowDataPacket) => ({
  id: Number(row.id),
  holidayDate: toDateText(row.holiday_date ?? row.date) || String(row.holiday_date || '').slice(0, 10),
  location: String(row.location || 'NC'),
  name: String(row.name || ''),
  notes: row.notes ? String(row.notes) : '',
});

const resolveActorName = async (
  connection: Pick<PoolConnection, 'query'>,
  claims: Claims,
): Promise<string> => {
  const userId = Number(claims.sub);
  if (Number.isFinite(userId) && userId > 0) {
    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT name FROM users WHERE id = ? LIMIT 1',
      [userId],
    );
    const name = rows[0]?.name;
    if (name && String(name).trim()) return String(name).trim().slice(0, 160);
  }
  const claimRecord = claims as Record<string, unknown>;
  const fallback = claimRecord.name || claimRecord.username || claims.email;
  return String(fallback || `Usuario #${claims.sub ?? ''}`).slice(0, 160);
};

const OFFICIAL_NC_HOLIDAYS: Array<{ date: string; name: string; notes: string }> = [
  { date: '2026-01-01', name: 'Año Nuevo', notes: 'Feriado federal' },
  { date: '2026-01-19', name: 'Día de Martin Luther King Jr.', notes: 'Feriado federal y estatal' },
  { date: '2026-02-16', name: 'Día de los Presidentes', notes: 'Feriado federal' },
  { date: '2026-04-03', name: 'Viernes Santo', notes: 'Feriado estatal de Carolina del Norte' },
  { date: '2026-05-25', name: 'Día de los Caídos', notes: 'Feriado federal y estatal' },
  { date: '2026-06-19', name: 'Juneteenth', notes: 'Feriado federal' },
  { date: '2026-07-03', name: 'Día de la Independencia (observado)', notes: 'Feriado federal observado' },
  { date: '2026-09-07', name: 'Día del Trabajo', notes: 'Feriado federal y estatal' },
  { date: '2026-10-12', name: 'Día de Colón', notes: 'Feriado estatal de Carolina del Norte' },
  { date: '2026-11-11', name: 'Día de los Veteranos', notes: 'Feriado federal y estatal' },
  { date: '2026-11-26', name: 'Acción de Gracias', notes: 'Feriado federal y estatal' },
  { date: '2026-11-27', name: 'Día después de Acción de Gracias', notes: 'Feriado estatal de Carolina del Norte' },
  { date: '2026-12-24', name: 'Nochebuena', notes: 'Feriado estatal de Carolina del Norte' },
  { date: '2026-12-25', name: 'Navidad', notes: 'Feriado federal y estatal' },
  { date: '2027-01-01', name: 'Año Nuevo', notes: 'Feriado oficial' },
  { date: '2027-01-18', name: 'Natalicio de Martin Luther King Jr.', notes: 'Feriado oficial' },
  { date: '2027-03-26', name: 'Viernes Santo', notes: 'Feriado oficial' },
  { date: '2027-05-31', name: 'Día de los Caídos (Memorial Day)', notes: 'Feriado oficial' },
  { date: '2027-07-05', name: 'Día de la Independencia (observado)', notes: 'Feriado oficial' },
  { date: '2027-09-06', name: 'Día del Trabajo (Labor Day)', notes: 'Feriado oficial' },
  { date: '2027-11-11', name: 'Día de los Veteranos', notes: 'Feriado oficial' },
  { date: '2027-11-25', name: 'Acción de Gracias', notes: 'Feriado oficial' },
  { date: '2027-11-26', name: 'Día después de Acción de Gracias', notes: 'Feriado oficial' },
  { date: '2027-12-24', name: 'Navidad / feriado navideño', notes: 'Feriado oficial' },
  { date: '2027-12-25', name: 'Navidad', notes: 'Feriado oficial' },
  { date: '2027-12-31', name: 'Fin de año', notes: 'Feriado oficial' },
];

export async function ensureOfficialBusinessHolidays(db: Queryable): Promise<void> {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS total FROM business_holidays WHERE location = 'NC'",
  );
  if (Number(rows[0]?.total || 0) > 0) return;
  const placeholders = OFFICIAL_NC_HOLIDAYS.map(() => '(?, ?, ?, ?)').join(', ');
  const params = OFFICIAL_NC_HOLIDAYS.flatMap((holiday) => [holiday.date, 'NC', holiday.name, holiday.notes]);
  await db.query(
    `INSERT INTO business_holidays (holiday_date, location, name, notes) VALUES ${placeholders}`,
    params,
  );
}

/**
 * Devuelve las fechas (YYYY-MM-DD) de feriados activos en Carolina del Norte,
 * opcionalmente acotadas a un rango inclusivo.
 */
export async function loadBusinessHolidays(
  dbOrConn: Queryable,
  from?: string,
  to?: string,
): Promise<string[]> {
  const conditions = ["location = 'NC'"];
  const params: string[] = [];
  if (from && isValidDateText(from)) {
    conditions.push('holiday_date >= ?');
    params.push(from);
  }
  if (to && isValidDateText(to)) {
    conditions.push('holiday_date <= ?');
    params.push(to);
  }
  const [rows] = await dbOrConn.query<RowDataPacket[]>(
    `SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS holiday_date
     FROM business_holidays
     WHERE ${conditions.join(' AND ')}
     ORDER BY holiday_date ASC`,
    params,
  );
  return rows
    .map((row) => toDateText(row.holiday_date ?? row.date))
    .filter((value): value is string => Boolean(value));
}

/**
 * Calcula y persiste la ventana prometida de entrega si la orden aún no tiene fecha.
 * Funciona dentro de una transacción existente (no hace commit/rollback).
 */
export async function ensurePromisedDelivery(
  connection: PoolConnection,
  orderId: number,
  paidAt?: Date | string | null,
): Promise<{ from: string; date: string } | null> {
  const normalizedOrderId = Number(orderId);
  if (!Number.isFinite(normalizedOrderId) || normalizedOrderId <= 0) return null;

  const [orderRows] = await connection.query<RowDataPacket[]>(
    `SELECT id, status, created_at, promised_delivery_from, promised_delivery_date
     FROM orders WHERE id = ? LIMIT 1`,
    [normalizedOrderId],
  );
  const order = orderRows[0];
  if (!order) return null;

  const existingDate = toDateText(order.promised_delivery_date);
  if (existingDate) {
    return { from: toDateText(order.promised_delivery_from) || existingDate, date: existingDate };
  }

  let paidAtValue: Date | string | null = null;
  if (paidAt instanceof Date) {
    if (Number.isFinite(paidAt.getTime())) paidAtValue = paidAt;
  } else if (typeof paidAt === 'string' && paidAt.trim() && Number.isFinite(new Date(paidAt).getTime())) {
    paidAtValue = new Date(paidAt);
  }

  if (!paidAtValue) {
    const [statusRows] = await connection.query<RowDataPacket[]>(
      `SELECT MIN(created_at) AS paid_at
       FROM status_orders
       WHERE order_id = ? AND LOWER(TRIM(status)) = 'pagado'`,
      [normalizedOrderId],
    );
    const paidAtFromStatus = statusRows[0]?.paid_at;
    if (paidAtFromStatus) {
      const parsed = paidAtFromStatus instanceof Date ? paidAtFromStatus : new Date(String(paidAtFromStatus));
      if (Number.isFinite(parsed.getTime())) {
        const looksLikeMysqlLocal = typeof paidAtFromStatus === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(paidAtFromStatus);
        paidAtValue = looksLikeMysqlLocal ? paidAtFromStatus : parsed;
      }
    }
  }

  if (!paidAtValue && statusFromDatabase(String(order.status || '')) === 'pagado' && order.created_at) {
    if (order.created_at instanceof Date) {
      paidAtValue = order.created_at;
    } else {
      const text = String(order.created_at);
      paidAtValue = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(text) ? text : new Date(text);
    }
  }
  if (!paidAtValue) return null;

  let window: { from: string; date: string };
  try {
    const holidays = await loadBusinessHolidays(connection);
    window = computePromisedWindow(paidAtValue, holidays);
  } catch {
    return null;
  }

  await connection.execute(
    `UPDATE orders
     SET promised_delivery_from = ?,
         promised_delivery_date = ?,
         promised_delivery_source = 'calculated',
         promised_delivery_updated_at = NOW(),
         promised_delivery_updated_by = NULL
     WHERE id = ? AND promised_delivery_date IS NULL`,
    [window.from, window.date, normalizedOrderId],
  );

  return { from: window.from, date: window.date };
}

const loadCalendarData = async (
  database: Pool,
  from: string,
  to: string,
  modalityFilter: 'all' | 'retiro_tienda' | 'envio_domicilio',
  advisorId: number | null,
) => {
  const appointmentConditions: string[] = [
    'o.deleted_at IS NULL',
    "o.appointment_status = 'confirmed'",
    'o.scheduled_pickup_date BETWEEN ? AND ?',
    "LOWER(TRIM(o.status)) NOT IN ('cancelado', 'archivado', 'reembolsado')",
  ];
  const appointmentParams: SqlParam[] = [from, to];
  const pendingConditions: string[] = [
    'o.deleted_at IS NULL',
    "o.appointment_status = 'pending_confirmation'",
    "LOWER(TRIM(o.status)) NOT IN ('cancelado', 'archivado', 'reembolsado', 'entregado')",
  ];
  const pendingParams: SqlParam[] = [];

  if (modalityFilter === 'envio_domicilio') {
    appointmentConditions.push('COALESCE(o.shipping_toggle, 0) = 1');
    pendingConditions.push('COALESCE(o.shipping_toggle, 0) = 1');
  } else if (modalityFilter === 'retiro_tienda') {
    appointmentConditions.push('COALESCE(o.shipping_toggle, 0) = 0');
    pendingConditions.push('COALESCE(o.shipping_toggle, 0) = 0');
  }
  if (advisorId) {
    appointmentConditions.push('o.user_id = ?');
    appointmentParams.push(advisorId);
    pendingConditions.push('o.user_id = ?');
    pendingParams.push(advisorId);
  }

  const holidayFrom = `${from.slice(0, 7)}-01`;
  const holidayTo = monthEnd(to);

  const [appointmentRowsResult, pendingRowsResult, holidayRowsResult] = await Promise.all([
    database.query<RowDataPacket[]>(
      `SELECT o.id, o.order_code, o.status, o.shipping_toggle, o.product_type, o.year, o.brand, o.model,
              o.user_id, o.appointment_reminder_status, o.contact_name, o.scheduled_pickup_date, o.scheduled_pickup_time,
              DATE_FORMAT(o.scheduled_pickup_date, '%Y-%m-%d') AS appointment_date,
              DATE_FORMAT(o.scheduled_pickup_time, '%H:%i') AS appointment_time,
              c.first_name, c.last_name, u.name AS advisor_name
       FROM orders o
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN users u ON u.id = o.user_id
       WHERE ${appointmentConditions.join(' AND ')}
       ORDER BY o.scheduled_pickup_date ASC, o.scheduled_pickup_time ASC, o.id ASC`,
      appointmentParams,
    ),
    database.query<RowDataPacket[]>(
      `SELECT o.id, o.order_code, o.status, o.shipping_toggle, o.product_type, o.year, o.brand, o.model,
              o.user_id, o.appointment_reminder_status, o.contact_name, o.updated_at, o.created_at,
              o.scheduled_pickup_date, o.scheduled_pickup_time, o.preparation_details,
              DATE_FORMAT(o.scheduled_pickup_date, '%Y-%m-%d') AS appointment_date,
              DATE_FORMAT(o.scheduled_pickup_time, '%H:%i') AS appointment_time,
              c.first_name, c.last_name, u.name AS advisor_name
       FROM orders o
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN users u ON u.id = o.user_id
       WHERE ${pendingConditions.join(' AND ')}
       ORDER BY o.created_at ASC, o.id ASC
       LIMIT 100`,
      pendingParams,
    ),
    database.query<RowDataPacket[]>(
      `SELECT id, DATE_FORMAT(holiday_date, '%Y-%m-%d') AS holiday_date, location, name, notes
       FROM business_holidays
       WHERE location = 'NC' AND holiday_date BETWEEN ? AND ?
       ORDER BY holiday_date ASC, id ASC`,
      [holidayFrom, holidayTo],
    ),
  ]);

  const appointments = appointmentRowsResult[0].map((row) => {
    const advisorIdValue = row.user_id !== null && row.user_id !== undefined && Number.isFinite(Number(row.user_id))
      ? Number(row.user_id)
      : null;
    return {
      id: String(row.id),
      code: String(row.order_code || `ORD-${row.id}`),
      appointmentDate: toDateText(row.appointment_date ?? row.scheduled_pickup_date) || '',
      appointmentTime: toTimeText(row.appointment_time ?? row.scheduled_pickup_time) || '',
      customerName: customerNameFromRow(row),
      advisorName: row.advisor_name ? String(row.advisor_name) : 'Sin asignar',
      advisorId: advisorIdValue,
      modality: modalityFromToggle(row.shipping_toggle),
      status: statusFromDatabase(String(row.status || '')),
      mainPart: row.product_type ? String(row.product_type) : 'Refacción',
      productType: row.product_type ? String(row.product_type) : '',
      vehicle: {
        year: row.year ?? '',
        make: row.brand ? String(row.brand) : '',
        model: row.model ? String(row.model) : '',
      },
      appointmentReminderStatus: row.appointment_reminder_status ? String(row.appointment_reminder_status) : null,
    };
  });

  const pending = pendingRowsResult[0].map((row) => {
    const advisorIdValue = row.user_id !== null && row.user_id !== undefined && Number.isFinite(Number(row.user_id))
      ? Number(row.user_id)
      : null;
    const preparation = parsePreparationDetails(row.preparation_details);
    const customerNotes = preparation && typeof preparation.customerNotes === 'string' && preparation.customerNotes.trim()
      ? preparation.customerNotes.trim()
      : undefined;
    const appointmentDate = toDateText(row.appointment_date ?? row.scheduled_pickup_date) || undefined;
    const appointmentTime = toTimeText(row.appointment_time ?? row.scheduled_pickup_time) || undefined;
    return {
      id: String(row.id),
      code: String(row.order_code || `ORD-${row.id}`),
      customerName: customerNameFromRow(row),
      advisorName: row.advisor_name ? String(row.advisor_name) : 'Sin asignar',
      advisorId: advisorIdValue,
      modality: modalityFromToggle(row.shipping_toggle),
      appointmentDate,
      appointmentTime,
      customerNotes,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    };
  });

  const holidays = holidayRowsResult[0].map(mapHolidayRow);

  return { appointments, pending, holidays };
};

const handleCalendarRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  claims: Claims,
  database: Pool,
): Promise<void> => {
  if (request.method !== 'GET') {
    sendJson(response, 405, { message: 'Método no permitido' });
    return;
  }
  if (!roleIs(claims, 'admin', 'operator', 'marketing', 'dispatcher', 'rct')) {
    sendJson(response, 403, { message: 'No tienes permisos para consultar el calendario de entregas' });
    return;
  }

  const url = new URL(request.url || '/', 'http://localhost');
  const today = businessDate(new Date());
  const fromParam = (url.searchParams.get('from') || '').trim();
  const toParam = (url.searchParams.get('to') || '').trim();
  const from = fromParam || `${today.slice(0, 7)}-01`;
  const to = toParam || monthEnd(today);

  if (!isValidDateText(from) || !isValidDateText(to)) {
    sendJson(response, 400, { message: 'Indica un rango de fechas válido (YYYY-MM-DD).' });
    return;
  }
  if (from > to) {
    sendJson(response, 400, { message: 'La fecha inicial no puede ser posterior a la fecha final.' });
    return;
  }
  if (daysBetweenInclusive(from, to) > 93) {
    sendJson(response, 400, { message: 'El rango del calendario no puede superar 93 días.' });
    return;
  }

  const modalityParam = (url.searchParams.get('modality') || 'all').trim();
  if (!['all', 'retiro_tienda', 'envio_domicilio'].includes(modalityParam)) {
    sendJson(response, 400, { message: 'Modalidad inválida. Usa retiro_tienda, envio_domicilio o all.' });
    return;
  }
  const modalityFilter = modalityParam as 'all' | 'retiro_tienda' | 'envio_domicilio';

  const advisorRaw = (url.searchParams.get('advisorId') || '').trim();
  let advisorId: number | null = null;
  if (advisorRaw) {
    if (!/^\d+$/.test(advisorRaw) || Number(advisorRaw) <= 0) {
      sendJson(response, 400, { message: 'Indica un asesor válido.' });
      return;
    }
    advisorId = Number(advisorRaw);
  }

  const { appointments, pending, holidays } = await loadCalendarData(database, from, to, modalityFilter, advisorId);
  const normalizedRole = normalizeAuthRole(claims.role);
  sendJson(response, 200, {
    from,
    to,
    today,
    appointments,
    pending,
    holidays,
    meta: { canManageAppointments: normalizedRole === 'admin' || normalizedRole === 'operator' },
  });
};

const handleHolidaysCollectionRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  claims: Claims,
  database: Pool,
): Promise<void> => {
  if (request.method === 'GET') {
    if (!roleIs(claims, 'admin', 'operator', 'marketing', 'dispatcher', 'rct')) {
      sendJson(response, 403, { message: 'No tienes permisos para consultar los feriados' });
      return;
    }
    const url = new URL(request.url || '/', 'http://localhost');
    const yearParam = (url.searchParams.get('year') || '').trim();
    let dateClause = '';
    const params: string[] = [];
    if (yearParam) {
      if (!/^\d{4}$/.test(yearParam) || Number(yearParam) < 2000 || Number(yearParam) > 2100) {
        sendJson(response, 400, { message: 'Indica un año válido (YYYY).' });
        return;
      }
      dateClause = ' AND holiday_date BETWEEN ? AND ?';
      params.push(`${yearParam}-01-01`, `${yearParam}-12-31`);
    }
    const [rows] = await database.query<RowDataPacket[]>(
      `SELECT id, DATE_FORMAT(holiday_date, '%Y-%m-%d') AS holiday_date, location, name, notes
       FROM business_holidays
       WHERE location = 'NC'${dateClause}
       ORDER BY holiday_date ASC, id ASC`,
      params,
    );
    sendJson(response, 200, { holidays: rows.map(mapHolidayRow) });
    return;
  }

  if (request.method !== 'POST') {
    sendJson(response, 405, { message: 'Método no permitido' });
    return;
  }
  if (!isAdminClaim(claims)) {
    sendJson(response, 403, { message: 'Solo administración puede administrar los feriados' });
    return;
  }

  let body: unknown;
  try {
    body = await readBody(request);
  } catch (error) {
    sendJson(response, 400, { message: error instanceof Error ? error.message : 'Solicitud inválida' });
    return;
  }
  const parsed = businessHolidaySchema.safeParse(body);
  if (!parsed.success) {
    sendJson(response, 400, { message: parsed.error.issues[0]?.message || 'Datos inválidos para el feriado.' });
    return;
  }

  const { date, name } = parsed.data;
  const location = parsed.data.location || 'NC';
  const notes = (parsed.data.notes || '').trim();
  const storedNotes = notes ? notes.slice(0, 255) : null;
  const actorId = Number(claims.sub);
  const actorName = await resolveActorName(database, claims);

  const [existing] = await database.query<RowDataPacket[]>(
    'SELECT id FROM business_holidays WHERE holiday_date = ? AND location = ? LIMIT 1',
    [date, location],
  );
  if (existing.length) {
    sendJson(response, 409, { message: `Ya existe un feriado registrado para el ${date} en Carolina del Norte.` });
    return;
  }

  try {
    const [result] = await database.execute<ResultSetHeader>(
      'INSERT INTO business_holidays (holiday_date, location, name, notes, created_by) VALUES (?, ?, ?, ?, ?)',
      [date, location, name, storedNotes, Number.isFinite(actorId) && actorId > 0 ? actorId : null],
    );
    const holiday = { id: Number(result.insertId), holidayDate: date, location, name, notes: notes || '' };
    await recordAuditLog(database, {
      userId: Number.isFinite(actorId) && actorId > 0 ? actorId : null,
      username: actorName,
      action: 'BUSINESS_HOLIDAY_CREATED',
      resourceType: 'business_holiday',
      resourceId: holiday.id,
      details: { date, location, name },
    });
    sendJson(response, 201, { ok: true, holiday });
  } catch (error) {
    if (isDuplicateEntryError(error)) {
      sendJson(response, 409, { message: `Ya existe un feriado registrado para el ${date} en Carolina del Norte.` });
      return;
    }
    throw error;
  }
};

const handleHolidayDeleteRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  claims: Claims,
  database: Pool,
  holidayId: number,
): Promise<void> => {
  if (request.method !== 'DELETE') {
    sendJson(response, 405, { message: 'Método no permitido' });
    return;
  }
  if (!isAdminClaim(claims)) {
    sendJson(response, 403, { message: 'Solo administración puede administrar los feriados' });
    return;
  }

  const actorId = Number(claims.sub);
  const actorName = await resolveActorName(database, claims);
  const [result] = await database.execute<ResultSetHeader>(
    "DELETE FROM business_holidays WHERE id = ? AND location = 'NC'",
    [holidayId],
  );
  if (!result.affectedRows) {
    sendJson(response, 404, { message: 'Feriado no encontrado' });
    return;
  }
  await recordAuditLog(database, {
    userId: Number.isFinite(actorId) && actorId > 0 ? actorId : null,
    username: actorName,
    action: 'BUSINESS_HOLIDAY_DELETED',
    resourceType: 'business_holiday',
    resourceId: holidayId,
    details: { id: holidayId },
  });
  sendJson(response, 200, { ok: true, id: holidayId });
};

const handleDeliveryPromiseUpdate = async (
  request: IncomingMessage,
  response: ServerResponse,
  claims: Claims,
  database: Pool,
  broadcast: ((type: string, payload: Record<string, unknown>) => void) | undefined,
  orderId: number,
): Promise<void> => {
  if (request.method !== 'POST' && request.method !== 'PUT') {
    sendJson(response, 405, { message: 'Método no permitido' });
    return;
  }
  const role = normalizeAuthRole(claims.role);
  if (role !== 'admin' && role !== 'operator') {
    sendJson(response, 403, { message: 'Solo el asesor asignado o administración puede actualizar la fecha prometida de esta orden.' });
    return;
  }

  let body: unknown;
  try {
    body = await readBody(request);
  } catch (error) {
    sendJson(response, 400, { message: error instanceof Error ? error.message : 'Solicitud inválida' });
    return;
  }
  const parsed = deliveryPromiseSchema.safeParse(body);
  if (!parsed.success) {
    sendJson(response, 400, { message: parsed.error.issues[0]?.message || 'Datos inválidos para la fecha prometida.' });
    return;
  }
  const { from, date, note } = parsed.data;
  if (from > date) {
    sendJson(response, 400, { message: 'La fecha inicial de la ventana no puede ser posterior a la fecha de entrega.' });
    return;
  }
  const today = businessDate(new Date());
  if (date < today) {
    sendJson(response, 400, { message: 'La fecha prometida no puede ser anterior a hoy en Carolina del Norte.' });
    return;
  }

  const connection = await database.getConnection();
  try {
    await connection.beginTransaction();
    const [orderRows] = await connection.query<RowDataPacket[]>(
      `SELECT id, order_code, status, user_id, promised_delivery_from, promised_delivery_date,
              promised_delivery_source, promised_delivery_note
       FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE`,
      [orderId],
    );
    const order = orderRows[0];
    if (!order) {
      await connection.rollback();
      sendJson(response, 404, { message: 'Orden no encontrada' });
      return;
    }
    if (!canManageDeliveryPromise(claims, order)) {
      await connection.rollback();
      sendJson(response, 403, { message: 'Solo el asesor asignado o administración puede actualizar la fecha prometida de esta orden.' });
      return;
    }
    const normalizedStatus = statusFromDatabase(String(order.status || ''));
    if (CLOSED_PROMISE_STATUSES.has(normalizedStatus)) {
      await connection.rollback();
      sendJson(response, 409, { message: 'No se puede actualizar la fecha prometida de una orden cancelada, archivada o reembolsada.' });
      return;
    }

    const previousFrom = toDateText(order.promised_delivery_from);
    const previousDate = toDateText(order.promised_delivery_date);
    const actorRaw = Number(claims.sub);
    const actorId = Number.isFinite(actorRaw) && actorRaw > 0 ? actorRaw : null;
    const actorName = await resolveActorName(connection, claims);

    await connection.execute(
      `UPDATE orders
       SET promised_delivery_from = ?,
           promised_delivery_date = ?,
           promised_delivery_source = 'manual',
           promised_delivery_updated_at = NOW(),
           promised_delivery_updated_by = ?,
           promised_delivery_note = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [from, date, actorId, note, orderId],
    );

    await connection.execute(
      `INSERT INTO order_schedule_history
        (order_id, kind, previous_from, previous_date, previous_time, new_from, new_date, new_time, modality, reason, source, actor_id, actor_name)
       VALUES (?, 'promised_delivery', ?, ?, NULL, ?, ?, NULL, NULL, ?, 'manual', ?, ?)`,
      [orderId, previousFrom, previousDate, from, date, note, actorId, actorName],
    );

    await connection.execute(
      `INSERT INTO audit_logs (user_id, username, action, resource_type, resource_id, details)
       VALUES (?, ?, 'ORDER_PROMISED_DELIVERY_UPDATED', 'order', ?, ?)`,
      [actorId, actorName, String(orderId), JSON.stringify({
        orderCode: order.order_code || null,
        previousFrom,
        previousDate,
        from,
        date,
        note,
      })],
    );

    await connection.commit();
    broadcast?.('order:updated', {
      orderId,
      action: 'PROMISED_DELIVERY_UPDATED',
      promisedDeliveryFrom: from,
      promisedDeliveryDate: date,
      timestamp: Date.now(),
    });
    sendJson(response, 200, {
      ok: true,
      promisedDelivery: {
        from,
        date,
        source: 'manual',
        note,
        updatedBy: actorId,
      },
      previous: { from: previousFrom, date: previousDate },
    });
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
};

const handleAppointmentUpdate = async (
  request: IncomingMessage,
  response: ServerResponse,
  claims: Claims,
  database: Pool,
  broadcast: ((type: string, payload: Record<string, unknown>) => void) | undefined,
  orderId: number,
): Promise<void> => {
  if (request.method !== 'POST') {
    sendJson(response, 405, { message: 'Método no permitido' });
    return;
  }

  let body: unknown;
  try {
    body = await readBody(request);
  } catch (error) {
    sendJson(response, 400, { message: error instanceof Error ? error.message : 'Solicitud inválida' });
    return;
  }
  const parsed = appointmentRequestSchema.safeParse(body);
  if (!parsed.success) {
    sendJson(response, 400, { message: parsed.error.issues[0]?.message || 'Datos inválidos para la cita.' });
    return;
  }

  const input = parsed.data;
  const today = businessDate(new Date());
  let validated: { date: string | null; time: string | null };
  try {
    validated = validateAppointmentInput({
      status: input.status,
      date: input.date ?? null,
      time: input.time ?? null,
      today,
    });
  } catch (error) {
    sendJson(response, 400, { message: error instanceof Error ? error.message : 'Datos inválidos para la cita.' });
    return;
  }

  const connection = await database.getConnection();
  try {
    await connection.beginTransaction();
    const [orderRows] = await connection.query<RowDataPacket[]>(
      `SELECT id, order_code, status, user_id, shipping_toggle,
              scheduled_pickup_date, scheduled_pickup_time,
              appointment_status, appointment_confirmed_at, appointment_confirmed_by, appointment_change_reason,
              appointment_reminder_status, appointment_reminder_sent_at, appointment_reminder_last_error,
              preparation_details
       FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE`,
      [orderId],
    );
    const order = orderRows[0];
    if (!order) {
      await connection.rollback();
      sendJson(response, 404, { message: 'Orden no encontrada' });
      return;
    }
    if (!canManageAppointment(claims, order)) {
      await connection.rollback();
      sendJson(response, 403, { message: 'Solo el asesor asignado o administración puede programar la cita de esta orden.' });
      return;
    }

    const previousDbStatus = String(order.status || '');
    const previousNormalizedStatus = statusFromDatabase(previousDbStatus);
    if (CLOSED_APPOINTMENT_STATUSES.has(previousNormalizedStatus)) {
      await connection.rollback();
      sendJson(response, 409, { message: 'No se puede programar una cita en una orden cancelada, archivada, reembolsada o entregada.' });
      return;
    }

    const previousStatus = normalizeAppointmentStatus(order.appointment_status);
    const previousDate = toDateText(order.scheduled_pickup_date);
    const previousTime = toTimeText(order.scheduled_pickup_time);
    const hadConfirmedAppointment = previousStatus === 'confirmed';

    const newStatus = input.status;
    const newDate = validated.date;
    const newTime = validated.time;
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    const scheduleChanged = newStatus !== previousStatus || newDate !== previousDate || newTime !== previousTime;

    if (hadConfirmedAppointment && scheduleChanged && reason.length < 5) {
      await connection.rollback();
      sendJson(response, 400, { message: 'Indica el motivo del cambio de la cita (mínimo 5 caracteres).' });
      return;
    }

    const previousModality = modalityFromToggle(order.shipping_toggle);
    const modalityProvided = input.modality === 'retiro_tienda' || input.modality === 'envio_domicilio';
    const effectiveModality = modalityProvided ? input.modality! : previousModality;
    const customerNotes = typeof input.customerNotes === 'string' ? input.customerNotes.trim() : undefined;

    const prep = parsePreparationDetails(order.preparation_details);
    let prepUpdate: string | null = null;
    if (prep) {
      const nextPrep: Record<string, unknown> = {
        ...prep,
        appointmentStatus: newStatus,
        appointmentDate: newDate || '',
        appointmentTime: newTime || '',
        dateFrom: newDate || '',
        dateTo: newDate || '',
      };
      if (customerNotes !== undefined) nextPrep.customerNotes = customerNotes;
      prepUpdate = JSON.stringify(nextPrep);
    }

    const nextChangeReason = scheduleChanged
      ? (reason || null)
      : (reason || (order.appointment_change_reason ? String(order.appointment_change_reason) : null));
    const nextReminderStatus = scheduleChanged ? null : (order.appointment_reminder_status ?? null);
    const nextReminderError = scheduleChanged ? null : (order.appointment_reminder_last_error ?? null);
    const actorRaw = Number(claims.sub);
    const actorId = Number.isFinite(actorRaw) && actorRaw > 0 ? actorRaw : null;
    const actorName = await resolveActorName(connection, claims);

    await connection.execute(
      `UPDATE orders
       SET scheduled_pickup_date = ?,
           scheduled_pickup_time = ?,
           appointment_status = ?,
           appointment_confirmed_at = CASE WHEN ? = 'confirmed' THEN NOW() ELSE NULL END,
           appointment_confirmed_by = CASE WHEN ? = 'confirmed' THEN ? ELSE NULL END,
           appointment_change_reason = ?,
           appointment_reminder_status = ?,
           appointment_reminder_last_error = ?,
           shipping_toggle = CASE WHEN ? = 1 THEN ? ELSE shipping_toggle END,
           preparation_details = CASE WHEN ? = 1 THEN ? ELSE preparation_details END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [
        newDate,
        newTime,
        newStatus,
        newStatus,
        newStatus,
        actorId,
        nextChangeReason,
        nextReminderStatus,
        nextReminderError,
        modalityProvided ? 1 : 0,
        effectiveModality === 'envio_domicilio' ? 1 : 0,
        prepUpdate !== null ? 1 : 0,
        prepUpdate,
        orderId,
      ],
    );

    let finalNormalizedStatus = previousNormalizedStatus;
    if (newStatus === 'confirmed' && previousNormalizedStatus === 'en_preparacion') {
      const targetStatus = effectiveModality === 'envio_domicilio'
        ? statusToDatabase.listo_despacho
        : statusToDatabase.listo_retiro;
      await connection.execute('UPDATE orders SET status = ? WHERE id = ?', [targetStatus, orderId]);
      await connection.execute(
        'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
        [
          orderId,
          targetStatus,
          `Cita confirmada para ${newDate} ${newTime} (${effectiveModality === 'envio_domicilio' ? 'envío a domicilio' : 'retiro en yarda'})`,
          actorId,
        ],
      );
      finalNormalizedStatus = statusFromDatabase(targetStatus);
    }

    const historyKind = hadConfirmedAppointment && scheduleChanged
      ? 'rescheduled'
      : newStatus === 'confirmed'
        ? 'confirmed'
        : 'pending_confirmation';
    await connection.execute(
      `INSERT INTO order_schedule_history
        (order_id, kind, previous_from, previous_date, previous_time, new_from, new_date, new_time, modality, reason, source, actor_id, actor_name)
       VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, 'order_detail', ?, ?)`,
      [
        orderId,
        historyKind,
        previousDate,
        previousTime,
        newDate,
        newTime,
        effectiveModality,
        reason || null,
        actorId,
        actorName,
      ],
    );

    await connection.execute(
      `INSERT INTO audit_logs (user_id, username, action, resource_type, resource_id, details)
       VALUES (?, ?, ?, 'order', ?, ?)`,
      [
        actorId,
        actorName,
        historyKind === 'rescheduled' ? 'ORDER_APPOINTMENT_RESCHEDULED' : 'ORDER_APPOINTMENT_UPDATED',
        String(orderId),
        JSON.stringify({
          orderCode: order.order_code || null,
          kind: historyKind,
          previousStatus,
          previousDate,
          previousTime,
          status: newStatus,
          date: newDate,
          time: newTime,
          modality: effectiveModality,
          reason: reason || null,
        }),
      ],
    );

    await connection.commit();

    const previousReminderSent = String(order.appointment_reminder_status || '') === 'sent'
      || Boolean(order.appointment_reminder_sent_at);
    if (scheduleChanged && previousReminderSent) {
      await queueAppointmentRescheduleNotice(database, orderId, {
        previousDate,
        previousTime,
        previousStatus,
        previousReminderSent: true,
        now: new Date(),
      }).catch(() => undefined);
    }

    broadcast?.('order:updated', {
      orderId,
      action: 'APPOINTMENT_UPDATED',
      appointmentStatus: newStatus,
      appointmentDate: newDate,
      appointmentTime: newTime,
      timestamp: Date.now(),
    });

    sendJson(response, 200, {
      ok: true,
      appointment: {
        status: newStatus,
        date: newDate,
        time: newTime,
        modality: effectiveModality,
      },
      status: finalNormalizedStatus,
    });
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Maneja las rutas de calendario de entregas, feriados, fecha prometida y cita programada.
 * Devuelve true si la ruta pertenece a este módulo (aunque haya respondido con error).
 */
export async function handleDeliveryScheduleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  claims: Claims | null,
  database: Pool,
  broadcast?: (type: string, payload: Record<string, unknown>) => void,
): Promise<boolean> {
  const calendarRoute = pathname === '/api/deliveries/calendar';
  const holidaysCollection = pathname === '/api/business-holidays';
  const holidayItemMatch = pathname.match(/^\/api\/business-holidays\/(\d+)$/);
  const deliveryPromiseMatch = pathname.match(/^\/api\/orders\/(\d+)\/delivery-promise$/);
  const appointmentMatch = pathname.match(/^\/api\/orders\/(\d+)\/appointment$/);

  if (!calendarRoute && !holidaysCollection && !holidayItemMatch && !deliveryPromiseMatch && !appointmentMatch) {
    return false;
  }

  if (!claims) {
    sendJson(response, 401, { message: 'Autenticación requerida' });
    return true;
  }

  if (calendarRoute) {
    await handleCalendarRequest(request, response, claims, database);
    return true;
  }
  if (holidaysCollection) {
    await handleHolidaysCollectionRequest(request, response, claims, database);
    return true;
  }
  if (holidayItemMatch) {
    await handleHolidayDeleteRequest(request, response, claims, database, Number(holidayItemMatch[1]));
    return true;
  }
  if (deliveryPromiseMatch) {
    await handleDeliveryPromiseUpdate(request, response, claims, database, broadcast, Number(deliveryPromiseMatch[1]));
    return true;
  }
  if (appointmentMatch) {
    await handleAppointmentUpdate(request, response, claims, database, broadcast, Number(appointmentMatch[1]));
    return true;
  }
  return false;
}
