import path from 'node:path';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { WasenderClient } from '../integrations/wasender/client';
import {
  dispatchSystemNotification,
  resolveRecipientsForEvent,
} from '../integrations/wasender/notificationService';
import { formatEntregaProgramadaMessage } from '../integrations/wasender/notificationTemplates';
import { buildPatioMediaUrl } from './publicMedia';
import { runScheduledJob } from './scheduledJobs';
import { parseYardReadyPhotoList } from '../utils/yardReadyPhotos';
import {
  businessDate,
  businessTime,
  formatTimeEt,
  isValidDateText,
  isValidTimeText,
  normalizeTimeText,
} from '../utils/businessCalendar';

/** Hora local de Carolina del Norte en la que se dispara el aviso diario. */
export const DELIVERY_REMINDER_START_TIME = '08:00';
export const DELIVERY_REMINDER_CHANNEL = 'ENTREGA_PROGRAMADA' as const;
export const DELIVERY_REMINDER_JOB_PREFIX = 'delivery-reminders:';

const CLOSED_ORDER_STATUSES = new Set(['cancelado', 'archivado', 'reembolsado', 'entregado']);

export interface ReminderWasenderLike {
  configured?: boolean;
  sendText?: (payload: { to: string; text: string }) => Promise<unknown>;
  isTestMode?: boolean;
  designatedTestPhone?: string;
}

export type DeliveryReminderDetailStatus = 'sent' | 'skipped' | 'failed' | 'pending';

export interface DeliveryReminderDetail {
  orderId: number;
  orderCode: string;
  status: DeliveryReminderDetailStatus;
  message?: string;
  recipients?: number;
  dispatched?: number;
}

export interface DeliveryReminderSummary {
  date: string;
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  queued: number;
  details: DeliveryReminderDetail[];
  skippedReason?: string;
}

export interface ProcessDeliveryRemindersOptions {
  now?: Date;
  /** Alternativa a pasar wasender como segundo argumento. */
  wasender?: ReminderWasenderLike | null;
  /**
   * true (por defecto): resuelve destinatarios y despacha de inmediato usando la cola
   * existente (dispatchSystemNotification crea las filas por destinatario y sus reintentos).
   * false: solo encola el evento en notification_outbox para que el worker lo expanda.
   */
  dispatch?: boolean;
  /** Ignora la regla de las 08:00 a. m. (hora de Carolina del Norte). */
  force?: boolean;
}

export interface RescheduleNoticeOptions {
  previousDate?: string | null;
  previousTime?: string | null;
  previousStatus?: string | null;
  /** Si el endpoint ya reinició la traza, permite indicar que el aviso anterior sí se envió. */
  previousReminderSent?: boolean;
  now?: Date;
}

export interface RescheduleNoticeResult {
  queued: boolean;
  dedupeKey?: string;
  reason?: string;
}

interface ReminderOrderRow extends RowDataPacket {
  id: number | string;
  order_code?: string | null;
  status?: string | null;
  shipping_toggle?: number | boolean | null;
  scheduled_pickup_date?: Date | string | null;
  appointment_date?: string | null;
  appointment_time?: string | null;
  product_type?: string | null;
  product_specs?: string | null;
  vin_nr?: string | null;
  yard_ready_photos?: unknown;
  claim_ready_photos?: unknown;
  year?: string | number | null;
  brand?: string | null;
  model?: string | null;
  appointment_status?: string | null;
  appointment_reminder_status?: string | null;
  user_id?: number | string | null;
  customer_name?: string | null;
  contact_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  advisor_name?: string | null;
}

export const normalizeScheduleStatus = (value: unknown): string =>
  String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z]+/g, '_')
    .replace(/^_|_$/g, '');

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
  const text = String(value).trim();
  const match = text.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  return normalizeTimeText(`${match[1]}:${match[2]}`);
};

