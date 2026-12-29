import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  correctionDedupeKey,
  processDeliveryReminders,
  queueAppointmentRescheduleNotice,
  reminderDedupeKey,
  startDeliveryReminderScheduler,
} from '../src/server/deliveryReminderScheduler';
import { verifyPatioMediaToken } from '../src/server/publicMedia';

const TODAY = '2026-06-15';
const AT_0800_ET = new Date('2026-06-15T12:00:00Z');
const BEFORE_0800_ET = new Date('2026-06-15T11:00:00Z');

type QueryCall = { sql: string; params: any[] };
type ExecuteCall = { sql: string; params: any[] };

const reminderRow = (overrides: Record<string, unknown> = {}) => ({
  id: 10,
  order_code: 'ORD-10',
  status: 'listo_retiro',
  shipping_toggle: 0,
  appointment_date: TODAY,
  appointment_time: '10:30',
  scheduled_pickup_date: TODAY,
  scheduled_pickup_time: '10:30:00',
  product_type: 'Transmission',
  product_specs: 'AT, 4x2, 2.0L',
  vin_nr: '1HGCM82633A004352',
  yard_ready_photos: null,
  claim_ready_photos: null,
  year: 2016,
  brand: 'NISSAN',
  model: 'Sentra',
  appointment_status: 'confirmed',
  appointment_reminder_status: null,
  user_id: 7,
  customer_name: 'Juan Perez',
  advisor_name: 'Favio Andrade',
  ...overrides,
});

const enabledChannel = {
  channel_key: 'ENTREGA_PROGRAMADA',
  channel_name: 'Aviso de entrega programada',
  is_enabled: 1,
  target_type: 'configurable_multicast',
  superadmin_enabled: 1,
  operator_ids: '[]',
  external_contact_ids: '[]',
};

const createPool = (opts: {
  orders?: Record<string, unknown>[];
  orderById?: Record<string, unknown>;
  channel?: Record<string, unknown>;
  admins?: Record<string, unknown>[];
  operators?: Record<string, unknown>[];
  contacts?: Record<string, unknown>[];
  existingMarker?: { id: number; status: string };
  sentMarkers?: Record<string, unknown>[];
  insertAffected?: number;
  execute?: (sql: string, params: any[]) => any;
} = {}) => {
  const queries: QueryCall[] = [];
  const executes: ExecuteCall[] = [];
  let nextInsertId = 500;
  const pool: any = {
    query: vi.fn(async (sql: string, params: any[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('FROM orders o') && sql.includes('WHERE o.id = ?')) {
        return [opts.orderById ? [opts.orderById] : [], []];
      }
      if (sql.includes('o.appointment_status = \'confirmed\'')) {
        return [opts.orders ?? [], []];
      }
      if (sql.includes('FROM whatsapp_notification_settings')) {
        return [[opts.channel ?? enabledChannel], []];
      }
      if (sql.includes("FROM users WHERE role = 'admin'")) {
        return [opts.admins ?? [{ id: 1, name: 'Admin', phone: '+19105550001' }], []];
      }
      if (sql.includes('FROM users WHERE id IN (?)')) {
        return [opts.operators ?? [], []];
      }
      if (sql.includes('FROM whatsapp_external_contacts')) {
        return [opts.contacts ?? [], []];
      }
      if (sql.includes("status = 'sent'") && sql.includes('dedupe_key')) {
        return [opts.sentMarkers ?? [], []];
      }
      if (sql.includes('SELECT id, status FROM notification_outbox WHERE dedupe_key')) {
        return [opts.existingMarker ? [opts.existingMarker] : [], []];
      }
      return [[], []];
    }),
    execute: vi.fn(async (sql: string, params: any[] = []) => {
      executes.push({ sql, params });
      if (opts.execute) {
        const custom = opts.execute(sql, params);
        if (custom) return custom;
      }
      if (sql.includes('INSERT IGNORE INTO notification_outbox')) {
        return [{ insertId: nextInsertId++, affectedRows: opts.insertAffected ?? 1 }, []];
      }
      return [{ insertId: nextInsertId++, affectedRows: 1 }, []];
    }),
  };
  return { pool, queries, executes };
};

const createWasender = (impl?: (payload: any) => Promise<any>) => ({
  configured: true,
  sendText: vi.fn(impl ?? (async (payload: any) => ({ success: true, data: { id: 'msg-1', to: payload.to } }))),
} as any);

const PHOTO_SECRET = 'unit-test-secret-for-reminder-photos-0123456789';
const originalJwtSecret = process.env.JWT_SECRET;
const originalAppUrl = process.env.APP_URL;

