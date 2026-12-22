import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computePromisedWindow } from '../src/utils/businessCalendar';

vi.mock('../src/server/config', () => ({ pool: {}, maxBodyBytes: 50000, jwtSecret: 'test-only', frontendRoot: '' }));

import {
  appointmentRequestSchema,
  businessHolidaySchema,
  deliveryPromiseSchema,
  ensureOfficialBusinessHolidays,
  ensurePromisedDelivery,
  handleDeliveryScheduleRequest,
  loadBusinessHolidays,
} from '../src/server/deliverySchedule';

type Row = Record<string, any>;

const actor = { sub: '7', role: 'operator', name: 'Favio Andrade' };
const admin = { sub: '1', role: 'admin', name: 'Admin Radar' };

const httpRequest = (method: string, url: string, body?: unknown) => {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json' };
  if (body !== undefined) req.push(Buffer.from(JSON.stringify(body)));
  req.push(null);
  const res = new ServerResponse(req);
  const end = vi.spyOn(res, 'end').mockReturnValue(res);
  return { req, res, end };
};

const jsonResponse = (end: ReturnType<typeof vi.spyOn>) =>
  JSON.parse(String(end.mock.calls.at(-1)?.[0] ?? '{}'));

const makeDb = (opts: {
  order?: Row | null;
  actorName?: string;
  appointments?: Row[];
  pending?: Row[];
  holidays?: Row[];
  existingHoliday?: Row[];
  executeImpl?: (sql: string, params: any[]) => any;
} = {}) => {
  const connectionQueries: Array<{ sql: string; params: any[] }> = [];
  const connectionExecutes: Array<{ sql: string; params: any[] }> = [];
  const databaseQueries: Array<{ sql: string; params: any[] }> = [];
  const databaseExecutes: Array<{ sql: string; params: any[] }> = [];
  let insertId = 300;

  const defaultExecute = (sql: string, params: any[]) => {
    if (opts.executeImpl) {
      const result = opts.executeImpl(sql, params);
      if (result) return result;
    }
    const isInsert = /^\s*INSERT/i.test(sql);
    return [{ insertId: isInsert ? insertId++ : 0, affectedRows: 1 }, []];
  };

  const connection: any = {
    beginTransaction: vi.fn().mockResolvedValue(undefined),
    commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
    query: vi.fn(async (sql: string, params: any[] = []) => {
      connectionQueries.push({ sql, params });
      if (sql.includes('FROM orders') && sql.includes('FOR UPDATE')) {
        return [opts.order ? [opts.order] : [], []];
      }
      if (sql.includes('SELECT name FROM users')) {
        return [[{ name: opts.actorName ?? 'Actor Prueba' }], []];
      }
      return [[], []];
    }),
    execute: vi.fn(async (sql: string, params: any[] = []) => {
      connectionExecutes.push({ sql, params });
      return defaultExecute(sql, params);
    }),
  };

  const database: any = {
    getConnection: vi.fn(async () => connection),
    query: vi.fn(async (sql: string, params: any[] = []) => {
      databaseQueries.push({ sql, params });
      if (sql.includes('FROM business_holidays') && sql.includes('WHERE location = \'NC\'')) {
        return [opts.holidays ?? [], []];
      }
      if (sql.includes('SELECT id FROM business_holidays')) {
        return [opts.existingHoliday ?? [], []];
      }
      if (sql.includes('FROM orders o') && sql.includes('preparation_details')) {
        return [opts.pending ?? [], []];
      }
      if (sql.includes('FROM orders o') && sql.includes('appointment_date')) {
        return [opts.appointments ?? [], []];
      }
      if (sql.includes('SELECT name FROM users')) {
        return [[{ name: opts.actorName ?? 'Actor Prueba' }], []];
      }
      return [[], []];
    }),
    execute: vi.fn(async (sql: string, params: any[] = []) => {
      databaseExecutes.push({ sql, params });
      return defaultExecute(sql, params);
    }),
  };

  return { database, connection, connectionQueries, connectionExecutes, databaseQueries, databaseExecutes };
};

const promiseOrder = (overrides: Row = {}) => ({
  id: 55,
  order_code: 'ORD-55',
  status: 'En Preparación',
  user_id: 7,
  promised_delivery_from: '2026-06-16',
  promised_delivery_date: '2026-06-17',
  promised_delivery_source: null,
  promised_delivery_note: null,
  ...overrides,
});