const customerNameFromRow = (row: ReminderOrderRow): string =>
  String(
    row.customer_name
    || row.contact_name
    || [row.first_name, row.last_name].filter(Boolean).join(' ')
    || 'Cliente sin nombre',
  ).trim();

const modalityFromRow = (row: Pick<ReminderOrderRow, 'shipping_toggle'>): 'retiro_tienda' | 'envio_domicilio' =>
  Number(row.shipping_toggle) === 1 || row.shipping_toggle === true ? 'envio_domicilio' : 'retiro_tienda';

export const reminderDedupeKey = (orderId: number | string, date: string) =>
  `recogida-aviso:${orderId}:${date}`;

export const correctionDedupeKey = (
  orderId: number | string,
  date: string | null | undefined,
  time: string | null | undefined,
) => `recogida-correccion:${orderId}:${date || 'sin-fecha'}:${time || 'sin-hora'}`;

const updateOrderReminderTrace = async (
  pool: Pool,
  orderId: number,
  status: 'sent' | 'skipped' | 'failed' | 'pending',
  lastError: string | null,
) => {
  if (status === 'sent') {
    await pool.execute(
      "UPDATE orders SET appointment_reminder_status='sent', appointment_reminder_sent_at=NOW(), appointment_reminder_last_error=NULL WHERE id=?",
      [orderId],
    );
    return;
  }
  await pool.execute(
    'UPDATE orders SET appointment_reminder_status=?, appointment_reminder_last_error=? WHERE id=?',
    [status, lastError, orderId],
  );
};

const updateOutboxMarker = async (
  pool: Pool,
  outboxId: number,
  status: 'sent' | 'skipped' | 'failed' | 'pending',
  lastError: string | null,
) => {
  await pool.execute('UPDATE notification_outbox SET status=?, last_error=? WHERE id=?', [status, lastError, outboxId]);
};

const buildReminderMessage = (
  row: ReminderOrderRow,
  date: string,
  time: string | null,
  correction = false,
  pendingConfirmation = false,
  photoCount = 0,
) => formatEntregaProgramadaMessage({
  orderCode: String(row.order_code || `ORD-${row.id}`),
  customerName: customerNameFromRow(row),
  mainPart: row.product_type || '',
  vehicleYear: row.year ?? '',
  vehicleMake: row.brand || '',
  vehicleModel: row.model || '',
  vin: row.vin_nr || '',
  productSpecs: row.product_specs || '',
  photoCount,
  modality: modalityFromRow(row),
  date,
  time,
  advisorName: row.advisor_name || 'Sin asignar',
  correction,
  pendingConfirmation,
});

const resolveReminderBaseUrl = (): string => {
  const configured = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const port = process.env.PORT || process.env.API_PORT || '3000';
  return `http://127.0.0.1:${port}`;
};

const buildReminderPhotoUrls = (row: ReminderOrderRow): string[] => {
  const yardPhotos = parseYardReadyPhotoList(row.yard_ready_photos);
  const photos = yardPhotos.length > 0 ? yardPhotos : parseYardReadyPhotoList(row.claim_ready_photos);
  if (photos.length === 0) return [];

  const baseUrl = resolveReminderBaseUrl();
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const photo of photos) {
    const filename = path.basename(photo);
    if (seen.has(filename)) continue;
    const mediaUrl = buildPatioMediaUrl(baseUrl, filename);
    if (!mediaUrl) continue;
    seen.add(filename);
    urls.push(mediaUrl);
  }
  if (urls.length === 0) {
    console.warn('[Delivery Reminders] No se pudieron firmar las fotos de yarda. Revisa JWT_SECRET.');
  }
  return urls;
};