const parsePhotoInserts = (executes: ExecuteCall[]) => executes
  .filter((call) => {
    if (!call.sql.includes('INSERT IGNORE INTO notification_outbox')) return false;
    try {
      return JSON.parse(call.params[0])?.mediaType === 'image';
    } catch {
      return false;
    }
  })
  .map((call) => ({ body: JSON.parse(call.params[0]), dedupeKey: call.params[1] }));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
  if (originalAppUrl === undefined) delete process.env.APP_URL;
  else process.env.APP_URL = originalAppUrl;
});

describe('delivery reminder scheduler core', () => {
  it('does nothing before 08:00 America/New_York without force', async () => {
    const { pool, queries } = createPool({ orders: [reminderRow()] });
    const summary = await processDeliveryReminders(pool, createWasender(), { now: BEFORE_0800_ET });
    expect(summary.skippedReason).toMatch(/8:00/);
    expect(summary.processed).toBe(0);
    expect(queries).toHaveLength(0);
  });

  it('handles an empty day without queries to recipients', async () => {
    const { pool, queries } = createPool({ orders: [] });
    const summary = await processDeliveryReminders(pool, createWasender(), { now: AT_0800_ET });
    expect(summary).toMatchObject({ date: TODAY, processed: 0, sent: 0, skipped: 0, failed: 0, details: [] });
    expect(queries.length).toBe(1);
  });

  it('sends the 08:00 notice with order data and records sent trace + idempotent marker', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { pool, executes } = createPool({ orders: [reminderRow()] });
    const wasender = createWasender();
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET });

    expect(summary).toMatchObject({ date: TODAY, processed: 1, sent: 1, skipped: 0, failed: 0 });
    expect(summary.details[0]).toMatchObject({ orderId: 10, orderCode: 'ORD-10', status: 'sent', recipients: 1, dispatched: 1 });
    expect(wasender.sendText).toHaveBeenCalledTimes(1);
    const payload = wasender.sendText.mock.calls[0][0];
    expect(payload.to).toBe('+19105550001');
    expect(payload.text).toContain('Radar · Recogida programada hoy');
    expect(payload.text).toContain('Orden: ORD-10');
    expect(payload.text).toContain('Juan Perez');
    expect(payload.text).toContain('VIN: 1HGCM82633A004352');
    expect(payload.text).toContain('Descripción: AT, 4x2, 2.0L');
    expect(payload.text).not.toContain('📷');
    expect(payload.text).toContain('10:30 a. m.');
    expect(payload.text).toContain('Favio Andrade');
    expect(parsePhotoInserts(executes)).toHaveLength(0);

    const markerInsert = executes.find((call) => call.sql.includes('INSERT IGNORE INTO notification_outbox') && call.params[1] === reminderDedupeKey(10, TODAY));
    expect(markerInsert).toBeTruthy();
    expect(JSON.parse(markerInsert!.params[0]).kind).toBe('delivery_reminder_marker');
    expect(executes.some((call) => call.sql.includes("appointment_reminder_status='sent'") && call.params[0] === 10)).toBe(true);
    expect(executes.some((call) => call.sql.includes('UPDATE notification_outbox SET status=?') && call.params[0] === 'sent')).toBe(true);
  });

  it('queues signed Yard photos after the reminder text without sending them inline', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.env.JWT_SECRET = PHOTO_SECRET;
    process.env.APP_URL = 'https://radar.test/';
    const photos = ['/uploads/ready-1.jpg', '/uploads/ready-2.png'];
    const { pool, executes } = createPool({
      orders: [reminderRow({ yard_ready_photos: JSON.stringify(photos) })],
    });
    const wasender = createWasender();
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET });

    expect(summary).toMatchObject({ processed: 1, sent: 1, skipped: 0, failed: 0 });
    expect(wasender.sendText).toHaveBeenCalledTimes(1);
    const payload = wasender.sendText.mock.calls[0][0];
    expect(payload.text).toContain('VIN: 1HGCM82633A004352');
    expect(payload.text).toContain('Descripción: AT, 4x2, 2.0L');
    expect(payload.text).toContain('📷 2 fotos de la pieza a continuación');

    const photoInserts = parsePhotoInserts(executes);
    expect(photoInserts).toHaveLength(2);
    photoInserts.forEach((insert, index) => {
      expect(insert.body).toMatchObject({ to: '+19105550001', text: '', mediaType: 'image' });
      expect(insert.body.mediaUrl).toMatch(/^https:\/\/radar\.test\/media\/patio\//);
      expect(verifyPatioMediaToken(insert.body.mediaUrl.split('/media/patio/')[1])).toBe(photos[index].replace('/uploads/', ''));
      expect(insert.dedupeKey).toBe(`500:ENTREGA_PROGRAMADA:+19105550001:photo:${index + 1}`);
    });
    expect(executes.some((call) => call.sql.includes("VALUES (?,'pending',0,?)") && JSON.parse(call.params[0]).mediaType === 'image')).toBe(true);
  });

  it('uses claim replacement Yard photos when the order has no regular ready photos', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.env.JWT_SECRET = PHOTO_SECRET;
    process.env.APP_URL = 'https://radar.test';
    const { pool, executes } = createPool({
      orders: [reminderRow({ claim_ready_photos: JSON.stringify(['/uploads/claim-1.webp']) })],
    });
    const wasender = createWasender();
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET });

    expect(summary).toMatchObject({ processed: 1, sent: 1, skipped: 0, failed: 0 });
    expect(wasender.sendText.mock.calls[0][0].text).toContain('📷 1 foto de la pieza a continuación');
    const photoInserts = parsePhotoInserts(executes);
    expect(photoInserts).toHaveLength(1);
    expect(verifyPatioMediaToken(photoInserts[0].body.mediaUrl.split('/media/patio/')[1])).toBe('claim-1.webp');
  });

  it('sends the reminder without photos when signing them is unavailable', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    delete process.env.JWT_SECRET;
    process.env.APP_URL = 'https://radar.test';
    const { pool, executes } = createPool({
      orders: [reminderRow({ yard_ready_photos: JSON.stringify(['/uploads/ready-1.jpg']) })],
    });
    const wasender = createWasender();
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET });

    expect(summary).toMatchObject({ processed: 1, sent: 1, skipped: 0, failed: 0 });
    const payload = wasender.sendText.mock.calls[0][0];
    expect(payload.text).toContain('Radar · Recogida programada hoy');
    expect(payload.text).not.toContain('📷');
    expect(parsePhotoInserts(executes)).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('JWT_SECRET'));
  });

  it('queues signed Yard photo URLs in the outbox event when dispatch is false', async () => {
    process.env.JWT_SECRET = PHOTO_SECRET;
    process.env.APP_URL = 'https://radar.test';
    const { pool, executes } = createPool({
      orders: [reminderRow({ yard_ready_photos: JSON.stringify(['/uploads/ready-1.jpg']) })],
    });
    const wasender = createWasender();
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET, dispatch: false });

    expect(summary).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 0, queued: 1 });
    expect(wasender.sendText).not.toHaveBeenCalled();
    const queued = executes.find((call) => call.sql.includes('INSERT IGNORE INTO notification_outbox') && call.params[1] === reminderDedupeKey(10, TODAY));
    const payload = JSON.parse(queued!.params[0]);
    expect(payload.messageText).toContain('📷 1 foto de la pieza a continuación');
    expect(payload.context.photoMediaUrls).toHaveLength(1);
    expect(payload.context.photoMediaUrls[0]).toMatch(/^https:\/\/radar\.test\/media\/patio\//);
  });

  it('marks the order skipped when Wasender is not configured, without crashing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { pool, executes } = createPool({ orders: [reminderRow()] });
    const wasender = { configured: false, sendText: vi.fn() } as any;
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET });

    expect(summary).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0 });
    expect(wasender.sendText).not.toHaveBeenCalled();
    const trace = executes.find((call) => call.sql.startsWith('UPDATE orders SET appointment_reminder_status=?'));
    expect(trace?.params[0]).toBe('skipped');
    expect(String(trace?.params[1])).toMatch(/WhatsApp no está habilitada/);
    expect(executes.some((call) => call.sql.includes("'delivery_reminder_marker'") || JSON.stringify(call.params).includes('delivery_reminder_marker'))).toBe(false);
  });

  it('marks the order skipped when the channel has no configured recipients', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { pool, executes, queries } = createPool({
      orders: [reminderRow()],
      channel: { ...enabledChannel, superadmin_enabled: 0, operator_ids: '[]', external_contact_ids: '[]' },
    });
    const wasender = createWasender();
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET });

    expect(summary).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0 });
    expect(wasender.sendText).not.toHaveBeenCalled();
    const trace = executes.find((call) => call.sql.startsWith('UPDATE orders SET appointment_reminder_status=?'));
    expect(trace?.params[0]).toBe('skipped');
    expect(String(trace?.params[1])).toContain('Sin destinatarios configurados');
    expect(queries.some((call) => call.sql.includes("FROM users WHERE role = 'admin'"))).toBe(false);
  });

  it('deduplicates an order/date already processed (marker exists and is not sending)', async () => {
    const { pool, executes } = createPool({
      orders: [reminderRow()],
      insertAffected: 0,
      existingMarker: { id: 77, status: 'sent' },
    });
    const wasender = createWasender();
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET });

    expect(summary).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0 });
    expect(summary.details[0].message).toContain('ya fue procesado');
    expect(wasender.sendText).not.toHaveBeenCalled();
    const trace = executes.find((call) => call.sql.startsWith('UPDATE orders SET appointment_reminder_status=?'));
    expect(trace?.params[0]).toBe('skipped');
  });

  it('queues an outbox event when dispatch is false', async () => {
    const { pool, executes } = createPool({ orders: [reminderRow()] });
    const wasender = createWasender();
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET, dispatch: false });

    expect(summary).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 0, queued: 1 });
    expect(wasender.sendText).not.toHaveBeenCalled();
    const queued = executes.find((call) => call.sql.includes('INSERT IGNORE INTO notification_outbox'));
    expect(queued?.params[1]).toBe(reminderDedupeKey(10, TODAY));
    const payload = JSON.parse(queued!.params[0]);
    expect(payload).toMatchObject({ kind: 'event', eventKey: 'ENTREGA_PROGRAMADA' });
    expect(payload.messageText).toContain('Radar · Recogida programada hoy');
    const trace = executes.find((call) => call.sql.startsWith('UPDATE orders SET appointment_reminder_status=?'));
    expect(trace?.params[0]).toBe('pending');
  });

  it('records failed trace and per-recipient retry row when delivery fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { pool, executes } = createPool({ orders: [reminderRow()] });
    const wasender = createWasender(async () => { throw new Error('fallo de red'); });
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET });

    expect(summary).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 1 });
    expect(wasender.sendText).toHaveBeenCalledTimes(1);
    const trace = executes.find((call) => call.sql.startsWith('UPDATE orders SET appointment_reminder_status=?'));
    expect(trace?.params[0]).toBe('failed');
    expect(String(trace?.params[1])).toMatch(/No se pudo entregar/);
    expect(executes.some((call) => call.sql.includes("status='retry'") && String(call.params[0]).includes('fallo de red'))).toBe(true);
    expect(executes.some((call) => call.sql === 'UPDATE notification_outbox SET status=?, last_error=? WHERE id=?' && call.params[0] === 'failed')).toBe(true);
  });

  it('skips closed orders defensively even if returned by the query', async () => {
    const { pool, executes } = createPool({ orders: [reminderRow({ status: 'Entregado' })] });
    const wasender = createWasender();
    const summary = await processDeliveryReminders(pool, wasender, { now: AT_0800_ET });

    expect(summary).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0 });
    expect(wasender.sendText).not.toHaveBeenCalled();
    const trace = executes.find((call) => call.sql.startsWith('UPDATE orders SET appointment_reminder_status=?'));
    expect(trace?.params[0]).toBe('skipped');
    expect(String(trace?.params[1])).toMatch(/Orden entregado/);
  });
});

