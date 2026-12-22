import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import type { Claims } from './auth';
import { readBody, sendJson } from './http';
import { fail } from './business';
import { statusFromDatabase } from './orders';
import { businessDate, dbDateText, dbTimeText, deliveryPromiseState, isValidDateText } from '../utils/businessCalendar';
import { ensurePromisedDelivery, loadBusinessHolidays } from './deliverySchedule';
export { ensurePromisedDelivery };

const TEAM_ROLES = ['admin', 'operator', 'marketing', 'dispatcher', 'rct'];

const phoneSuffix = (value?: string | null) => {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length > 7 ? digits.slice(-8) : digits;
};

const parseJson = (value: unknown) => {
  if (!value) return null;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
};

const loadNcHolidays = loadBusinessHolidays;

export async function ensurePromisedDeliveryForExistingOrder(
  connection: PoolConnection,
  orderId: number,
  paidAt?: Date | string | null,
) {
  try {
    return await ensurePromisedDelivery(connection, orderId, paidAt);
  } catch (error) {
    console.warn('[PromisedDelivery] No se pudo calcular la ventana prometida:', error);
    return null;
  }
}

const conversationBodySchema = z.object({
  note: z.string().trim().min(5, 'Escribe un resumen de al menos 5 caracteres.').max(3000),
  channel: z.enum(['call', 'whatsapp', 'sms', 'in_person']).default('call'),
  promisedDeliveryFrom: z.string().optional().nullable(),
  promisedDeliveryDate: z.string().optional().nullable(),
  promisedNote: z.string().trim().max(500).optional(),
}).strict();

async function canAccessOrder(claims: Claims) {
  return Boolean(claims?.role && TEAM_ROLES.includes(claims.role));
}