const REMINDER_ORDER_SELECT = `
  SELECT o.id, o.order_code, o.status, o.shipping_toggle,
         DATE_FORMAT(o.scheduled_pickup_date, '%Y-%m-%d') AS appointment_date,
         DATE_FORMAT(o.scheduled_pickup_time, '%H:%i') AS appointment_time,
         o.scheduled_pickup_date, o.scheduled_pickup_time,
         o.product_type, o.product_specs, o.vin_nr, o.yard_ready_photos, o.claim_ready_photos,
         o.year, o.brand, o.model,
         o.appointment_status, o.appointment_reminder_status, o.user_id,
         COALESCE(
           NULLIF(o.contact_name, ''),
           NULLIF(TRIM(CONCAT_WS(' ', c.first_name, c.last_name)), ''),
           'Cliente sin nombre'
         ) AS customer_name,
         c.first_name, c.last_name,
         u.name AS advisor_name
  FROM orders o
  LEFT JOIN customers c ON c.id = o.customer_id
  LEFT JOIN users u ON u.id = o.user_id
`;

/**
 * Procesa los avisos de entrega programada para la fecha local de Carolina del Norte.
 * Se ejecuta una sola vez por día mediante `runScheduledJob` (clave `delivery-reminders:<fecha>`)
 * y además deduplica por orden y fecha con la clave `recogida-aviso:<orderId>:<YYYY-MM-DD>`.
 */