describe('appointment reschedule correction notice', () => {
  it('does not queue corrections for a past date', async () => {
    const { pool, executes } = createPool({
      orderById: reminderRow({ appointment_date: '2026-06-14', scheduled_pickup_date: '2026-06-14' }),
    });
    const result = await queueAppointmentRescheduleNotice(pool, 10, {
      previousDate: '2026-06-14',
      previousTime: '10:30',
      previousReminderSent: true,
      now: AT_0800_ET,
    });
    expect(result.queued).toBe(false);
    expect(result.reason).toMatch(/no correspondía a hoy/);
    expect(executes).toHaveLength(0);
  });

  it('does not queue when no notice was sent yet today', async () => {
    const { pool, executes } = createPool({
      orderById: reminderRow({ appointment_time: '14:00', scheduled_pickup_time: '14:00:00' }),
    });
    const result = await queueAppointmentRescheduleNotice(pool, 10, {
      previousDate: TODAY,
      previousTime: '10:30',
      previousReminderSent: false,
      now: AT_0800_ET,
    });
    expect(result.queued).toBe(false);
    expect(result.reason).toMatch(/aún no se ha enviado/);
    expect(executes).toHaveLength(0);
  });

  it('queues a correction event with dedupe key and updated message after a same-day reschedule', async () => {
    const { pool, executes } = createPool({
      orderById: reminderRow({ appointment_time: '14:00', scheduled_pickup_time: '14:00:00' }),
    });
    const result = await queueAppointmentRescheduleNotice(pool, 10, {
      previousDate: TODAY,
      previousTime: '10:30',
      previousReminderSent: true,
      now: AT_0800_ET,
    });

    const expectedKey = correctionDedupeKey(10, TODAY, '14:00');
    expect(result).toEqual({ queued: true, dedupeKey: expectedKey });
    const insert = executes.find((call) => call.sql.includes('INSERT IGNORE INTO notification_outbox'));
    expect(insert?.params[1]).toBe(expectedKey);
    const payload = JSON.parse(insert!.params[0]);
    expect(payload.kind).toBe('event');
    expect(payload.eventKey).toBe('ENTREGA_PROGRAMADA');
    expect(payload.messageText).toContain('Radar · Corrección de entrega programada');
    expect(payload.messageText).toContain('2:00 p. m.');
    expect(payload.messageText).toContain('actualizada');
    expect(executes.some((call) => call.sql.includes("appointment_reminder_status='pending'"))).toBe(true);
  });

  it('queues a pending-confirmation correction with sin-fecha/sin-hora key', async () => {
    const { pool, executes } = createPool({
      orderById: reminderRow({
        appointment_status: 'pending_confirmation',
        appointment_date: null,
        appointment_time: null,
        scheduled_pickup_date: null,
        scheduled_pickup_time: null,
      }),
    });
    const result = await queueAppointmentRescheduleNotice(pool, 10, {
      previousDate: TODAY,
      previousTime: '10:30',
      previousReminderSent: true,
      now: AT_0800_ET,
    });
    expect(result.queued).toBe(true);
    expect(result.dedupeKey).toBe('recogida-correccion:10:sin-fecha:sin-hora');
    const payload = JSON.parse(executes.find((call) => call.sql.includes('INSERT IGNORE INTO notification_outbox'))!.params[0]);
    expect(payload.messageText).toContain('Corrección de cita de entrega (pendiente de confirmación)');
    expect(payload.messageText).toContain('espera de confirmación');
  });

  it('reports duplicate corrections and never throws on database errors', async () => {
    const duplicate = createPool({
      orderById: reminderRow({ appointment_time: '14:00', scheduled_pickup_time: '14:00:00' }),
      insertAffected: 0,
    });
    const dupResult = await queueAppointmentRescheduleNotice(duplicate.pool, 10, {
      previousDate: TODAY,
      previousTime: '10:30',
      previousReminderSent: true,
      now: AT_0800_ET,
    });
    expect(dupResult.queued).toBe(false);
    expect(dupResult.reason).toMatch(/ya fue encolada/);

    const brokenPool: any = { query: vi.fn(async () => { throw new Error('db down'); }), execute: vi.fn() };
    const broken = await queueAppointmentRescheduleNotice(brokenPool, 10, { now: AT_0800_ET });
    expect(broken.queued).toBe(false);
    expect(broken.reason).toMatch(/No se pudo encolar/);
  });
});