async function buildOrderTimeline(db: Pool | PoolConnection, orderId: number) {
  const [orderRows] = await db.query<RowDataPacket[]>(`
    SELECT o.*, c.first_name, c.last_name, c.phone AS customer_phone, u.name AS advisor_name,
      u.phone AS advisor_phone,
      (SELECT MIN(so.created_at) FROM status_orders so WHERE so.order_id=o.id AND LOWER(so.status)='entregado') AS delivery_log_at,
      (SELECT MIN(so.created_at) FROM status_orders so WHERE so.order_id=o.id AND LOWER(so.status)='pagado') AS paid_log_at,
      (SELECT name FROM users fu WHERE fu.id=(SELECT advisor_id FROM order_followup_assignments WHERE order_id=o.id)) AS followup_advisor_name
    FROM orders o
    LEFT JOIN customers c ON c.id=o.customer_id
    LEFT JOIN users u ON u.id=o.user_id
    WHERE o.id=? AND o.deleted_at IS NULL LIMIT 1
  `, [orderId]);
  const row = orderRows[0];
  if (!row) fail(404, 'Orden no encontrada');
  const customerName = row.contact_name || [row.first_name, row.last_name].filter(Boolean).join(' ') || 'Cliente sin nombre';
  const phone = row.contact_phone || row.customer_phone || '';
  const suffix = phoneSuffix(phone);
  const customerId = row.customer_id ? Number(row.customer_id) : null;
  const holidays = await loadNcHolidays(db);
  const today = businessDate(new Date());
  const promisedFrom = dbDateText(row.promised_delivery_from);
  const promisedDate = dbDateText(row.promised_delivery_date);
  const appointmentDate = dbDateText(row.scheduled_pickup_date);
  const appointmentTime = dbTimeText(row.scheduled_pickup_time);
  const promise = promisedFrom && promisedDate
    ? deliveryPromiseState(promisedFrom, promisedDate, today, holidays)
    : null;

  const events: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const pushEvent = (event: Record<string, unknown>) => {
    const key = `${event.type}:${event.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    events.push(event);
  };

  // Notas de conversación del cliente (con foco en esta orden)
  try {
    const noteParams: unknown[] = [orderId];
    let noteWhere = 'n.order_id=?';
    if (customerId) { noteWhere += ' OR n.customer_id=?'; noteParams.push(customerId); }
    const [notes] = await db.query<RowDataPacket[]>(`
      SELECT n.id, n.order_id, n.author_name, n.note_type, n.content, n.created_at, n.customer_id,
        o.order_code AS linked_order_code, o.order_code AS context_order_code
      FROM customer_conversation_notes n
      LEFT JOIN orders o ON o.id=n.order_id
      WHERE ${noteWhere}
      ORDER BY n.created_at DESC LIMIT 100
    `, noteParams);
    for (const note of notes) {
      pushEvent({
        id: `note-${note.id}`, type: 'conversation_note',
        timestamp: new Date(note.created_at).toISOString(),
        author: note.author_name || 'Asesor',
        title: note.note_type === 'call_summary' ? 'Conversación registrada' : note.note_type === 'acuerdo' ? 'Acuerdo con el cliente' : 'Nota de conversación',
        summary: String(note.content || ''),
        orderId: note.order_id ? String(note.order_id) : null,
        orderCode: note.linked_order_code || null,
        isCurrentOrder: Number(note.order_id) === orderId || !note.order_id,
        channel: note.note_type || 'nota',
      });
    }
  } catch {
    // La tabla de notas es opcional en instalaciones legacy
  }

  // Llamadas PBX: solo metadatos, nunca audio ni transcripción cruda
  try {
    const params: unknown[] = [String(orderId), row.order_code || ''];
    let where = '(pbx.order_id=? OR pbx.order_code=?)';
    if (customerId) { where += ' OR pbx.client_id=?'; params.push(customerId); }
    if (suffix.length >= 5) { where += ' OR pbx.caller_number LIKE ?'; params.push(`%${suffix}`); }
    const [calls] = await db.query<RowDataPacket[]>(`
      SELECT pbx.id, pbx.direction, pbx.status, pbx.caller_number, pbx.caller_name, pbx.answered_by_ext,
        pbx.duration_seconds, pbx.started_at, pbx.order_code, pbx.order_id
      FROM pbx_call_logs pbx
      WHERE ${where}
      ORDER BY pbx.started_at DESC LIMIT 50
    `, params);
    for (const call of calls) {
      const answered = call.status === 'answered' || Number(call.duration_seconds || 0) > 0;
      const directionLabel = call.direction === 'outbound' ? 'Llamada saliente' : 'Llamada entrante';
      pushEvent({
        id: `pbx-${call.id}`, type: 'pbx_call',
        timestamp: new Date(call.started_at).toISOString(),
        author: call.answered_by_ext ? `Ext. ${call.answered_by_ext}` : 'PBX',
        title: `${directionLabel} · ${Number(call.duration_seconds || 0)}s`,
        summary: answered
          ? `Llamada contestada${call.answered_by_ext ? ` por extensión ${call.answered_by_ext}` : ''}.`
          : 'Llamada no contestada.',
        status: call.status, durationSeconds: Number(call.duration_seconds || 0),
        direction: call.direction, answered,
      });
    }
  } catch {
    // PBX opcional
  }

  // Registros manuales espejo de llamadas
  try {
    const params: unknown[] = [orderId];
    let where = 'r.order_id=?';
    if (suffix.length >= 5) { where += ' OR r.phone LIKE ?'; params.push(`%${suffix}`); }
    const [logs] = await db.query<RowDataPacket[]>(`
      SELECT r.id, r.order_id, COALESCE(r.description, 'Sin descripción') AS description, r.created_at,
        COALESCE(r.contact_name, r.attended_by, 'Asesor') AS author
      FROM call_register r
      WHERE ${where} AND r.deleted_at IS NULL
      ORDER BY r.created_at DESC LIMIT 50
    `, params);
    for (const log of logs) {
      pushEvent({
        id: `callreg-${log.id}`, type: 'call_note',
        timestamp: new Date(log.created_at).toISOString(),
        author: log.author || 'Asesor',
        title: 'Registro de llamada',
        summary: String(log.description || ''),
      });
    }
  } catch {
    // Tabla legacy opcional
  }

  // Seguimiento post-entrega y flujo
  try {
    const [workflowEvents] = await db.query<RowDataPacket[]>(`
      SELECT id, task, outcome, actor_name, notes, contact_result, part_status, created_at, evidence
      FROM order_workflow_events WHERE order_id=? ORDER BY created_at DESC, id DESC LIMIT 100
    `, [orderId]);
    for (const event of workflowEvents) {
      const taskLabel = event.task === 'post_3' ? 'Seguimiento día 3' : event.task === 'post_7' ? 'Seguimiento día 7'
        : event.task === 'post_14' ? 'Seguimiento día 14' : `Flujo · ${event.task}`;
      pushEvent({
        id: `wf-${event.id}`, type: event.task.startsWith('post_') ? 'followup' : 'workflow',
        timestamp: new Date(event.created_at).toISOString(),
        author: event.actor_name || 'Asesor',
        title: `${taskLabel} · ${event.outcome}`,
        summary: String(event.notes || ''),
        contactResult: event.contact_result || null,
        partStatus: event.part_status || null,
        evidenceFormat: (() => {
          const parsed = parseJson(event.evidence);
          return parsed && typeof parsed === 'object' && 'format' in parsed ? String((parsed as any).format) : null;
        })(),
      });
    }
  } catch {
    // Flujo opcional
  }

  // Historial de posventa (reclamos, reembolsos, notas de contacto)
  try {
    const [after] = await db.query<RowDataPacket[]>(`
      SELECT id, action, notes, actor_name, created_at FROM order_aftersales_history
      WHERE order_id=? ORDER BY id DESC LIMIT 100
    `, [orderId]);
    for (const item of after) {
      if (item.action === 'contact_note') continue;
      const labels: Record<string, string> = {
        invoice: 'Invoice adjunto', warranty_correct: 'Garantía corregida', claim_create: 'Reclamo registrado',
        claim_update: 'Reclamo actualizado', refund_create: 'Solicitud de reembolso', refund_update: 'Reembolso actualizado',
        core_receive: 'Core recibido', core_refund: 'Depósito de core devuelto',
      };
      pushEvent({
        id: `after-${item.id}`, type: 'aftersales',
        timestamp: new Date(item.created_at).toISOString(),
        author: item.actor_name || 'Asesor',
        title: labels[item.action] || item.action,
        summary: String(item.notes || ''),
        action: item.action,
      });
    }
  } catch {
    // Posventa opcional
  }

  // Cambios de estatus
  try {
    const [statuses] = await db.query<RowDataPacket[]>(`
      SELECT so.id, so.status, so.description, so.created_at, u.name AS author
      FROM status_orders so LEFT JOIN users u ON u.id=so.user_id
      WHERE so.order_id=? ORDER BY so.id DESC LIMIT 60
    `, [orderId]);
    for (const status of statuses) {
      pushEvent({
        id: `status-${status.id}`, type: 'status_change',
        timestamp: new Date(status.created_at).toISOString(),
        author: status.author || 'Sistema',
        title: `Estado: ${status.status}`,
        summary: String(status.description || ''),
      });
    }
  } catch {
    // Historial de estatus opcional
  }

  // Cambios de cita / fecha prometida
  try {
    const [schedule] = await db.query<RowDataPacket[]>(`
      SELECT id, kind, previous_from, new_from, previous_date, new_date, previous_time, new_time,
        modality, reason, source, actor_name, created_at
      FROM order_schedule_history WHERE order_id=? ORDER BY id DESC LIMIT 50
    `, [orderId]);
    for (const item of schedule) {
      const label = item.kind === 'promised_delivery' ? 'Fecha prometida actualizada'
        : item.kind === 'rescheduled' ? 'Cita reprogramada' : item.kind === 'pending_confirmation' ? 'Cita pendiente de confirmar' : 'Cita confirmada';
      const parts: string[] = [];
      const newFrom = dbDateText(item.new_from);
      const newDate = dbDateText(item.new_date);
      const previousDate = dbDateText(item.previous_date);
      const newTime = dbTimeText(item.new_time);
      const previousTime = dbTimeText(item.previous_time);
      if (item.kind === 'promised_delivery') {
        if (newFrom || newDate) parts.push(`Nueva ventana: ${newFrom || '—'} a ${newDate || '—'}`);
      } else {
        if (newDate) parts.push(`Fecha: ${newDate}${newTime ? ` ${newTime}` : ''}`);
        if (previousDate) parts.push(`Antes: ${previousDate}${previousTime ? ` ${previousTime}` : ''}`);
      }
      if (item.reason) parts.push(`Motivo: ${item.reason}`);
      pushEvent({
        id: `schedule-${item.id}`, type: 'schedule_change',
        timestamp: new Date(item.created_at).toISOString(),
        author: item.actor_name || 'Asesor',
        title: label, summary: parts.join(' · ') || 'Actualización de programación', kind: item.kind,
      });
    }
  } catch {
    // Historial de agenda opcional
  }

  events.sort((a, b) => new Date(String(b.timestamp)).getTime() - new Date(String(a.timestamp)).getTime());
  const conversationEvents = events.filter(event => ['conversation_note', 'pbx_call', 'call_note', 'followup'].includes(String(event.type)));
  const lastConversation = conversationEvents[0] || null;

  return {
    order: {
      id: String(row.id), code: row.order_code, status: statusFromDatabase(row.status),
      createdAtIso: row.created_at ? new Date(row.created_at).toISOString() : null,
      paidAtIso: row.paid_log_at ? new Date(row.paid_log_at).toISOString() : undefined,
      customerId,
      customerName, customerPhone: phone,
      customerLanguage: row.customer_language || 'es',
      advisorName: row.advisor_name || 'Sin asignar',
      followupAdvisorName: row.followup_advisor_name || null,
      vehicle: { year: row.year, make: row.brand, model: row.model, trim: row.sub_model || '', vin: row.vin_nr || '' },
      mainPart: row.product_type || 'Refacción',
      promisedDeliveryFrom: promisedFrom,
      promisedDeliveryDate: promisedDate,
      promisedDeliverySource: row.promised_delivery_source || null,
      promisedDeliveryNote: row.promised_delivery_note || null,
      deliveryPromise: promise ? { state: promise.state, label: promise.label, days: promise.days, from: promisedFrom, date: promisedDate } : null,
      appointmentStatus: row.appointment_status || 'unscheduled',
      appointmentDate,
      appointmentTime,
      appointmentChangeReason: row.appointment_change_reason || null,
      appointmentConfirmedAt: row.appointment_confirmed_at ? new Date(row.appointment_confirmed_at).toISOString() : null,
      appointmentReminderStatus: row.appointment_reminder_status || null,
      appointmentReminderSentAt: row.appointment_reminder_sent_at ? new Date(row.appointment_reminder_sent_at).toISOString() : null,
      appointmentReminderLastError: row.appointment_reminder_last_error || null,
      modality: row.shipping_toggle ? 'envio_domicilio' : 'retiro_tienda',
      notes: row.description || '',
    },
    events,
    lastConversation,
    today,
    canEditPromise: true,
  };
}

const ALLOWED_ROLES = new Set(TEAM_ROLES);

export async function handleOrderTimelineRequest(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  claims: Claims,
  database: Pool,
  broadcast?: (type: string, payload: Record<string, unknown>) => void,
) {
  const timelineMatch = pathname.match(/^\/api\/orders\/(\d+)\/timeline$/);
  const conversationMatch = pathname.match(/^\/api\/orders\/(\d+)\/conversations$/);
  if (!timelineMatch && !conversationMatch) return false;
  if (!ALLOWED_ROLES.has(String(claims.role || ''))) {
    sendJson(response, 403, { message: 'No tienes permiso para consultar las conversaciones de esta orden.' });
    return true;
  }

  if (timelineMatch && request.method === 'GET') {
    const orderId = Number(timelineMatch[1]);
    const timeline = await buildOrderTimeline(database, orderId);
    const canEditPromise = claims.role === 'admin' || await (async () => {
      const [rows] = await database.query<RowDataPacket[]>('SELECT user_id FROM orders WHERE id=?', [orderId]);
      return rows[0]?.user_id != null && Number(rows[0].user_id) === Number(claims.sub);
    })();
    sendJson(response, 200, { ...timeline, canEditPromise, canRegisterConversation: true });
    return true;
  }

  if (conversationMatch && request.method === 'POST') {
    const orderId = Number(conversationMatch[1]);
    const body = conversationBodySchema.parse(await readBody(request));
    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(`
        SELECT o.id, o.order_code, o.status, o.customer_id, o.user_id, o.created_at,
          o.promised_delivery_from, o.promised_delivery_date, o.promised_delivery_source,
          o.scheduled_pickup_date, o.scheduled_pickup_time, c.phone AS customer_phone, c.whatsapp AS customer_whatsapp
        FROM orders o LEFT JOIN customers c ON c.id=o.customer_id
        WHERE o.id=? AND o.deleted_at IS NULL FOR UPDATE
      `, [orderId]);
      const row = rows[0];
      if (!row) fail(404, 'Orden no encontrada');
      if (!row.customer_id) fail(409, 'La orden no tiene un cliente vinculado para registrar la conversación.');
      const [actorRows] = await connection.query<RowDataPacket[]>('SELECT name FROM users WHERE id=?', [Number(claims.sub)]);
      const actorName = actorRows[0]?.name || 'Asesor';

      const promisesGiven = Boolean(body.promisedDeliveryFrom || body.promisedDeliveryDate);
      if (promisesGiven) {
        if (claims.role !== 'admin' && Number(row.user_id) !== Number(claims.sub)) {
          fail(403, 'Solo el asesor asignado o administración puede cambiar la fecha prometida.');
        }
        if (!body.promisedDeliveryFrom || !body.promisedDeliveryDate) {
          fail(400, 'Indica desde y hasta de la nueva ventana prometida.');
        }
        if (!isValidDateText(body.promisedDeliveryFrom) || !isValidDateText(body.promisedDeliveryDate)) {
          fail(400, 'Indica fechas válidas para la ventana prometida.');
        }
        if (body.promisedDeliveryDate < body.promisedDeliveryFrom) {
          fail(400, 'La fecha final prometida no puede ser anterior a la fecha inicial.');
        }
        if (body.promisedDeliveryDate < businessDate(new Date())) {
          fail(400, 'La fecha prometida no puede estar en el pasado.');
        }
        if (!body.promisedNote || body.promisedNote.trim().length < 5) {
          fail(400, 'Documenta el motivo del ajuste de la fecha prometida (mínimo 5 caracteres).');
        }
        await connection.execute(
          `UPDATE orders SET promised_delivery_from=?, promised_delivery_date=?, promised_delivery_source='manual',
             promised_delivery_updated_at=CURRENT_TIMESTAMP, promised_delivery_updated_by=?, promised_delivery_note=?
           WHERE id=?`,
          [body.promisedDeliveryFrom, body.promisedDeliveryDate, Number(claims.sub), body.promisedNote.trim(), orderId],
        );
        await connection.execute(
          `INSERT INTO order_schedule_history
            (order_id,kind,previous_from,new_from,previous_date,new_date,modality,reason,source,actor_id,actor_name)
           VALUES (?,'promised_delivery',?,?,?,?,?,?, 'conversation',?,?)`,
          [
            orderId,
            dbDateText(row.promised_delivery_from),
            body.promisedDeliveryFrom,
            dbDateText(row.promised_delivery_date),
            body.promisedDeliveryDate,
            row.scheduled_pickup_date ? 'cita' : null,
            body.promisedNote.trim(), Number(claims.sub), actorName,
          ],
        );
        await connection.execute('UPDATE orders SET version=version+1 WHERE id=?', [orderId]);
      }

      const channelLabel = body.channel === 'whatsapp' ? 'WHATSAPP' : body.channel === 'sms' ? 'SMS'
        : body.channel === 'in_person' ? 'PRESENCIAL' : 'LLAMADA';
      const content = `[${channelLabel}] ${body.note}`;
      const [insert] = await connection.execute<ResultSetHeader>(
        `INSERT INTO customer_conversation_notes (customer_id,order_id,user_id,author_name,note_type,content)
         VALUES (?,?,?,?,?,?)`,
        [Number(row.customer_id), orderId, Number(claims.sub), actorName,
          body.channel === 'call' ? 'call_summary' : 'nota', content],
      );
      await connection.execute(
        `INSERT INTO order_aftersales_history (order_id,action,notes,details,actor_id,actor_name)
         VALUES (?,'contact_note',?,?,?,?)`,
        [orderId, content, JSON.stringify({ channel: body.channel, note: body.note, source: 'order_timeline' }), Number(claims.sub), actorName],
      );
      await connection.execute(
        "INSERT INTO audit_logs (user_id,action,resource_type,resource_id,details) VALUES (?,'ORDER_CONVERSATION_LOGGED','order',?,?)",
        [Number(claims.sub), String(orderId), JSON.stringify({ channel: body.channel, promisedChanged: promisesGiven })],
      );
      await connection.commit();
      broadcast?.('order:updated', { orderId, action: 'CONVERSATION_LOGGED', timestamp: Date.now() });
      sendJson(response, 201, { ok: true, noteId: String(insert.insertId), createdAt: new Date().toISOString(), orderId });
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    return true;
  }

  sendJson(response, 405, { message: 'Método no permitido' });
  return true;
}

export async function getOrderTimeline(db: Pool | PoolConnection, orderId: number) {
  return buildOrderTimeline(db, orderId);
}