export async function processDeliveryReminders(
  pool: Pool,
  wasender?: ReminderWasenderLike | null,
  options: ProcessDeliveryRemindersOptions = {},
): Promise<DeliveryReminderSummary> {
  const now = options.now instanceof Date ? options.now : new Date();
  const date = businessDate(now);
  const time = businessTime(now);
  const summary: DeliveryReminderSummary = {
    date,
    processed: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    queued: 0,
    details: [],
  };

  if (time < DELIVERY_REMINDER_START_TIME && !options.force) {
    summary.skippedReason = 'Aún no son las 8:00 a. m. en Carolina del Norte.';
    return summary;
  }

  const [rows] = await pool.query<ReminderOrderRow[]>(
    `${REMINDER_ORDER_SELECT}
     WHERE o.deleted_at IS NULL
       AND o.appointment_status = 'confirmed'
       AND o.scheduled_pickup_date = ?
       AND LOWER(TRIM(COALESCE(o.status, ''))) NOT IN
           ('cancelado', 'cancelada', 'archivado', 'archivada', 'reembolsado', 'reembolsada', 'entregado', 'entregada')
       AND (o.appointment_reminder_status IS NULL OR o.appointment_reminder_status IN ('pending', 'failed'))
     ORDER BY o.scheduled_pickup_time ASC, o.id ASC`,
    [date],
  );

  if (!rows.length) return summary;

  const wasenderClient = (options.wasender ?? wasender ?? null) as unknown as WasenderClient | null;
  const dispatchMode = options.dispatch !== false;

  for (const row of rows) {
    const orderId = Number(row.id);
    const orderCode = String(row.order_code || `ORD-${orderId}`);
    summary.processed++;

    const fail = (message: string) => {
      summary.failed++;
      summary.details.push({ orderId, orderCode, status: 'failed', message });
    };
    const skip = (message: string) => {
      summary.skipped++;
      summary.details.push({ orderId, orderCode, status: 'skipped', message });
    };

    try {
      const normalizedStatus = normalizeScheduleStatus(row.status);
      if (CLOSED_ORDER_STATUSES.has(normalizedStatus)) {
        const message = `Orden ${normalizedStatus} antes del aviso; no se envió recordatorio.`;
        await updateOrderReminderTrace(pool, orderId, 'skipped', message);
        skip(message);
        continue;
      }

      const appointmentDate = toDateText(row.appointment_date ?? row.scheduled_pickup_date) || date;
      // Nunca se envía un aviso atrasado al día siguiente.
      if (appointmentDate !== date) {
        const message = 'La cita ya no corresponde al día local actual; no se envía aviso atrasado.';
        await updateOrderReminderTrace(pool, orderId, 'skipped', message);
        skip(message);
        continue;
      }
      const appointmentTime = toTimeText(row.appointment_time ?? row.scheduled_pickup_time);
      const photoMediaUrls = buildReminderPhotoUrls(row);
      const messageText = buildReminderMessage(row, appointmentDate, appointmentTime, false, false, photoMediaUrls.length);
      const dedupeKey = reminderDedupeKey(orderId, appointmentDate);

      const resolution = await resolveRecipientsForEvent(pool, DELIVERY_REMINDER_CHANNEL);
      if (!resolution.allowed || resolution.recipients.length === 0) {
        const message = resolution.skippedReason || 'Sin destinatarios configurados para el aviso de entrega programada.';
        console.warn(`[Delivery Reminders] Orden ${orderCode} omitida: ${message}`);
        await updateOrderReminderTrace(pool, orderId, 'skipped', message);
        skip(message);
        continue;
      }

      if (!dispatchMode) {
        const [queued] = await pool.execute<ResultSetHeader>(
          `INSERT IGNORE INTO notification_outbox (payload, status, attempts, dedupe_key)
           VALUES (?, 'pending', 0, ?)`,
          [
            JSON.stringify({
              kind: 'event',
              eventKey: DELIVERY_REMINDER_CHANNEL,
              messageText,
              context: photoMediaUrls.length > 0 ? { photoMediaUrls } : {},
            }),
            dedupeKey,
          ],
        );
        if (!queued.affectedRows) {
          const message = 'El aviso de esta orden y fecha ya fue encolado o enviado.';
          await updateOrderReminderTrace(pool, orderId, 'skipped', message);
          skip(message);
          continue;
        }
        await updateOrderReminderTrace(pool, orderId, 'pending', null);
        summary.queued++;
        summary.details.push({ orderId, orderCode, status: 'pending', recipients: resolution.recipients.length, dispatched: 0 });
        continue;
      }

      if (!wasenderClient?.configured) {
        const message = 'La integración de WhatsApp no está habilitada; el aviso no se pudo enviar.';
        await updateOrderReminderTrace(pool, orderId, 'skipped', message);
        skip(message);
        continue;
      }

      // Reclamo idempotente por orden y fecha. El estado 'sending' no lo procesa el worker del outbox.
      const [inserted] = await pool.execute<ResultSetHeader>(
        `INSERT IGNORE INTO notification_outbox (payload, status, attempts, dedupe_key)
         VALUES (?, 'sending', 0, ?)`,
        [JSON.stringify({ kind: 'delivery_reminder_marker', orderId, date }), dedupeKey],
      );

      let markerId = Number(inserted.insertId);
      if (!inserted.affectedRows) {
        const [existingRows] = await pool.query<RowDataPacket[]>(
          'SELECT id, status FROM notification_outbox WHERE dedupe_key = ? LIMIT 1',
          [dedupeKey],
        );
        const existing = existingRows[0];
        if (!existing) {
          const message = 'El aviso de esta orden y fecha ya fue procesado.';
          await updateOrderReminderTrace(pool, orderId, 'skipped', message);
          skip(message);
          continue;
        }
        const existingStatus = String(existing.status || '');
        if (existingStatus !== 'sending') {
          const message = 'El aviso de esta orden y fecha ya fue procesado.';
          await updateOrderReminderTrace(pool, orderId, 'skipped', message);
          skip(message);
          continue;
        }
        // Recuperación tras un corte a mitad del despacho: se reutiliza el mismo id de evento,
        // por lo que la deduplicación por destinatario evita cualquier envío duplicado.
        markerId = Number(existing.id);
      }

      const result = await dispatchSystemNotification(
        pool,
        wasenderClient as WasenderClient,
        DELIVERY_REMINDER_CHANNEL,
        messageText,
        {
          creatorUserId: row.user_id ? Number(row.user_id) : undefined,
          outboxEventId: markerId,
          ...(photoMediaUrls.length > 0 ? { photoMediaUrls } : {}),
        },
      );

      if (!result.dispatchedCount && result.totalResolved === 0) {
        const message = result.skippedReason || 'Sin destinatarios configurados para el aviso de entrega programada.';
        await updateOutboxMarker(pool, markerId, 'skipped', message);
        await updateOrderReminderTrace(pool, orderId, 'skipped', message);
        console.warn(`[Delivery Reminders] Orden ${orderCode} omitida: ${message}`);
        skip(message);
        continue;
      }

      const failures = result.deliveryResults.filter((item) => !item.success);
      if (result.dispatchedCount > 0 && failures.length === 0) {
        await updateOutboxMarker(pool, markerId, 'sent', null);
        await updateOrderReminderTrace(pool, orderId, 'sent', null);
        summary.sent++;
        summary.details.push({
          orderId,
          orderCode,
          status: 'sent',
          recipients: result.totalResolved,
          dispatched: result.dispatchedCount,
        });
        console.log(`[Delivery Reminders] Aviso enviado order=${orderCode} destinatarios=${result.dispatchedCount}${result.photosQueued ? ` fotosEncoladas=${result.photosQueued}` : ''}`);
        continue;
      }

      const message = result.dispatchedCount > 0
        ? `Enviado a ${result.dispatchedCount} de ${result.totalResolved} destinatarios; la cola reintentará los fallidos.`
        : 'No se pudo entregar el aviso; la cola reintentará el envío.';
      await updateOutboxMarker(pool, markerId, 'failed', message);
      await updateOrderReminderTrace(pool, orderId, 'failed', message);
      fail(message);
    } catch (error) {
      const message = 'Error inesperado al procesar el aviso de entrega programada.';
      console.error(`[Delivery Reminders] Error procesando orden ${orderCode}:`, error instanceof Error ? error.message : error);
      try {
        await updateOrderReminderTrace(pool, orderId, 'failed', message);
      } catch {
        // No interrumpir el resto de avisos por un fallo de trazabilidad.
      }
      fail(message);
    }
  }

  return summary;
}