describe('startDeliveryReminderScheduler', () => {
  it('runs the scheduled job once per local day at/after 08:00 with unref timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(AT_0800_ET);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
      execute: vi.fn(async () => [{ affectedRows: 1 }, []]),
      query: vi.fn(async () => [[{ id: 5, status: 'job_ready', available: 1 }], []]),
    };
    const pool: any = {
      getConnection: vi.fn(async () => connection),
      query: vi.fn(async () => [[], []]),
      execute: vi.fn(async () => [{ affectedRows: 1 }, []]),
    };

    const timer = startDeliveryReminderScheduler(pool, { configured: false } as any, { intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(3000);

    expect(timer).toBeTruthy();
    expect((connection.execute as any).mock.calls.some((call: any[]) => String(call[0]).includes('INSERT IGNORE INTO notification_outbox') && call[1]?.[1] === `job:delivery-reminders:${TODAY}`)).toBe(true);
    expect(pool.execute.mock.calls.some((call) => String(call[0]).includes("status='job_complete'"))).toBe(true);
    clearInterval(timer);
  });

  it('does not start the job before 08:00 local time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BEFORE_0800_ET);
    const pool: any = {
      getConnection: vi.fn(async () => { throw new Error('should not connect before 08:00'); }),
      query: vi.fn(async () => [[], []]),
      execute: vi.fn(async () => [{ affectedRows: 1 }, []]),
    };
    const timer = startDeliveryReminderScheduler(pool, { configured: false } as any, { intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(pool.getConnection).not.toHaveBeenCalled();
    clearInterval(timer);
  });
});