const appointmentOrder = (overrides: Row = {}) => ({
  id: 55,
  order_code: 'ORD-55',
  status: 'En Preparación',
  user_id: 7,
  shipping_toggle: 0,
  scheduled_pickup_date: null,
  scheduled_pickup_time: null,
  appointment_status: null,
  appointment_confirmed_at: null,
  appointment_confirmed_by: null,
  appointment_change_reason: null,
  appointment_reminder_status: null,
  appointment_reminder_sent_at: null,
  appointment_reminder_last_error: null,
  preparation_details: null,
  ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-15T15:00:00Z')); // 11:00 a. m. Carolina del Norte
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('loadBusinessHolidays', () => {
  it('loads NC holidays mapped to YYYY-MM-DD and applies optional range filters', async () => {
    const queries: Array<{ sql: string; params: any[] }> = [];
    const db = {
      query: vi.fn(async (sql: string, params: any[] = []) => {
        queries.push({ sql, params });
        return [[
          { holiday_date: '2026-01-01' },
          { holiday_date: '2026-06-19' },
        ], []];
      }),
    } as any;

    const result = await loadBusinessHolidays(db, '2026-06-01', '2026-06-30');
    expect(result).toEqual(['2026-01-01', '2026-06-19']);
    expect(queries[0].sql).toContain("location = 'NC'");
    expect(queries[0].sql).toContain('holiday_date >= ?');
    expect(queries[0].sql).toContain('holiday_date <= ?');
    expect(queries[0].params).toEqual(['2026-06-01', '2026-06-30']);
  });
});

describe('ensurePromisedDelivery', () => {
  const conn = (handler: (sql: string, params: any[]) => any) => ({
    query: vi.fn(async (sql: string, params: any[] = []) => handler(sql, params)),
    execute: vi.fn(async () => [{ affectedRows: 1 }, []]),
  }) as any;

  it('computes and persists the promised window from paidAt using NC holidays', async () => {
    const queries: Array<{ sql: string; params: any[] }> = [];
    const connection = conn((sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('FROM orders WHERE id = ?')) {
        return [[{ id: 10, status: 'Pagado', created_at: '2026-06-01 10:00:00', promised_delivery_from: null, promised_delivery_date: null }], []];
      }
      if (sql.includes('FROM business_holidays')) {
        return [[{ holiday_date: '2026-06-16' }], []];
      }
      return [[], []];
    });

    const paidAt = new Date('2026-06-15T15:00:00Z');
    const expected = computePromisedWindow(paidAt, ['2026-06-16']);
    const result = await ensurePromisedDelivery(connection, 10, paidAt);

    expect(result).toEqual({ from: expected.from, date: expected.date });
    expect(result).toEqual({ from: '2026-06-18', date: '2026-06-19' });
    const update = connection.execute.mock.calls.find((call: any[]) => String(call[0]).includes('UPDATE orders'));
    expect(String(update![0])).toContain("promised_delivery_source = 'calculated'");
    expect(String(update![0])).toContain('promised_delivery_date IS NULL');
    expect(update![1]).toEqual(['2026-06-18', '2026-06-19', 10]);
  });

  it('returns the existing promise without overwriting it', async () => {
    const connection = conn((sql) => {
      if (sql.includes('FROM orders WHERE id = ?')) {
        return [[{ id: 10, status: 'Pagado', created_at: '2026-06-01 10:00:00', promised_delivery_from: '2026-06-20', promised_delivery_date: '2026-06-22' }], []];
      }
      return [[], []];
    });
    const result = await ensurePromisedDelivery(connection, 10, new Date());
    expect(result).toEqual({ from: '2026-06-20', date: '2026-06-22' });
    expect(connection.execute).not.toHaveBeenCalled();
  });

  it('falls back to the earliest Pagado status_orders timestamp when paidAt is omitted', async () => {
    const queries: string[] = [];
    const connection = conn((sql) => {
      queries.push(sql);
      if (sql.includes('FROM orders WHERE id = ?')) {
        return [[{ id: 10, status: 'En Preparación', created_at: '2026-06-01 10:00:00', promised_delivery_from: null, promised_delivery_date: null }], []];
      }
      if (sql.includes('FROM status_orders')) return [[{ paid_at: '2026-06-15 10:00:00' }], []];
      if (sql.includes('FROM business_holidays')) return [[], []];
      return [[], []];
    });
    const result = await ensurePromisedDelivery(connection, 10);
    expect(queries.some((sql) => sql.includes('FROM status_orders') && sql.includes("LOWER(TRIM(status)) = 'pagado'"))).toBe(true);
    const expected = computePromisedWindow('2026-06-15 10:00:00', []);
    expect(result).toEqual({ from: expected.from, date: expected.date });
    expect(connection.execute).toHaveBeenCalledOnce();
  });

  it('falls back to order created_at when status is Pagado, and returns null when unpaid', async () => {
    const paidConn = conn((sql) => {
      if (sql.includes('FROM orders WHERE id = ?')) {
        return [[{ id: 10, status: 'Pagado', created_at: new Date('2026-06-15T15:00:00Z'), promised_delivery_from: null, promised_delivery_date: null }], []];
      }
      if (sql.includes('FROM status_orders')) return [[{ paid_at: null }], []];
      return [[], []];
    });
    const paidResult = await ensurePromisedDelivery(paidConn, 10);
    expect(paidResult).toEqual({ from: '2026-06-17', date: '2026-06-18' });

    const unpaidConn = conn((sql) => {
      if (sql.includes('FROM orders WHERE id = ?')) {
        return [[{ id: 10, status: 'Cotización', created_at: '2026-06-01 10:00:00', promised_delivery_from: null, promised_delivery_date: null }], []];
      }
      if (sql.includes('FROM status_orders')) return [[{ paid_at: null }], []];
      return [[], []];
    });
    expect(await ensurePromisedDelivery(unpaidConn, 10)).toBeNull();
    expect(unpaidConn.execute).not.toHaveBeenCalled();
  });

  it('returns null when the order does not exist', async () => {
    const connection = conn(() => [[], []]);
    expect(await ensurePromisedDelivery(connection, 999)).toBeNull();
    expect(connection.execute).not.toHaveBeenCalled();
  });
});

describe('GET /api/deliveries/calendar', () => {
  const calendarRows = {
    appointments: [{
      id: 101,
      order_code: 'ORD-101',
      status: 'Listo para Retiro',
      shipping_toggle: 0,
      product_type: 'Transmission',
      year: 2016,
      brand: 'NISSAN',
      model: 'Sentra',
      user_id: 7,
      appointment_reminder_status: 'sent',
      contact_name: 'Cliente Contacto',
      appointment_date: '2026-06-15',
      appointment_time: '10:30',
      first_name: 'Juan',
      last_name: 'Perez',
      advisor_name: 'Favio Andrade',
    }],
    pending: [{
      id: 102,
      order_code: 'ORD-102',
      status: 'En Preparación',
      shipping_toggle: 1,
      user_id: 7,
      contact_name: null,
      first_name: 'Ana',
      last_name: 'Lopez',
      advisor_name: 'Favio Andrade',
      appointment_date: null,
      appointment_time: null,
      updated_at: new Date('2026-06-14T15:00:00Z'),
      preparation_details: JSON.stringify({ customerNotes: 'Llamar antes de llegar' }),
    }],
    holidays: [{ id: 1, holiday_date: '2026-06-19', location: 'NC', name: 'Juneteenth', notes: '' }],
  };

  it('rejects vendedor_yarda with 403 and unauthenticated requests with 401', async () => {
    const db = makeDb();
    const seller = httpRequest('GET', '/api/deliveries/calendar');
    const handled = await handleDeliveryScheduleRequest(seller.req, seller.res, '/api/deliveries/calendar', { sub: '9', role: 'vendedor_yarda' }, db.database);
    expect(handled).toBe(true);
    expect(seller.res.statusCode).toBe(403);
    expect(db.database.query).not.toHaveBeenCalled();

    const anon = httpRequest('GET', '/api/deliveries/calendar');
    await handleDeliveryScheduleRequest(anon.req, anon.res, '/api/deliveries/calendar', null, db.database);
    expect(anon.res.statusCode).toBe(401);
  });

  it('returns defaults for the current NC month with minimized appointment fields', async () => {
    const db = makeDb(calendarRows);
    const { req, res, end } = httpRequest('GET', '/api/deliveries/calendar');
    await handleDeliveryScheduleRequest(req, res, '/api/deliveries/calendar', { sub: '3', role: 'rct' }, db.database);

    expect(res.statusCode).toBe(200);
    const body = jsonResponse(end);
    expect(body.from).toBe('2026-06-01');
    expect(body.to).toBe('2026-06-30');
    expect(body.today).toBe('2026-06-15');
    expect(body.meta).toEqual({ canManageAppointments: false });
    expect(body.holidays).toEqual([{ id: 1, holidayDate: '2026-06-19', location: 'NC', name: 'Juneteenth', notes: '' }]);

    expect(body.appointments).toHaveLength(1);
    expect(body.appointments[0]).toEqual({
      id: '101',
      code: 'ORD-101',
      appointmentDate: '2026-06-15',
      appointmentTime: '10:30',
      customerName: 'Cliente Contacto',
      advisorName: 'Favio Andrade',
      advisorId: 7,
      modality: 'retiro_tienda',
      status: 'listo_retiro',
      mainPart: 'Transmission',
      productType: 'Transmission',
      vehicle: { year: 2016, make: 'NISSAN', model: 'Sentra' },
      appointmentReminderStatus: 'sent',
    });
    for (const forbidden of ['phone', 'email', 'address', 'customerPhone', 'customerEmail', 'customerAddress']) {
      expect(Object.keys(body.appointments[0])).not.toContain(forbidden);
    }
    expect(JSON.stringify(body.appointments)).not.toMatch(/@|phone/i);

    expect(body.pending).toHaveLength(1);
    expect(body.pending[0]).toMatchObject({
      id: '102',
      code: 'ORD-102',
      customerName: 'Ana Lopez',
      advisorName: 'Favio Andrade',
      modality: 'envio_domicilio',
      customerNotes: 'Llamar antes de llegar',
    });
    expect(body.pending[0].appointmentDate).toBeUndefined();
    expect(body.pending[0].appointmentTime).toBeUndefined();
  });

  it('validates dates, max range, modality and advisorId', async () => {
    const cases: Array<{ url: string; expected: number }> = [
      { url: '/api/deliveries/calendar?from=2026-02-30', expected: 400 },
      { url: '/api/deliveries/calendar?from=2026-06-20&to=2026-06-10', expected: 400 },
      { url: '/api/deliveries/calendar?from=2026-01-01&to=2026-06-30', expected: 400 },
      { url: '/api/deliveries/calendar?modality=drone', expected: 400 },
      { url: '/api/deliveries/calendar?advisorId=abc', expected: 400 },
    ];
    for (const variant of cases) {
      const db = makeDb(calendarRows);
      const { req, res } = httpRequest('GET', variant.url);
      await handleDeliveryScheduleRequest(req, res, '/api/deliveries/calendar', admin, db.database);
      expect(res.statusCode).toBe(variant.expected);
      expect(db.database.query).not.toHaveBeenCalled();
    }
  });

  it('applies modality and advisor filters to both appointments and pending queries', async () => {
    const db = makeDb({ ...calendarRows, appointments: [], pending: [] });
    const { req, res } = httpRequest('GET', '/api/deliveries/calendar?from=2026-06-01&to=2026-06-30&modality=envio_domicilio&advisorId=7');
    await handleDeliveryScheduleRequest(req, res, '/api/deliveries/calendar', admin, db.database);
    expect(res.statusCode).toBe(200);
    const queries = db.databaseQueries.map((call) => call.sql);
    const appointmentSql = queries.find((sql) => sql.includes('appointment_date'))!;
    const pendingSql = queries.find((sql) => sql.includes('preparation_details'))!;
    expect(appointmentSql).toContain('COALESCE(o.shipping_toggle, 0) = 1');
    expect(appointmentSql).toContain('o.user_id = ?');
    expect(appointmentSql).toContain("o.appointment_status = 'confirmed'");
    expect(appointmentSql).not.toContain('entregado');
    expect(pendingSql).toContain('COALESCE(o.shipping_toggle, 0) = 1');
    expect(pendingSql).toContain('o.user_id = ?');
    expect(pendingSql).toContain("o.appointment_status = 'pending_confirmation'");
    expect(pendingSql).toContain('LIMIT 100');
  });
});

describe('/api/business-holidays', () => {
  it('GET lists holidays for readers and validates year', async () => {
    const db = makeDb({ holidays: [{ id: 4, holiday_date: '2026-07-04', location: 'NC', name: 'Independence Day', notes: 'Feriado' }] });
    const { req, res, end } = httpRequest('GET', '/api/business-holidays?year=2026');
    await handleDeliveryScheduleRequest(req, res, '/api/business-holidays', { sub: '9', role: 'rct' }, db.database);
    expect(res.statusCode).toBe(200);
    expect(jsonResponse(end)).toEqual({
      holidays: [{ id: 4, holidayDate: '2026-07-04', location: 'NC', name: 'Independence Day', notes: 'Feriado' }],
    });
    expect(db.databaseQueries[0].params).toEqual(['2026-01-01', '2026-12-31']);

    const forbidden = httpRequest('GET', '/api/business-holidays');
    await handleDeliveryScheduleRequest(forbidden.req, forbidden.res, '/api/business-holidays', { sub: '9', role: 'vendedor_yarda' }, db.database);
    expect(forbidden.res.statusCode).toBe(403);

    const badYear = httpRequest('GET', '/api/business-holidays?year=20x6');
    await handleDeliveryScheduleRequest(badYear.req, badYear.res, '/api/business-holidays', admin, db.database);
    expect(badYear.res.statusCode).toBe(400);
  });

  it('POST requires admin, validates payload, rejects duplicates with 409 and returns 201 on success', async () => {
    const validator = businessHolidaySchema.safeParse({ date: '2026-06-19', name: 'x' });
    expect(validator.success).toBe(false);

    const reader = makeDb();
    const denied = httpRequest('POST', '/api/business-holidays', { date: '2026-06-19', name: 'Juneteenth' });
    await handleDeliveryScheduleRequest(denied.req, denied.res, '/api/business-holidays', actor, reader.database);
    expect(denied.res.statusCode).toBe(403);
    expect(reader.database.execute).not.toHaveBeenCalled();

    const invalidDb = makeDb();
    const invalid = httpRequest('POST', '/api/business-holidays', { date: '2026-13-01', name: 'Juneteenth' });
    await handleDeliveryScheduleRequest(invalid.req, invalid.res, '/api/business-holidays', admin, invalidDb.database);
    expect(invalid.res.statusCode).toBe(400);

    const dupDb = makeDb({ existingHoliday: [{ id: 8 }] });
    const dup = httpRequest('POST', '/api/business-holidays', { date: '2026-06-19', location: 'NC', name: 'Juneteenth', notes: 'Federal' });
    await handleDeliveryScheduleRequest(dup.req, dup.res, '/api/business-holidays', admin, dupDb.database);
    expect(dup.res.statusCode).toBe(409);
    expect(dupDb.database.execute).not.toHaveBeenCalled();

    const okDb = makeDb();
    const ok = httpRequest('POST', '/api/business-holidays', { date: '2026-06-19', location: 'NC', name: 'Juneteenth', notes: 'Federal' });
    const handled = await handleDeliveryScheduleRequest(ok.req, ok.res, '/api/business-holidays', admin, okDb.database);
    expect(handled).toBe(true);
    expect(ok.res.statusCode).toBe(201);
    expect(jsonResponse(ok.end)).toEqual({
      ok: true,
      holiday: { id: 300, holidayDate: '2026-06-19', location: 'NC', name: 'Juneteenth', notes: 'Federal' },
    });
    expect(okDb.database.execute.mock.calls[0][0]).toContain('INSERT INTO business_holidays');
    expect(okDb.database.execute.mock.calls[0][1]).toEqual(['2026-06-19', 'NC', 'Juneteenth', 'Federal', 1]);
    expect(okDb.database.query.mock.calls.some((call: any[]) => String(call[0]).includes('INSERT INTO audit_logs') && call[1][2] === 'BUSINESS_HOLIDAY_CREATED')).toBe(true);
  });

  it('maps database duplicate errors to 409', async () => {
    const db = makeDb({
      executeImpl: (sql) => {
        if (sql.includes('INSERT INTO business_holidays')) {
          return Promise.reject(Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' }));
        }
        return null;
      },
    });
    const { req, res } = httpRequest('POST', '/api/business-holidays', { date: '2026-06-19', name: 'Juneteenth' });
    await handleDeliveryScheduleRequest(req, res, '/api/business-holidays', admin, db.database);
    expect(res.statusCode).toBe(409);
  });

  it('DELETE requires admin, returns 404 when missing and 200 with audit on success', async () => {
    const db = makeDb();
    const forbidden = httpRequest('DELETE', '/api/business-holidays/8');
    await handleDeliveryScheduleRequest(forbidden.req, forbidden.res, '/api/business-holidays/8', actor, db.database);
    expect(forbidden.res.statusCode).toBe(403);
    expect(db.database.execute).not.toHaveBeenCalled();

    const missingDb = makeDb({
      executeImpl: (sql) => (sql.includes('DELETE FROM business_holidays') ? [{ affectedRows: 0 }, []] : null),
    });
    const missing = httpRequest('DELETE', '/api/business-holidays/8');
    await handleDeliveryScheduleRequest(missing.req, missing.res, '/api/business-holidays/8', admin, missingDb.database);
    expect(missing.res.statusCode).toBe(404);

    const okDb = makeDb();
    const ok = httpRequest('DELETE', '/api/business-holidays/8');
    await handleDeliveryScheduleRequest(ok.req, ok.res, '/api/business-holidays/8', admin, okDb.database);
    expect(ok.res.statusCode).toBe(200);
    expect(jsonResponse(ok.end)).toEqual({ ok: true, id: 8 });
    expect(okDb.database.execute.mock.calls[0][1]).toEqual([8]);
    expect(okDb.database.query.mock.calls.some((call: any[]) => String(call[0]).includes('INSERT INTO audit_logs') && call[1][2] === 'BUSINESS_HOLIDAY_DELETED')).toBe(true);
  });
});

describe('POST /api/orders/:id/delivery-promise', () => {
  const validBody = { from: '2026-06-16', date: '2026-06-18', note: 'Cliente pidió entrega el jueves' };

  it('validates payload and date ordering', () => {
    expect(deliveryPromiseSchema.safeParse(validBody).success).toBe(true);
    expect(deliveryPromiseSchema.safeParse({ ...validBody, note: 'abc' }).success).toBe(false);
  });

  it('rejects non-owner operators with 403 before locking writes', async () => {
    const db = makeDb({ order: promiseOrder({ user_id: 99 }) });
    const { req, res } = httpRequest('POST', '/api/orders/55/delivery-promise', validBody);
    const broadcast = vi.fn();
    await handleDeliveryScheduleRequest(req, res, '/api/orders/55/delivery-promise', actor, db.database, broadcast);
    expect(res.statusCode).toBe(403);
    expect(db.connection.rollback).toHaveBeenCalledOnce();
    expect(db.connection.execute).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('returns 404 for missing orders, 409 for closed orders and 400 for invalid dates', async () => {
    const missingDb = makeDb({ order: null });
    const missing = httpRequest('POST', '/api/orders/55/delivery-promise', validBody);
    await handleDeliveryScheduleRequest(missing.req, missing.res, '/api/orders/55/delivery-promise', admin, missingDb.database);
    expect(missing.res.statusCode).toBe(404);

    const closedDb = makeDb({ order: promiseOrder({ status: 'Cancelado' }) });
    const closed = httpRequest('POST', '/api/orders/55/delivery-promise', validBody);
    await handleDeliveryScheduleRequest(closed.req, closed.res, '/api/orders/55/delivery-promise', admin, closedDb.database);
    expect(closed.res.statusCode).toBe(409);

    const db = makeDb({ order: promiseOrder() });
    const inverted = httpRequest('POST', '/api/orders/55/delivery-promise', { ...validBody, from: '2026-06-20', date: '2026-06-18' });
    await handleDeliveryScheduleRequest(inverted.req, inverted.res, '/api/orders/55/delivery-promise', admin, db.database);
    expect(inverted.res.statusCode).toBe(400);

    const past = httpRequest('POST', '/api/orders/55/delivery-promise', { ...validBody, from: '2026-06-10', date: '2026-06-14' });
    await handleDeliveryScheduleRequest(past.req, past.res, '/api/orders/55/delivery-promise', admin, db.database);
    expect(past.res.statusCode).toBe(400);
    expect(db.connection.beginTransaction).not.toHaveBeenCalled();
  });

  it('updates the promise, records history/audit and broadcasts for admin or owner', async () => {
    const db = makeDb({ order: promiseOrder(), actorName: 'Favio Andrade' });
    const { req, res, end } = httpRequest('PUT', '/api/orders/55/delivery-promise', validBody);
    const broadcast = vi.fn();
    const handled = await handleDeliveryScheduleRequest(req, res, '/api/orders/55/delivery-promise', actor, db.database, broadcast);
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    const body = jsonResponse(end);
    expect(body).toEqual({
      ok: true,
      promisedDelivery: { from: '2026-06-16', date: '2026-06-18', source: 'manual', note: validBody.note, updatedBy: 7 },
      previous: { from: '2026-06-16', date: '2026-06-17' },
    });
    const queries = db.connectionQueries;
    expect(queries[0].sql).toContain('FOR UPDATE');
    const update = db.connectionExecutes.find((call) => call.sql.includes('UPDATE orders'));
    expect(update!.params).toEqual(['2026-06-16', '2026-06-18', 7, validBody.note, 55]);
    expect(String(update!.sql)).toContain("promised_delivery_source = 'manual'");
    const history = db.connectionExecutes.find((call) => call.sql.includes('INSERT INTO order_schedule_history'));
    expect(history!.sql).toContain("'promised_delivery'");
    expect(history!.params).toEqual([55, '2026-06-16', '2026-06-17', '2026-06-16', '2026-06-18', validBody.note, 7, 'Favio Andrade']);
    expect(db.connectionExecutes.some((call) => call.sql.includes('INSERT INTO audit_logs') && call.sql.includes("'ORDER_PROMISED_DELIVERY_UPDATED'") && call.params[2] === '55')).toBe(true);
    expect(db.connection.commit).toHaveBeenCalledOnce();
    expect(db.connection.release).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledWith('order:updated', expect.objectContaining({
      orderId: 55,
      action: 'PROMISED_DELIVERY_UPDATED',
      promisedDeliveryDate: '2026-06-18',
    }));
  });
});

describe('POST /api/orders/:id/appointment', () => {
  it('still rejects an operator who is not the owner with 403', async () => {
    const db = makeDb({ order: appointmentOrder({ user_id: 99 }) });
    const { req, res } = httpRequest('POST', '/api/orders/55/appointment', {
      status: 'confirmed', date: '2026-06-16', time: '10:30',
    });
    await handleDeliveryScheduleRequest(req, res, '/api/orders/55/appointment', actor, db.database);
    expect(res.statusCode).toBe(403);
    expect(db.connection.execute).not.toHaveBeenCalled();
  });

  it('validates required date/time for confirmed and closed order status', async () => {
    const schemaCheck = appointmentRequestSchema.safeParse({ status: 'invalid' });
    expect(schemaCheck.success).toBe(false);

    for (const variant of [
      { body: { status: 'confirmed', date: '2026-06-16' }, expected: 400 },
      { body: { status: 'confirmed', date: '2026-06-14', time: '10:30' }, expected: 400 },
      { body: { status: 'confirmed', date: '2026-06-16', time: '99:99' }, expected: 400 },
    ]) {
      const db = makeDb({ order: appointmentOrder() });
      const { req, res } = httpRequest('POST', '/api/orders/55/appointment', variant.body);
      await handleDeliveryScheduleRequest(req, res, '/api/orders/55/appointment', actor, db.database);
      expect(res.statusCode).toBe(variant.expected);
      expect(db.connection.execute).not.toHaveBeenCalled();
    }

    for (const status of ['Cancelado', 'Archivado', 'Reembolsado', 'Entregado']) {
      const db = makeDb({ order: appointmentOrder({ status }) });
      const { req, res } = httpRequest('POST', '/api/orders/55/appointment', {
        status: 'confirmed', date: '2026-06-16', time: '10:30',
      });
      await handleDeliveryScheduleRequest(req, res, '/api/orders/55/appointment', admin, db.database);
      expect(res.statusCode).toBe(409);
    }
  });

  it('confirms a yard pickup appointment, advances En Preparación to Listo para Retiro and merges existing preparation_details', async () => {
    const db = makeDb({
      order: appointmentOrder({
        preparation_details: JSON.stringify({ yardNotified: true, channel: 'call', failedCall: false, failedCallNotes: '', customerConfirmed: false, dateFrom: '', dateTo: '', balanceNotified: true, paymentMethodsNotified: true, corePlan: 'return_core', deliveryType: 'retiro_tienda', address: '', screenshots: [] }),
      }),
    });
    const { req, res, end } = httpRequest('POST', '/api/orders/55/appointment', {
      status: 'confirmed', date: '2026-06-16', time: '10:30', customerNotes: 'Preguntar por Recepción',
    });
    const broadcast = vi.fn();
    await handleDeliveryScheduleRequest(req, res, '/api/orders/55/appointment', actor, db.database, broadcast);

    expect(res.statusCode).toBe(200);
    expect(jsonResponse(end)).toEqual({
      ok: true,
      appointment: { status: 'confirmed', date: '2026-06-16', time: '10:30', modality: 'retiro_tienda' },
      status: 'listo_retiro',
    });

    const orderUpdate = db.connectionExecutes.find((call) => call.sql.includes('UPDATE orders') && call.sql.includes('appointment_status = ?'))!;
    expect(orderUpdate.params[0]).toBe('2026-06-16');
    expect(orderUpdate.params[1]).toBe('10:30');
    expect(orderUpdate.params[2]).toBe('confirmed');
    expect(orderUpdate.params[9]).toBe(0); // modality not provided
    const prepParam = JSON.parse(String(orderUpdate.params[12]));
    expect(prepParam).toMatchObject({
      yardNotified: true,
      appointmentStatus: 'confirmed',
      appointmentDate: '2026-06-16',
      appointmentTime: '10:30',
      dateFrom: '2026-06-16',
      dateTo: '2026-06-16',
      customerNotes: 'Preguntar por Recepción',
    });
    expect(orderUpdate.params[11]).toBe(1);

    const statusUpdate = db.connectionExecutes.find((call) => call.sql === 'UPDATE orders SET status = ? WHERE id = ?');
    expect(statusUpdate!.params).toEqual(['Listo para Retiro', 55]);
    const statusOrder = db.connectionExecutes.find((call) => call.sql.includes('INSERT INTO status_orders'))!;
    expect(statusOrder.params[1]).toBe('Listo para Retiro');

    const history = db.connectionExecutes.find((call) => call.sql.includes('INSERT INTO order_schedule_history'))!;
    expect(history.params).toEqual([55, 'confirmed', null, null, '2026-06-16', '10:30', 'retiro_tienda', null, 7, 'Actor Prueba']);
    expect(db.connectionExecutes.some((call) => call.sql.includes('INSERT INTO audit_logs') && call.params[2] === 'ORDER_APPOINTMENT_UPDATED')).toBe(true);
    expect(broadcast).toHaveBeenCalledWith('order:updated', expect.objectContaining({ orderId: 55, action: 'APPOINTMENT_UPDATED', appointmentStatus: 'confirmed' }));
  });

  it('advances to Listo para Despacho when modality is envío a domicilio and updates shipping_toggle', async () => {
    const db = makeDb({ order: appointmentOrder() });
    const { req, res, end } = httpRequest('POST', '/api/orders/55/appointment', {
      status: 'confirmed', date: '2026-06-16', time: '14:00', modality: 'envio_domicilio',
    });
    await handleDeliveryScheduleRequest(req, res, '/api/orders/55/appointment', admin, db.database);
    expect(res.statusCode).toBe(200);
    expect(jsonResponse(end)).toMatchObject({
      appointment: { status: 'confirmed', date: '2026-06-16', time: '14:00', modality: 'envio_domicilio' },
      status: 'listo_despacho',
    });
    const orderUpdate = db.connectionExecutes.find((call) => call.sql.includes('appointment_status = ?'))!;
    expect(orderUpdate.params[9]).toBe(1);
    expect(orderUpdate.params[10]).toBe(1);
    expect(orderUpdate.params[11]).toBe(0); // no preparation_details exists: never fabricated
    const statusOrder = db.connectionExecutes.find((call) => call.sql.includes('INSERT INTO status_orders'))!;
    expect(statusOrder.params[1]).toBe('Listo para Despacho');
  });

  it('does not advance status for pending_confirmation, and does not fabricate preparation_details', async () => {
    const db = makeDb({ order: appointmentOrder() });
    const { req, res, end } = httpRequest('POST', '/api/orders/55/appointment', {
      status: 'pending_confirmation', customerNotes: 'Cliente confirmará mañana',
    });
    await handleDeliveryScheduleRequest(req, res, '/api/orders/55/appointment', actor, db.database);
    expect(res.statusCode).toBe(200);
    expect(jsonResponse(end)).toEqual({
      ok: true,
      appointment: { status: 'pending_confirmation', date: null, time: null, modality: 'retiro_tienda' },
      status: 'en_preparacion',
    });
    expect(db.connectionExecutes.some((call) => call.sql.includes('INSERT INTO status_orders'))).toBe(false);
    expect(db.connectionExecutes.some((call) => call.sql === 'UPDATE orders SET status = ? WHERE id = ?')).toBe(false);
    const history = db.connectionExecutes.find((call) => call.sql.includes('INSERT INTO order_schedule_history'))!;
    expect(history.params[1]).toBe('pending_confirmation');
    const orderUpdate = db.connectionExecutes.find((call) => call.sql.includes('appointment_status = ?'))!;
    expect(orderUpdate.params[11]).toBe(0);
    expect(orderUpdate.params[12]).toBeNull();
  });

  it('keeps an already Listo para Retiro order status when confirming an appointment', async () => {
    const db = makeDb({ order: appointmentOrder({ status: 'Listo para Retiro' }) });
    const { req, res, end } = httpRequest('POST', '/api/orders/55/appointment', {
      status: 'confirmed', date: '2026-06-16', time: '10:30',
    });
    await handleDeliveryScheduleRequest(req, res, '/api/orders/55/appointment', actor, db.database);
    expect(res.statusCode).toBe(200);
    expect(jsonResponse(end).status).toBe('listo_retiro');
    expect(db.connectionExecutes.some((call) => call.sql.includes('INSERT INTO status_orders'))).toBe(false);
    expect(db.connectionExecutes.some((call) => call.sql === 'UPDATE orders SET status = ? WHERE id = ?')).toBe(false);
  });

  it('requires a reason when modifying an existing confirmed appointment and resets reminder trace', async () => {
    const existing = appointmentOrder({
      appointment_status: 'confirmed',
      scheduled_pickup_date: '2026-06-15',
      scheduled_pickup_time: '10:30:00',
      appointment_reminder_status: 'sent',
      appointment_reminder_sent_at: new Date('2026-06-15T12:05:00Z'),
      appointment_reminder_last_error: null,
    });
    const noReason = makeDb({ order: existing });
    const first = httpRequest('POST', '/api/orders/55/appointment', {
      status: 'confirmed', date: '2026-06-15', time: '14:00',
    });
    await handleDeliveryScheduleRequest(first.req, first.res, '/api/orders/55/appointment', actor, noReason.database);
    expect(first.res.statusCode).toBe(400);
    expect(noReason.connection.execute).not.toHaveBeenCalled();

    const withReason = makeDb({ order: existing });
    withReason.database.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM orders o') && sql.includes('WHERE o.id = ?')) {
        return [[{
          id: 55, order_code: 'ORD-55', status: 'listo_retiro', shipping_toggle: 0,
          appointment_date: '2026-06-15', appointment_time: '14:00', scheduled_pickup_date: '2026-06-15', scheduled_pickup_time: '14:00:00',
          appointment_status: 'confirmed', appointment_reminder_status: null, user_id: 7,
          customer_name: 'Juan Perez', advisor_name: 'Favio Andrade',
        }], []];
      }
      return [[], []];
    });
    const second = httpRequest('POST', '/api/orders/55/appointment', {
      status: 'confirmed', date: '2026-06-15', time: '14:00', reason: 'Cliente cambió la hora',
    });
    await handleDeliveryScheduleRequest(second.req, second.res, '/api/orders/55/appointment', actor, withReason.database);
    expect(second.res.statusCode).toBe(200);
    const orderUpdate = withReason.connectionExecutes.find((call) => call.sql.includes('appointment_status = ?'))!;
    expect(orderUpdate.params[6]).toBe('Cliente cambió la hora');
    expect(orderUpdate.params[7]).toBeNull(); // reminder status reset
    expect(orderUpdate.params[8]).toBeNull(); // last error reset
    const history = withReason.connectionExecutes.find((call) => call.sql.includes('INSERT INTO order_schedule_history'))!;
    expect(history.params[1]).toBe('rescheduled');
    expect(history.params[5]).toBe('14:00');
    expect(history.params[7]).toBe('Cliente cambió la hora');
    const correction = withReason.databaseExecutes.find((call) => call.sql.includes('INSERT IGNORE INTO notification_outbox'));
    expect(correction).toBeTruthy();
    expect(correction!.params[1]).toBe('recogida-correccion:55:2026-06-15:14:00');
  });
});

describe('ensureOfficialBusinessHolidays', () => {
  it('seeds the official NC holiday calendar once when the table is empty', async () => {
    const calls: Array<{ sql: string; params: any[] }> = [];
    const db = {
      query: vi.fn(async (sql: string, params: any[] = []) => {
        calls.push({ sql, params });
        if (sql.includes('COUNT(*)')) return [[{ total: 0 }], []];
        return [{ affectedRows: 26 }, []];
      }),
    };
    await ensureOfficialBusinessHolidays(db as any);
    expect(calls).toHaveLength(2);
    expect(calls[0].sql).toContain("location = 'NC'");
    expect(calls[1].sql).toContain('INSERT INTO business_holidays');
    expect(calls[1].params.filter((value) => value === 'NC')).toHaveLength(26);
    expect(calls[1].params).toContain('2027-12-31');
    expect(calls[1].params).not.toContain('2027-02-15');
  });

  it('leaves existing official or manually edited holidays untouched', async () => {
    const query = vi.fn(async () => [[{ total: 26 }], []]);
    await ensureOfficialBusinessHolidays({ query } as any);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