/**
 * Encola una corrección breve cuando la cita de hoy ya tenía el aviso de las 8:00 a. m.
 * enviado y se reprograma durante el mismo día local. Es best-effort: nunca lanza al llamador.
 */
export async function queueAppointmentRescheduleNotice(
  pool: Pool,
  orderId: number,
  options: RescheduleNoticeOptions = {},
): Promise<RescheduleNoticeResult> {
  try {
    const now = options.now instanceof Date ? options.now : new Date();
    const today = businessDate(now);
    const [rows] = await pool.query<ReminderOrderRow[]>(
      `${REMINDER_ORDER_SELECT} WHERE o.id = ? AND o.deleted_at IS NULL LIMIT 1`,
      [orderId],
    );
    const row = rows[0];
    if (!row) return { queued: false, reason: 'Orden no encontrada.' };

    const normalizedStatus = normalizeScheduleStatus(row.status);
    if (CLOSED_ORDER_STATUSES.has(normalizedStatus)) {
      return { queued: false, reason: 'La orden está cerrada; no se envía corrección.' };
    }

    const previousDate = options.previousDate !== undefined
      ? toDateText(options.previousDate)
      : toDateText(row.scheduled_pickup_date);
    const previousTime = options.previousTime !== undefined
      ? toTimeText(options.previousTime)
      : toTimeText(row.scheduled_pickup_time);

    const newStatus = String(row.appointment_status || '');
    const pendingConfirmation = newStatus !== 'confirmed';
    const newDate = toDateText(row.appointment_date ?? row.scheduled_pickup_date);
    const newTime = toTimeText(row.appointment_time ?? row.scheduled_pickup_time);

    // Solo se corrige si la cita anterior era de HOY; nunca se corrige una fecha pasada.
    if (previousDate && previousDate !== today) {
      return { queued: false, reason: 'El aviso anterior no correspondía a hoy; no requiere corrección.' };
    }

    if (newDate === previousDate && newTime === previousTime && !pendingConfirmation) {
      return { queued: false, reason: 'La cita no cambió; no requiere corrección.' };
    }

    // Solo se corrige si el aviso original de HOY ya se había enviado.
    let sentToday = Boolean(options.previousReminderSent);
    if (!sentToday && previousDate) {
      const [markers] = await pool.query<RowDataPacket[]>(
        "SELECT id FROM notification_outbox WHERE dedupe_key = ? AND status = 'sent' LIMIT 1",
        [reminderDedupeKey(orderId, previousDate)],
      );
      sentToday = markers.length > 0;
    }
    if (!sentToday) {
      return { queued: false, reason: 'El aviso de hoy aún no se ha enviado; se usará la cita vigente a las 8:00 a. m.' };
    }

    const dedupeKey = correctionDedupeKey(orderId, newDate, newTime);
    const messageText = buildReminderMessage(
      row,
      newDate || today,
      newTime,
      true,
      pendingConfirmation,
    );
    const [result] = await pool.execute<ResultSetHeader>(
      `INSERT IGNORE INTO notification_outbox (payload, status, attempts, dedupe_key)
       VALUES (?, 'pending', 0, ?)`,
      [
        JSON.stringify({
          kind: 'event',
          eventKey: DELIVERY_REMINDER_CHANNEL,
          messageText,
          context: { orderId, correction: true },
        }),
        dedupeKey,
      ],
    );
    if (!result.affectedRows) {
      return { queued: false, dedupeKey, reason: 'La corrección ya fue encolada.' };
    }

    await pool.execute(
      "UPDATE orders SET appointment_reminder_status='pending', appointment_reminder_last_error=NULL WHERE id=?",
      [orderId],
    ).catch(() => undefined);

    console.log(`[Delivery Reminders] Corrección encolada order=${row.order_code || orderId}`);
    return { queued: true, dedupeKey };
  } catch (error) {
    console.error('[Delivery Reminders] No se pudo encolar la corrección de cita:', error instanceof Error ? error.message : error);
    return { queued: false, reason: 'No se pudo encolar la corrección de cita.' };
  }
}

/**
 * Worker diario: cada `intervalMs` revisa la hora local de Carolina del Norte y, a partir
 * de las 08:00, ejecuta una sola vez por día el trabajo `delivery-reminders:<fecha>`
 * (con recuperación el mismo día si el servidor arrancó tarde y sin envíos al día siguiente).
 */
export function startDeliveryReminderScheduler(
  pool: Pool,
  wasender: ReminderWasenderLike | null | undefined,
  options: { intervalMs?: number; now?: () => Date } = {},
): NodeJS.Timeout {
  const intervalMs = Math.max(1000, options.intervalMs ?? 30_000);
  const nowFn = options.now ?? (() => new Date());
  let lastScheduledDate = '';

  const tick = async () => {
    try {
      const now = nowFn();
      const date = businessDate(now);
      if (businessTime(now) < DELIVERY_REMINDER_START_TIME) return;
      if (lastScheduledDate === date) return;
      await runScheduledJob(pool, `${DELIVERY_REMINDER_JOB_PREFIX}${date}`, async () => {
        console.log(`[Delivery Reminders] ⏰ Ejecutando avisos de entrega programada (${date}, 08:00 a. m. Carolina del Norte)...`);
        const summary = await processDeliveryReminders(pool, wasender, { now });
        console.log(
          `[Delivery Reminders] Resumen ${summary.date}: procesados=${summary.processed} enviados=${summary.sent} omitidos=${summary.skipped} fallidos=${summary.failed}`,
        );
      });
      lastScheduledDate = date;
    } catch (error) {
      console.error('[Delivery Reminders] Error en chequeo del aviso diario:', error);
    }
  };

  void tick();
  const timer = setInterval(() => { void tick(); }, intervalMs);
  timer.unref?.();
  return timer;
}

/** Utilidad para pruebas/UI: hora local formateada del aviso. */
export const formatReminderTime = (time?: string | null) =>
  isValidTimeText(normalizeTimeText(time)) ? formatTimeEt(time) : '';
