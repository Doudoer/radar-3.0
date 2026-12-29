import type { IncomingMessage, ServerResponse } from 'node:http';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import type { Claims } from './auth';
import type { OrderStatus } from '../types';
import { ORDER_STATUS_LABELS } from '../utils/orderStatusRules';
import { requireRole, roleIs } from './auth';
import { resolveClaimActorId, resolveClaimActorName, resolveClaimStorageUserId, resolveYardOperatorName } from './actor';
import { readBody, sendJson } from './http';
import { fail, beginIdempotentRequest, finishIdempotentRequest } from './business';
import { statusFromDatabase, statusToDatabase, toMysqlDateTime, warrantyFromRow } from './orders';
import { isBalancePaymentMethod, settlementSchema } from '../utils/orderPayments';
import { applyOrderSettlement, completeOrderDelivery } from './orderPayments';
import { queueYardPatioDispatch, resolvePublicBaseUrl, type PatioCompatibilityPayload, type PatioDispatchResult } from './yardPatioDispatch';
import { downpaymentSchema } from '../utils/downpaymentConfirmation';
import { preparationSchema } from '../utils/orderPreparation';
import { deliveryPhotosSchema } from '../utils/orderDelivery';
import { assertPaymentImages, assertUploadedOrderAudio, assertYardReadyPhotosUploaded } from './paymentEvidence';
import { ensurePromisedDeliveryForExistingOrder } from './orderTimeline';
import { claimReadyPhotosSchema, parseYardReadyPhotoList, yardReadyOwnerOverridePhotosSchema, yardReadyPhotosSchema } from '../utils/yardReadyPhotos';
import { queueYardReadyDispatch } from './yardReadyDispatch';
import { formatYardUnavailableMessage, queueYardUnavailableAdminDispatch } from './yardUnavailableDispatch';
import { financeVaultExpiry } from './financeVault';
import { recordDownpaymentCommission } from './commissions';
import { communicationSchema, encodeCommunicationEvidence, hasContactResponse } from '../utils/followupCommunication';
import { dbDateText, normalizeTimeText } from '../utils/businessCalendar';
import { wasender } from '../integrations/wasender/client';
import { YARD_ACTION_STATUSES, YARD_REVERT_STATUSES } from '../utils/yardStatuses';
import {
  ackNotificationRequired, addWorkingDays, completedWorkflowStages, decodeAckNotificationEvidence, validateWorkflowAction, workflowDate, workflowRequired, workflowTasks, workflowTaskAssignee,
  type WorkflowAction, type WorkflowEvent, type WorkflowLastRecord, type WorkflowOrder, type WorkflowPbxContext, type WorkflowTask, type WorkflowTaskKey,
} from '../utils/orderWorkflow';

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, 'Fecha inválida');

const YARD_REASON_MAX_LENGTH = 500;
export const workflowActionSchema = z.object({
  version: z.number().int().positive(),
  task: z.enum(['quote', 'ack', 'prepare', 'delivery', 'post_3', 'post_7', 'post_14', 'incident']),
  outcome: z.enum(['completed', 'no_response', 'blocked', 'incident']),
  notes: z.string().trim().max(5000).default(''),
  evidence: z.string().trim().max(5000).optional(),
  deliveryPhotos: deliveryPhotosSchema.optional(),
  notificationScreenshots: deliveryPhotosSchema.optional(),
  confirmed: z.boolean().optional(),
  nextDueDate: dateSchema.optional().nullable(),
  nextAction: z.string().trim().max(1000).optional().nullable(),
  blockedBy: z.string().trim().max(200).optional().nullable(),
  scheduledAt: z.string().datetime({ offset: true }).optional().nullable(),
  contactResult: z.enum(['answered', 'no_answer', 'busy', 'wrong_number', 'sms_sent', 'sms_replied', 'sms_no_reply']).optional().nullable(),
  communication: communicationSchema.optional(),
  partStatus: z.enum(['not_installed', 'in_process', 'installed_ok', 'has_issues', 'defect_claim']).optional().nullable(),
  settlement: settlementSchema.optional(),
  downpayment: downpaymentSchema.optional(),
  preparation: preparationSchema.optional(),
  completion: z.object({ downpayment: downpaymentSchema.optional(), preparation: preparationSchema.optional() }).strict().optional(),
  exemptDownpayment: z.boolean().optional(),
}).strict().refine(value => value.communication === undefined || value.task.startsWith('post_'),
  'La comunicación post-entrega solo corresponde a sus hitos.')
  .refine(value => value.deliveryPhotos === undefined || value.task === 'delivery' && value.outcome === 'completed',
  'Las imágenes de entrega solo corresponden a una entrega completada.')
  .refine(value => !value.settlement || value.task === 'delivery' && value.outcome === 'completed',
  'Los cobros solo se adjuntan a una entrega confirmada.')
  .refine(value => !value.downpayment || value.task === 'ack' && value.outcome === 'completed',
    'Los datos del downpayment solo corresponden a Confirmación.')
  .refine(value => !value.exemptDownpayment || value.task === 'ack' && value.outcome === 'completed',
    'La exoneración del downpayment solo corresponde a Confirmación.')
  .refine(value => value.notificationScreenshots === undefined || (value.task === 'ack' && value.outcome === 'completed'),
    'Las capturas de notificación al cliente solo corresponden a Confirmación.')
  .refine(value => !value.preparation || value.task === 'prepare' && value.outcome === 'completed',
    'Los datos de preparación solo corresponden a Preparación y cita completada.')
  .refine(value => !value.completion || value.task === 'delivery' && value.outcome === 'completed' && Boolean(value.settlement) && !value.downpayment && !value.preparation,
    'Completar el flujo desde cobros requiere una entrega física con liquidación verificada.');

const isOrderStatus = (value: string): value is OrderStatus => Object.hasOwn(ORDER_STATUS_LABELS, value);
const incidentDateSql = `CASE WHEN o.status IN ('Reclamo','reclamo') THEN
  (SELECT MAX(c.created_at) FROM claims c WHERE c.order_id=o.id AND c.deleted_at IS NULL)
  WHEN o.status IN ('Solicitud Reembolso','Solicitud de Reembolso','solicitud_reembolso') THEN
  (SELECT MAX(r.created_at) FROM refund_requests r WHERE r.order_id=o.id AND r.status='pending') END AS incident_created_at,
  (SELECT MIN(c.next_review_date) FROM claims c WHERE c.order_id=o.id AND c.deleted_at IS NULL
    AND c.status IN ('Pending','In Process')) AS incident_next_due_date,
  (SELECT c.assigned_user_id FROM claims c WHERE c.order_id=o.id AND c.deleted_at IS NULL
    AND c.status IN ('Pending','In Process') ORDER BY c.id DESC LIMIT 1) AS incident_assigned_user_id,
  (SELECT cu.name FROM claims c LEFT JOIN users cu ON cu.id=c.assigned_user_id WHERE c.order_id=o.id AND c.deleted_at IS NULL
    AND c.status IN ('Pending','In Process') ORDER BY c.id DESC LIMIT 1) AS incident_assigned_advisor`;
const quoteCreatorSql = `(SELECT COALESCE(a.username, creator.name) FROM audit_logs a
  LEFT JOIN users creator ON creator.id=a.user_id
  WHERE a.resource_type='order' AND a.resource_id=CAST(o.id AS CHAR) AND a.action='ORDER_CREATED'
  ORDER BY a.id LIMIT 1) AS quote_created_by`;
const confirmationPolicySql = `(SELECT r.confirmation_policy FROM order_confirmation_rollout r WHERE r.order_id=o.id) AS confirmation_policy,
  (SELECT r.confirmation_policy_at FROM order_confirmation_rollout r WHERE r.order_id=o.id) AS confirmation_policy_at`;
const POST_DELIVERY_FOLLOWUP_CUTOFF_SQL = '2026-11-07 20:05:52';
const deliveredHistoryDateSql = `(SELECT MIN(s.created_at) FROM status_orders s WHERE s.order_id=o.id AND LOWER(TRIM(s.status))='entregado')`;
const deliveryHistorySql = `${deliveredHistoryDateSql} AS delivery_log_at,
  CASE WHEN LOWER(TRIM(o.status))='entregado' AND COALESCE(o.delivered_at,${deliveredHistoryDateSql},o.created_at)<='${POST_DELIVERY_FOLLOWUP_CUTOFF_SQL}' THEN 1 ELSE 0 END AS post_delivery_finalized,
  (SELECT MIN(s.created_at) FROM status_orders s WHERE s.order_id=o.id AND LOWER(TRIM(s.status))='pagado'
    AND s.created_at<=COALESCE(o.delivered_at,${deliveredHistoryDateSql},'9999-12-31')) AS historical_paid_at,
  (SELECT MIN(s.created_at) FROM status_orders s WHERE s.order_id=o.id
    AND LOWER(TRIM(s.status)) IN ('listo para retiro','listo para despacho','listo para entrega')
    AND s.created_at<=COALESCE(o.delivered_at,${deliveredHistoryDateSql},'9999-12-31')) AS historical_ready_at`;
export const workflowOrderFromRow = (row: RowDataPacket): WorkflowOrder => {
  const status = statusFromDatabase(row.status);
  const deliveredAt = row.delivered_at || row.delivery_log_at;
  const timestamp = (value: string | Date | null | undefined) => value ? new Date(value).toISOString() : null;
  const confirmationPolicy = row.confirmation_policy ?? 'documented';
  if (!['documented', 'legacy', 'preapproved'].includes(confirmationPolicy)) return fail(409, 'Política de confirmación desconocida.');
  if (isOrderStatus(status)) return {
  id: String(row.id), code: row.order_code, userId: row.user_id ? Number(row.user_id) : null,
  isYardSale: Boolean(row.is_yard_sale || row.advisor_role === 'vendedor_yarda'),
  followupUserId: row.followup_user_id ? Number(row.followup_user_id) : null,
  followupAdvisor: row.followup_advisor || null,
  customerName: [row.first_name, row.last_name].filter(Boolean).join(' ').trim(),
  customerLanguage: (row.customer_language || row.customer_crm_language) === 'en' ? 'en' : 'es',
  vehicleYear: row.year ? Number(row.year) : null,
  vehicleMake: row.brand || null,
  vehicleModel: row.model || null,
  partType: row.product_type || null,
  warrantyTerms: warrantyFromRow(row),
  advisor: row.advisor || 'Sin asignar', version: Number(row.version),
  createdAt: new Date(row.created_at).toISOString(), status,
  deliveredAt: timestamp(deliveredAt),
  followupClosedAt: timestamp(row.followup_closed_at),
  postDeliveryFinalized: status === 'entregado' && Boolean(row.post_delivery_finalized),
  historicalDelivery: status === 'entregado' ? {
    paidAt: timestamp(row.historical_paid_at), readyAt: timestamp(row.historical_ready_at), deliveredAt: timestamp(deliveredAt),
  } : null,
  scheduledPickupAt: row.scheduled_pickup_at ? new Date(row.scheduled_pickup_at).toISOString() : null,
  total: Number(row.price || 0) + Number(row.core_fee || 0) + Number(row.shipping_cost || 0),
  paid: Number(row.down_payment || 0),
  core: Number(row.core_fee || 0),
  quoteCreatedBy: row.quote_created_by || null,
  confirmationPolicy,
  confirmationPolicyAt: row.confirmation_policy_at ? new Date(row.confirmation_policy_at).toISOString() : null,
  preparation: row.preparation_details ? preparationSchema.parse(typeof row.preparation_details === 'string' ? JSON.parse(row.preparation_details) : row.preparation_details) : null,
  yardPieceReady: Boolean(row.yard_piece_ready),
  yardPieceReadyAt: timestamp(row.yard_piece_ready_at),
  downpaymentVerified: Boolean(row.downpayment_verified),
  downpaymentVerifiedAt: timestamp(row.downpayment_verified_at),
  incidentCreatedAt: row.incident_created_at ? new Date(row.incident_created_at).toISOString() : null,
  incidentNextDueDate: row.incident_next_due_date ? new Date(row.incident_next_due_date).toISOString().slice(0, 10) : null,
  incidentAssignedUserId: row.incident_assigned_user_id ? Number(row.incident_assigned_user_id) : null,
  incidentAssignedAdvisor: row.incident_assigned_advisor || null,
  };
  return fail(409, 'La orden contiene un estado desconocido; corrígelo antes de gestionar el flujo.');
};
export const workflowEventFromRow = (row: RowDataPacket): WorkflowEvent => ({
  id: String(row.id), task: row.task, outcome: row.outcome, notes: row.notes, evidence: row.evidence,
  actorId: Number(row.actor_id), actorName: row.actor_name, createdAt: new Date(row.created_at).toISOString(),
  nextDueDate: row.next_due_date ? new Date(row.next_due_date).toISOString().slice(0, 10) : null,
  nextAction: row.next_action, blockedBy: row.blocked_by,
  scheduledAt: row.scheduled_at ? new Date(row.scheduled_at).toISOString() : null,
  contactResult: row.contact_result, partStatus: row.part_status,
  taskDueDate: row.task_due_date ? new Date(row.task_due_date).toISOString().slice(0, 10) : null,
  downpayment: (() => {
    if (!row.downpayment_details) return null;
    try {
      const parsed = downpaymentSchema.safeParse(typeof row.downpayment_details === 'string' ? JSON.parse(row.downpayment_details) : row.downpayment_details);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  })(),
  preparation: row.preparation_details ? preparationSchema.parse(typeof row.preparation_details === 'string' ? JSON.parse(row.preparation_details) : row.preparation_details) : null,
  notificationScreenshots: (() => {
    const list = decodeAckNotificationEvidence(row.evidence);
    return list.length ? list : null;
  })(),
});
export async function loadWorkflowEvents(connection: Pool | PoolConnection, orderId: string | number) {
  const [rows] = await connection.query<RowDataPacket[]>('SELECT * FROM order_workflow_events WHERE order_id=? ORDER BY id', [orderId]);
  return rows.map(workflowEventFromRow);
}
export function assertWorkflowAssignee(order: WorkflowOrder, claims: Claims, task?: WorkflowTaskKey) {
  const userId = task ? workflowTaskAssignee(order, task).userId : order.userId;
  if (claims.role !== 'admin' && userId !== Number(claims.sub)) fail(403, 'Solo el operador asignado o administración puede gestionar el flujo.');
}
export async function recordWorkflowReopening(connection: PoolConnection, previous: RowDataPacket, nextStatus: string, claims: Claims) {
  if (!workflowRequired(new Date(previous.created_at).toISOString())) return;
  const oldStatus = statusFromDatabase(previous.status);
  const closed = ['cancelado', 'archivado', 'reembolsado'].includes(oldStatus);
  const stages = { cotizacion: 0, espera_confirmacion: 0, pagado: 1, en_preparacion: 2, listo_despacho: 3, listo_retiro: 3, en_camino: 3, entregado: 4,
    en_diagnostico: 0, pendiente_aprobacion: 0, listo_pago: 1, facturado: 1, en_reparacion: 2, detenido_pieza: 2, en_proceso: 2 };
  const oldIndex = stages[oldStatus as keyof typeof stages];
  const nextIndex = stages[nextStatus as keyof typeof stages];
  const resolvedIntoPreparation = ['reclamo', 'solicitud_reembolso'].includes(oldStatus) && nextIndex !== undefined && nextIndex < 4;
  if (!(closed && nextIndex !== undefined || resolvedIntoPreparation || nextIndex !== undefined && oldIndex !== undefined && nextIndex < oldIndex)) return;
  const stage = closed || nextIndex <= 1 ? 'ack' : 'prepare';
  const [actors] = await connection.query<RowDataPacket[]>('SELECT name FROM users WHERE id=?', [Number(claims.sub)]);
  if (!actors[0]) fail(403, 'Operador autenticado no encontrado');
  const nextDueDate = addWorkingDays(workflowDate(new Date()), 1);
  await connection.execute(
    `INSERT INTO order_workflow_events (order_id,task,outcome,actor_id,actor_name,notes,evidence,next_due_date,next_action)
     VALUES (?,?,'reopened',?,?,?,'',?,?)`,
    [previous.id, stage, Number(claims.sub), actors[0].name, `Flujo reabierto por cambio de estado: ${oldStatus} → ${nextStatus}`, nextDueDate, 'Verificar nuevamente la etapa reabierta. Se conserva la entrega y garantía originales.'],
  );
}
export async function enforceWorkflowUpdate(connection: PoolConnection, previous: RowDataPacket, next: {
  status?: string; workflowStep?: number; deliveryType?: string; customer?: { shippingAddress?: string | null }; scheduledPickupAt?: string | null;
}, _claims?: Claims) {
  if (next.status && next.status !== statusFromDatabase(previous.status)) fail(409, 'El estado solo cambia desde el flujo verificable o las vistas propias de incidencias; no se permiten cambios manuales.');
  if (previous.preparation_details && (
    next.deliveryType !== undefined && next.deliveryType !== (previous.shipping_toggle ? 'envio_domicilio' : 'retiro_tienda') ||
    next.customer?.shippingAddress !== undefined && (next.customer.shippingAddress || '') !== (previous.shipping_address || '') ||
    next.scheduledPickupAt !== undefined && toMysqlDateTime(next.scheduledPickupAt) !== toMysqlDateTime(previous.scheduled_pickup_at)
  )) fail(409, 'La modalidad, dirección y cita verificadas solo se cambian al reabrir Preparación y cita desde el flujo.');
  if (!workflowRequired(new Date(previous.created_at).toISOString())) return;
  if (next.workflowStep !== undefined && next.workflowStep !== Number(previous.workflow_step || 1)) {
    fail(409, 'Completa las etapas desde el flujo verificable; no se puede editar su número.');
  }
}

export async function performYardImagesCleanup(
  _connection: PoolConnection,
  _orderId: number,
  _yardCompatibilityRaw: unknown,
  _orderCode: string,
  _claims: Claims
): Promise<number> {
  // Fotos de referencia de motores/transmisiones subidas desde Yard se conservan
  // permanentemente (almacenadas en Cloudflare R2 bajo <ORD-XXXX>/yard/) como
  // respaldo histórico de compatibilidad y garantías.
  return 0;
}

export async function queueOrderSaleNotification(
  connection: PoolConnection,
  orderId: number | string,
  targetUserId?: number | null
): Promise<void> {
  try {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT o.*, c.first_name, c.last_name, c.company, c.type, c.phone AS customer_phone, 
              c.address_shipping, c.zip_code, u.name AS advisor_name, u.phone AS advisor_phone 
       FROM orders o 
       LEFT JOIN customers c ON c.id = o.customer_id 
       LEFT JOIN users u ON u.id = o.user_id 
       WHERE o.id = ? LIMIT 1`,
      [orderId]
    );
    const row = rows[0];
    if (!row) return;

    await ensurePromisedDeliveryForExistingOrder(connection, Number(orderId));

    const customerName = row.type === 'company' && row.company
      ? row.company
      : [row.first_name, row.last_name].filter(Boolean).join(' ') || row.client_name || 'Cliente';

    const { formatNuevaVentaMessage } = await import('../integrations/wasender/notificationTemplates');
    const { queueSystemNotification } = await import('../integrations/wasender/notificationService');

    const msg = formatNuevaVentaMessage({
      orderCode: row.order_code,
      customerName,
      customerPhone: row.customer_phone,
      vehicleYear: row.year,
      vehicleMake: row.brand,
      vehicleModel: row.model,
      vin: row.vin_nr,
      mainPart: row.product_type,
      productSpecs: row.product_specs,
      notes: row.description,
      totalPrice: Number(row.price || 0),
      downPayment: Number(row.down_payment || 0),
      deliveryType: row.shipping_toggle ? 'envio_domicilio' : 'retiro_tienda',
      shippingAddress: row.shipping_address,
    });

    await queueSystemNotification(connection, 'NUEVA_VENTA', msg, {
      creatorUserId: row.user_id ? Number(row.user_id) : (targetUserId ? Number(targetUserId) : undefined),
      creatorPhone: row.advisor_phone || undefined,
      creatorName: row.advisor_name || undefined,
      orderStatus: 'Pagado',
    });
  } catch (err) {
    console.error('[OrderWorkflow] Error encolando notificación NUEVA_VENTA:', err);
  }
}

const pbxPhoneSuffix = (value?: string | null) => {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length > 7 ? digits.slice(-8) : digits;
};
const pbxIsoTimestamp = (value: unknown) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
};
const emptyPbxContext = () => ({ calls: [] as Array<Record<string, unknown>>, totalCalls: 0, lastCallAt: null as string | null, isRepeatCaller: false });
const withPbxTimeout = <T,>(promise: Promise<T>, timeoutMs: number) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Tiempo de espera agotado consultando el PBX.')), timeoutMs);
  promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});
async function loadOrderPbxContext(database: Pool, order: RowDataPacket) {
  const suffix = pbxPhoneSuffix(order.contact_phone || order.customer_phone || order.customer_whatsapp || '');
  const customerId = order.customer_id ? Number(order.customer_id) : null;
  const params: unknown[] = [String(order.id), String(order.order_code || '')];
  let where = '(pbx.order_id COLLATE utf8mb4_unicode_ci=? OR pbx.order_code COLLATE utf8mb4_unicode_ci=?)';
  if (customerId) { where += ' OR pbx.client_id=?'; params.push(customerId); }
  if (suffix.length >= 5) { where += ' OR pbx.caller_number COLLATE utf8mb4_unicode_ci LIKE ?'; params.push(`%${suffix}`); }
  const [rows] = await withPbxTimeout(database.query<RowDataPacket[]>(
    `SELECT pbx.id, pbx.direction, pbx.status, pbx.started_at, pbx.duration_seconds, pbx.answered_by_ext,
       (SELECT u.name FROM users u WHERE u.deleted_at IS NULL AND (
          CONVERT(u.pbx_extension USING utf8mb4) COLLATE utf8mb4_unicode_ci = pbx.answered_by_ext COLLATE utf8mb4_unicode_ci
          OR FIND_IN_SET(
            pbx.answered_by_ext COLLATE utf8mb4_unicode_ci,
            CONVERT(REPLACE(COALESCE(u.pbx_extensions,''), ' ', '') USING utf8mb4) COLLATE utf8mb4_unicode_ci
          ) > 0
       ) LIMIT 1) AS agent_name
     FROM pbx_call_logs pbx
     WHERE ${where}
     ORDER BY pbx.started_at DESC, pbx.id DESC
     LIMIT 10`,
    params,
  ), 1500);
  const calls = rows.slice(0, 10).map(row => {
    const agentName = row.agent_name ? String(row.agent_name) : null;
    const extension = row.answered_by_ext ? String(row.answered_by_ext) : null;
    return {
      id: Number(row.id),
      direction: row.direction ? String(row.direction) : null,
      status: row.status ? String(row.status) : null,
      startedAt: pbxIsoTimestamp(row.started_at),
      durationSeconds: Number(row.duration_seconds || 0),
      attendedBy: agentName || extension,
      agentName,
    };
  });
  return {
    calls,
    totalCalls: calls.length,
    lastCallAt: calls[0]?.startedAt || null,
    isRepeatCaller: calls.length > 1,
  };
}

async function loadQueuePbxContexts(database: Pool, rows: RowDataPacket[]): Promise<Map<string, WorkflowPbxContext>> {
  const contexts = new Map<string, WorkflowPbxContext>();
  const orderIds: string[] = [];
  const orderCodes: string[] = [];
  const clientIds: number[] = [];
  const suffixToOrderIds = new Map<string, string[]>();
  const orderByCode = new Map<string, string[]>();
  const orderByClient = new Map<number, string[]>();

  for (const row of rows) {
    const orderId = String(row.id);
    orderIds.push(orderId);
    const code = String(row.order_code || '').trim();
    if (code) {
      orderCodes.push(code);
      orderByCode.set(code, [...(orderByCode.get(code) || []), orderId]);
    }
    const clientId = row.customer_id ? Number(row.customer_id) : null;
    if (clientId) {
      clientIds.push(clientId);
      orderByClient.set(clientId, [...(orderByClient.get(clientId) || []), orderId]);
    }
    const suffix = pbxPhoneSuffix(row.contact_phone || row.customer_phone || row.customer_whatsapp || '');
    if (suffix.length >= 5) {
      suffixToOrderIds.set(suffix, [...(suffixToOrderIds.get(suffix) || []), orderId]);
    }
  }
  if (!rows.length) return contexts;

  const conditions: string[] = [];
  const params: unknown[] = [];
  if (orderIds.length) { conditions.push('pbx.order_id COLLATE utf8mb4_unicode_ci IN (?)'); params.push(orderIds); }
  if (orderCodes.length) { conditions.push('pbx.order_code COLLATE utf8mb4_unicode_ci IN (?)'); params.push(orderCodes); }
  if (clientIds.length) { conditions.push('pbx.client_id IN (?)'); params.push([...new Set(clientIds)]); }
  for (const suffix of suffixToOrderIds.keys()) {
    conditions.push('pbx.caller_number COLLATE utf8mb4_unicode_ci LIKE ?');
    params.push(`%${suffix}`);
  }
  if (!conditions.length) return contexts;

  const [callRows] = await withPbxTimeout(database.query<RowDataPacket[]>(
    `SELECT pbx.id, pbx.order_id, pbx.order_code, pbx.client_id, pbx.caller_number, pbx.direction, pbx.status,
       pbx.started_at, pbx.duration_seconds, pbx.answered_by_ext,
       (SELECT u.name FROM users u WHERE u.deleted_at IS NULL AND (
          CONVERT(u.pbx_extension USING utf8mb4) COLLATE utf8mb4_unicode_ci = pbx.answered_by_ext COLLATE utf8mb4_unicode_ci
          OR FIND_IN_SET(
            pbx.answered_by_ext COLLATE utf8mb4_unicode_ci,
            CONVERT(REPLACE(COALESCE(u.pbx_extensions,''), ' ', '') USING utf8mb4) COLLATE utf8mb4_unicode_ci
          ) > 0
       ) LIMIT 1) AS agent_name
     FROM pbx_call_logs pbx
     WHERE ${conditions.join(' OR ')}
     ORDER BY pbx.started_at DESC, pbx.id DESC
     LIMIT 1000`,
    params,
  ), 1500);

  const callsByOrderId = new Map<string, WorkflowPbxContext['calls']>();
  const attachCall = (orderId: string, call: WorkflowPbxContext['calls'][number]) => {
    const calls = callsByOrderId.get(orderId) || [];
    if (calls.length < 10) calls.push(call);
    callsByOrderId.set(orderId, calls);
  };
  for (const call of callRows) {
    const agentName = call.agent_name ? String(call.agent_name) : null;
    const extension = call.answered_by_ext ? String(call.answered_by_ext) : null;
    const payload = {
      id: Number(call.id),
      direction: call.direction ? String(call.direction) : null,
      status: call.status ? String(call.status) : null,
      startedAt: pbxIsoTimestamp(call.started_at),
      durationSeconds: Number(call.duration_seconds || 0),
      attendedBy: agentName || extension,
      agentName,
    };
    const matched = new Set<string>();
    if (call.order_id) matched.add(String(call.order_id));
    if (call.order_code) for (const orderId of orderByCode.get(String(call.order_code)) || []) matched.add(orderId);
    if (call.client_id) for (const orderId of orderByClient.get(Number(call.client_id)) || []) matched.add(orderId);
    const suffix = pbxPhoneSuffix(call.caller_number || '');
    if (suffix.length >= 5) for (const orderId of suffixToOrderIds.get(suffix) || []) matched.add(orderId);
    for (const orderId of matched) attachCall(orderId, payload);
  }
  for (const row of rows) {
    const orderId = String(row.id);
    const calls = callsByOrderId.get(orderId) || [];
    contexts.set(orderId, {
      calls,
      totalCalls: calls.length,
      lastCallAt: calls[0]?.startedAt || null,
      isRepeatCaller: calls.length > 1,
    });
  }
  return contexts;
}

async function loadQueueLastNotes(database: Pool, orderIds: string[]): Promise<Map<string, WorkflowLastRecord>> {
  const notes = new Map<string, WorkflowLastRecord>();
  if (!orderIds.length) return notes;
  const [rows] = await database.query<RowDataPacket[]>(
    `SELECT order_id, author_name, note_type, content, created_at FROM (
       SELECT n.order_id, n.author_name, n.note_type, n.content, n.created_at,
         ROW_NUMBER() OVER (PARTITION BY n.order_id ORDER BY n.created_at DESC, n.id DESC) AS rn
       FROM customer_conversation_notes n
       WHERE n.order_id IN (?)
     ) ranked WHERE rn=1`,
    [orderIds],
  ).catch(() => [[] as RowDataPacket[], []]);
  for (const note of rows) {
    notes.set(String(note.order_id), {
      at: pbxIsoTimestamp(note.created_at) || new Date().toISOString(),
      actor: String(note.author_name || 'Asesor'),
      result: note.note_type === 'call_summary' ? 'Llamada registrada' : note.note_type === 'acuerdo' ? 'Acuerdo' : 'Nota de conversación',
      notes: String(note.content || ''),
      task: 'conversation',
    });
  }
  return notes;
}

export async function handleWorkflowRequest(
  request: IncomingMessage, response: ServerResponse, pathname: string, claims: Claims, database: Pool,
  broadcast: (type: string, payload: Record<string, unknown>) => void,
): Promise<boolean> {
  const match = pathname.match(/^\/api\/orders\/(\d+)\/workflow$/);
  const pbxContext = pathname.match(/^\/api\/orders\/(\d+)\/pbx-context$/);
  const assignment = pathname.match(/^\/api\/orders\/(\d+)\/workflow\/assignee$/);
  const yardReady = pathname.match(/^\/api\/orders\/(\d+)\/yard-ready$/);
  const yardReadyAck = pathname.match(/^\/api\/orders\/(\d+)\/yard-ready-ack$/);
  const yardReadyRevert = pathname.match(/^\/api\/orders\/(\d+)\/revert-yard-ready$/);
  const yardUnavailable = pathname.match(/^\/api\/orders\/(\d+)\/yard-unavailable$/);
  const claimReady = pathname.match(/^\/api\/orders\/(\d+)\/claim-ready$/);
  const claimReadyRevert = pathname.match(/^\/api\/orders\/(\d+)\/revert-claim-ready$/);
  const verifyDownpayment = pathname.match(/^\/api\/orders\/(\d+)\/verify-downpayment$/);
  const exemptDownpayment = pathname.match(/^\/api\/orders\/(\d+)\/exempt-downpayment$/);
  const yardCompatibility = pathname.match(/^\/api\/orders\/([a-zA-Z0-9_-]+)\/yard-compatibility$/);
  const patioResend = pathname.match(/^\/api\/orders\/(\d+)\/resend-patio$/);
  const patioDeliveries = pathname.match(/^\/api\/orders\/(\d+)\/patio-deliveries$/);
  const queue = pathname === '/api/workflow/tasks';
  if (!match && !pbxContext && !queue && !assignment && !yardReady && !yardReadyAck && !yardReadyRevert && !yardUnavailable && !claimReady && !claimReadyRevert && !verifyDownpayment && !exemptDownpayment && !yardCompatibility && !patioResend && !patioDeliveries) return false;
  const isYardAction = Boolean(yardReady || yardUnavailable || claimReady || patioResend);
  if (queue) {
    if (!requireRole(response, claims, 'admin', 'operator', 'vendedor_yarda')) return true;
  } else if (pbxContext) {
    if (!requireRole(response, claims, 'admin', 'operator', 'marketing', 'dispatcher', 'rct')) return true;
  } else if (isYardAction) {
    if (!requireRole(response, claims, 'admin', 'vendedor_yarda')) return true;
  } else if (!requireRole(response, claims, 'admin', 'operator')) {
    return true;
  }

  if (yardCompatibility) {
    if (!requireRole(response, claims, 'admin')) return true;
    if (request.method !== 'PUT' && request.method !== 'POST') {
      sendJson(response, 405, { message: 'Método no permitido' });
      return true;
    }
    const orderId = yardCompatibility[1];
    let parsed: any = {};
    try {
      parsed = (await readBody(request, 10 * 1024 * 1024)) || {};
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Cuerpo de solicitud JSON inválido';
      sendJson(response, 400, { message });
      return true;
    }

    const compatibilityList = typeof parsed.compatibilityList === 'string' ? parsed.compatibilityList.trim() : '';
    const compatibleVehicles = Array.isArray(parsed.compatibleVehicles) ? parsed.compatibleVehicles : undefined;
    const referenceImages = Array.isArray(parsed.referenceImages)
      ? parsed.referenceImages.filter((img: unknown): img is string => typeof img === 'string')
      : [];

    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>(
        'SELECT id,version,order_code,status,year,brand,model,vin_nr,product_type,product_specs FROM orders WHERE (id=? OR order_code=?) AND deleted_at IS NULL FOR UPDATE',
        [orderId, orderId]
      );
      if (!orders[0]) {
        await connection.rollback();
        sendJson(response, 404, { message: 'Orden no encontrada' });
        return true;
      }

      const realOrderId = Number(orders[0].id);
      const yardCompatData = {
        compatibilityList,
        compatibleVehicles,
        referenceImages,
        updatedAt: new Date().toISOString(),
        updatedBy: claims.username || claims.sub,
      };

      await connection.execute(
        'UPDATE orders SET yard_compatibility=?, version=version+1 WHERE id=?',
        [JSON.stringify(yardCompatData), realOrderId]
      );

      await connection.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'YARD_COMPATIBILITY_UPDATED','order',?,?)",
        [Number(claims.sub), String(claims.sub), String(realOrderId), JSON.stringify({ orderCode: orders[0].order_code, yardCompatData })]
      );

      let patioDispatch: PatioDispatchResult = { queued: false, textQueued: 0, photosQueued: 0, skippedReason: 'La orden no tiene fotos de referencia' };
      try {
        patioDispatch = await queueYardPatioDispatch(connection, realOrderId, {
          orderCode: String(orders[0].order_code || realOrderId),
          kind: statusFromDatabase(orders[0].status) === 'reclamo' ? 'reclamo' : 'venta',
          vin: orders[0].vin_nr,
          vehicleYear: orders[0].year,
          vehicleMake: orders[0].brand,
          vehicleModel: orders[0].model,
          mainPart: orders[0].product_type,
          productSpecs: orders[0].product_specs,
        }, yardCompatData, resolvePublicBaseUrl(request));
      } catch (err) {
        console.error('[YardPatio] No se pudo encolar el envío a patio:', err instanceof Error ? err.message : err);
        patioDispatch = { queued: false, textQueued: 0, photosQueued: 0, skippedReason: 'No se pudo encolar el envío a patio' };
      }

      await connection.commit();
      broadcast('order:updated', {
        orderId: realOrderId,
        action: 'YARD_COMPATIBILITY_UPDATED',
        yardCompatibility: yardCompatData,
        timestamp: Date.now(),
      });
      sendJson(response, 200, { ok: true, yardCompatibility: yardCompatData, patioDispatch });
      return true;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  // Botón de seguridad de Yard: reenvía a patio el mismo aviso (compatibilidad + fotos)
  // sin la deduplicación por contenido, para cuando la pieza se quedó sin enviar.
  if (patioResend) {
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    const orderId = Number(patioResend[1]);
    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>(
        'SELECT id,order_code,status,year,brand,model,vin_nr,product_type,product_specs,yard_compatibility FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE',
        [orderId]
      );
      if (!orders[0]) fail(404, 'Orden no encontrada');
      const orderRow = orders[0];
      if (!['pagado', 'reclamo'].includes(statusFromDatabase(orderRow.status))) {
        fail(409, 'La orden ya no está en la etapa de patio.');
      }
      const [recentSends] = await connection.query<RowDataPacket[]>(
        "SELECT id FROM notification_outbox WHERE dedupe_key LIKE ? AND created_at > (NOW() - INTERVAL 60 SECOND) LIMIT 1",
        [`patio:${orderId}:%`]
      );
      if (recentSends[0]) fail(429, 'Espera un minuto antes de reenviar esta orden a patio.');

      let yardCompatData: PatioCompatibilityPayload = {};
      try {
        yardCompatData = typeof orderRow.yard_compatibility === 'string'
          ? JSON.parse(orderRow.yard_compatibility || '{}')
          : (orderRow.yard_compatibility || {});
      } catch {
        yardCompatData = {};
      }

      const patioDispatch = await queueYardPatioDispatch(connection, orderId, {
        orderCode: String(orderRow.order_code || orderId),
        kind: statusFromDatabase(orderRow.status) === 'reclamo' ? 'reclamo' : 'venta',
        vin: orderRow.vin_nr,
        vehicleYear: orderRow.year,
        vehicleMake: orderRow.brand,
        vehicleModel: orderRow.model,
        mainPart: orderRow.product_type,
        productSpecs: orderRow.product_specs,
      }, yardCompatData, resolvePublicBaseUrl(request), { resend: true });

      if (!patioDispatch.queued) {
        await connection.rollback();
        sendJson(response, 400, { message: patioDispatch.skippedReason || 'No se pudo reenviar la orden a patio' });
        return true;
      }

      console.log(
        `[YardPatio] Reenvío encolado order=${orderId} texto=${patioDispatch.textQueued} fotos=${patioDispatch.photosQueued}`,
      );

      await connection.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'YARD_PATIO_RESENT','order',?,?)",
        [Number(claims.sub), claims.username || String(claims.sub), String(orderId), JSON.stringify({ orderCode: orderRow.order_code, photosQueued: patioDispatch.photosQueued })]
      );

      await connection.commit();
      sendJson(response, 200, { ok: true, ...patioDispatch });
      return true;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  // Diagnóstico admin: filas del outbox (texto y fotos) generadas por el patio de una orden.
  if (patioDeliveries) {
    if (!requireRole(response, claims, 'admin')) return true;
    const orderId = Number(patioDeliveries[1]);
    const [events] = await database.query<RowDataPacket[]>(
      'SELECT id FROM notification_outbox WHERE dedupe_key LIKE ? ORDER BY id DESC LIMIT 30',
      [`patio:${orderId}:%`],
    );
    const eventIds = events.map((row) => Number(row.id));
    let rows: RowDataPacket[] = [];
    if (eventIds.length) {
      [rows] = await database.query<RowDataPacket[]>(
        `SELECT id,status,attempts,last_error,created_at,dedupe_key,payload FROM notification_outbox
         WHERE id IN (?) OR dedupe_key REGEXP ? ORDER BY id ASC`,
        [eventIds, `^(${eventIds.join('|')}):`],
      );
    }
    const sanitize = (row: RowDataPacket) => {
      let payload: any = {};
      try {
        payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload || {};
      } catch {
        payload = {};
      }
      const to = String(payload.to || '');
      const text = String(payload.text ?? payload.messageText ?? '');
      return {
        id: Number(row.id),
        status: row.status,
        attempts: Number(row.attempts || 0),
        lastError: row.last_error || null,
        createdAt: row.created_at,
        media: Boolean(payload.mediaUrl || payload.context?.mediaUrl),
        to: to ? `***${to.replace(/\D/g, '').slice(-4)}` : null,
        textPreview: text ? text.slice(0, 160) : null,
      };
    };
    sendJson(response, 200, { ok: true, orderId, eventRows: eventIds.length, rows: rows.map(sanitize) });
    return true;
  }

  if (yardReady) {
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    const orderId = yardReady[1];
    let parsed: any = {};
    try {
      parsed = (await readBody(request, 64 * 1024)) || {};
    } catch {
      parsed = {};
    }
    const version = Number(parsed.version);
    if (!Number.isInteger(version) || version < 1) fail(400, 'Actualiza la orden antes de confirmar la pieza.');
    const idempotencyKey = typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey.trim() : '';
    if (idempotencyKey.length > 100) fail(400, 'Clave de idempotencia inválida.');
    if (parsed.ownerNotifiedReady !== undefined && typeof parsed.ownerNotifiedReady !== 'boolean') {
      fail(400, 'Autorización del dueño inválida.');
    }
    const ownerNotifiedReady = parsed.ownerNotifiedReady === true;
    if (ownerNotifiedReady && !roleIs(claims, 'admin')) {
      fail(403, 'Solo el super administrador puede omitir las fotos con autorización del dueño.');
    }
    const actorId = resolveClaimActorId(claims);
    const actorStorageId = resolveClaimStorageUserId(claims);
    const actorName = resolveClaimActorName(claims);
    const yardOperatorName = resolveYardOperatorName(claims);

    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>(
        `SELECT id,version,order_code,status,yard_piece_ready,yard_ready_photos,preparation_details,workflow_step,yard_compatibility,workflow_data,
                auction_search_active,user_id,product_type,stock_nr,year,brand,model,
                (SELECT TRIM(CONCAT_WS(' ',c.first_name,c.last_name)) FROM customers c WHERE c.id=orders.customer_id LIMIT 1) AS customer_name
         FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE`,
        [orderId]
      );
      if (!orders[0]) fail(404, 'Orden no encontrada');
      const orderRow = orders[0];
      if (!YARD_ACTION_STATUSES.has(statusFromDatabase(orderRow.status))) {
        fail(409, 'La orden ya no está en una etapa de patio.');
      }
      if (Boolean(orderRow.yard_piece_ready)) {
        await connection.commit();
        sendJson(response, 200, {
          ok: true, yardPieceReady: true, alreadyReady: true, cleanedImagesCount: 0, notifiedRecipients: 0,
          yardReadyPhotos: parseYardReadyPhotoList(orderRow.yard_ready_photos),
        });
        return true;
      }
      if (Number(orderRow.version) !== version) {
        fail(409, 'La orden cambió. Actualiza los datos antes de confirmar la pieza.');
      }
      if (idempotencyKey) {
        const replayId = await beginIdempotentRequest(connection, 'yard-ready', idempotencyKey, actorStorageId, { orderId: Number(orderId), version });
        if (replayId) {
          await connection.commit();
          sendJson(response, 200, {
            ok: true, yardPieceReady: true, alreadyReady: true, cleanedImagesCount: 0, notifiedRecipients: 0,
            yardReadyPhotos: parseYardReadyPhotoList(orderRow.yard_ready_photos),
          });
          return true;
        }
      }
      let photos: string[] = [];
      if (ownerNotifiedReady) {
        const rawPhotos = parsed.photos === undefined ? [] : parsed.photos;
        const parsedPhotos = yardReadyOwnerOverridePhotosSchema.safeParse(rawPhotos);
        if (!parsedPhotos.success) {
          fail(400, parsedPhotos.error.issues[0]?.message || 'Fotos de la pieza lista inválidas.');
        }
        photos = parsedPhotos.data;
        if (photos.length > 0) {
          await assertYardReadyPhotosUploaded(connection, orderId, photos, claims, 'pieza lista');
        }
      } else {
        if (!Array.isArray(parsed.photos)) {
          fail(400, 'Debes subir al menos 3 fotos de la pieza lista.');
        }
        const parsedPhotos = yardReadyPhotosSchema.safeParse(parsed.photos);
        if (!parsedPhotos.success) {
          fail(400, parsedPhotos.error.issues[0]?.message || 'Debes subir al menos 3 fotos de la pieza lista.');
        }
        photos = parsedPhotos.data;
        await assertYardReadyPhotosUploaded(connection, orderId, photos, claims, 'pieza lista');
      }

      let workflowData: Record<string, unknown> = {};
      try {
        workflowData = typeof orderRow.workflow_data === 'string'
          ? JSON.parse(orderRow.workflow_data || '{}')
          : (orderRow.workflow_data || {});
      } catch {
        workflowData = {};
      }
      // Finding the piece resolves an open auction search; keep the history in
      // workflow_data but drop the active flags so office views stop alerting.
      const wasUnavailable = workflowData.yardPieceUnavailable === true;
      const wasAuctionActive = Boolean(orderRow.auction_search_active) || wasUnavailable;
      if (wasUnavailable) {
        workflowData.yardPieceUnavailable = false;
        workflowData.yardPieceUnavailableResolvedAt = new Date().toISOString();
        workflowData.yardPieceUnavailableResolvedBy = actorId;
      } else if (wasAuctionActive) {
        workflowData.auctionSearchResolvedAt = new Date().toISOString();
        workflowData.auctionSearchResolvedBy = actorId;
      }

      if (wasAuctionActive) {
        await connection.execute(
          'UPDATE orders SET yard_piece_ready=1,yard_piece_ready_at=CURRENT_TIMESTAMP,yard_piece_ready_by=?,yard_piece_ready_ack_at=NULL,yard_piece_ready_ack_by=NULL,yard_ready_photos=?,auction_search_active=0,workflow_data=?,version=version+1 WHERE id=?',
          [actorId, JSON.stringify(photos), JSON.stringify(workflowData), orderId]
        );
        await connection.execute(
          'INSERT INTO status_orders (order_id,status,description,user_id) VALUES (?,?,?,?)',
          [orderId, orderRow.status || 'Pagado', '✅ Pieza localizada en patio. Se desactivó la búsqueda en subasta.', actorId]
        );
      } else {
        await connection.execute('UPDATE orders SET yard_piece_ready=1,yard_piece_ready_at=CURRENT_TIMESTAMP,yard_piece_ready_by=?,yard_piece_ready_ack_at=NULL,yard_piece_ready_ack_by=NULL,yard_ready_photos=?,version=version+1 WHERE id=?',
          [actorId, JSON.stringify(photos), orderId]);
      }
      await connection.execute("INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'YARD_PIECE_READY','order',?,?)",
        [actorId, actorName, String(orderId), JSON.stringify({ orderCode: orderRow.order_code, resolvedUnavailable: wasUnavailable, resolvedAuction: wasAuctionActive, photosCount: photos.length, photos })]);
      if (ownerNotifiedReady) {
        await connection.execute("INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'YARD_PIECE_READY_OWNER_AUTHORIZED','order',?,?)",
          [
            actorId,
            actorName,
            String(orderId),
            JSON.stringify({
              orderCode: orderRow.order_code,
              ownerName: 'José Rodríguez',
              ownerNotificationConfirmed: true,
              photosCount: photos.length,
              photos,
            }),
          ]);
      }

      // Alert admins (text + photos) and the order advisor (text) even if they are not watching the app.
      let notifiedRecipients = 0;
      let photosQueued = 0;
      try {
        const customerName = orderRow.customer_name || 'Cliente';
        const vehicle = [orderRow.year, orderRow.brand, orderRow.model].filter(Boolean).join(' ') || 'Vehículo no especificado';
        const dispatch = await queueYardReadyDispatch(connection, {
          kind: 'venta',
          orderId: Number(orderId),
          version: Number(orderRow.version),
          orderCode: String(orderRow.order_code || ''),
          customerName,
          vehicle,
          part: String(orderRow.product_type || 'Refacción'),
          stockNumber: orderRow.stock_nr ? String(orderRow.stock_nr) : null,
          operatorId: actorStorageId,
          operatorName: yardOperatorName,
          advisorId: Number(orderRow.user_id) || null,
          photos,
          ownerAuthorized: ownerNotifiedReady,
          baseUrl: resolvePublicBaseUrl(request),
        });
        notifiedRecipients = dispatch.notifiedRecipients;
        photosQueued = dispatch.photosQueued;
      } catch (notificationError) {
        console.warn('[YardReady] Could not queue notifications:', notificationError);
      }

      // If the customer was already contacted and order is ready for delivery, clean up images immediately
      const isDeliveryReady = Boolean(orderRow.preparation_details) || Number(orderRow.workflow_step) >= 3;
      let cleanedCount = 0;
      if (isDeliveryReady) {
        cleanedCount = await performYardImagesCleanup(connection, Number(orderId), orderRow.yard_compatibility, orderRow.order_code, claims);
      }
      if (idempotencyKey) {
        await finishIdempotentRequest(connection, 'yard-ready', idempotencyKey, Number(orderId));
      }

      await connection.commit();
      broadcast('order:updated', {
        orderId: Number(orderId),
        action: 'YARD_PIECE_READY',
        yardPieceReady: true,
        ...(wasAuctionActive ? { auctionActive: false, yardPieceUnavailable: false } : {}),
        cleanedReferenceImages: cleanedCount,
        timestamp: Date.now()
      });
      sendJson(response, 200, {
        ok: true,
        yardPieceReady: true,
        cleanedImagesCount: cleanedCount,
        notifiedRecipients,
        photosQueued,
        yardReadyPhotos: photos,
        ownerNotifiedReady,
        resolvedUnavailable: wasUnavailable,
      });
      return true;
    } catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
  }

  if (yardReadyAck) {
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    const orderId = yardReadyAck[1];
    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>(
        'SELECT id,version,order_code,status,yard_piece_ready,yard_piece_ready_ack_at FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE',
        [orderId]
      );
      if (!orders[0]) fail(404, 'Orden no encontrada');
      const orderRow = orders[0];
      if (statusFromDatabase(orderRow.status) !== 'pagado' || !Boolean(orderRow.yard_piece_ready)) {
        fail(409, 'La pieza aún no está lista en patio.');
      }
      if (orderRow.yard_piece_ready_ack_at) {
        await connection.commit();
        sendJson(response, 200, {
          ok: true,
          alreadyAcknowledged: true,
          yardPieceReadyAckAt: new Date(orderRow.yard_piece_ready_ack_at).toISOString(),
        });
        return true;
      }

      const ackAt = new Date().toISOString();
      const actorId = resolveClaimActorId(claims);
      const actorName = resolveClaimActorName(claims);
      await connection.execute(
        'UPDATE orders SET yard_piece_ready_ack_at=?,yard_piece_ready_ack_by=? WHERE id=?',
        [ackAt.slice(0, 19).replace('T', ' '), actorId, orderId]
      );
      await connection.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'YARD_PIECE_READY_ACKNOWLEDGED','order',?,?)",
        [
          actorId,
          actorName,
          String(orderId),
          JSON.stringify({ orderCode: orderRow.order_code, yardPieceReadyAckAt: ackAt }),
        ]
      );

      await connection.commit();
      broadcast('order:updated', {
        orderId: Number(orderId),
        action: 'YARD_PIECE_READY_ACKNOWLEDGED',
        yardPieceReadyAckAt: ackAt,
        timestamp: Date.now(),
      });
      sendJson(response, 200, { ok: true, alreadyAcknowledged: false, yardPieceReadyAckAt: ackAt });
      return true;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  if (yardReadyRevert) {
    if (!requireRole(response, claims, 'admin')) return true;
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    const orderId = yardReadyRevert[1];
    let parsed: any = {};
    try {
      parsed = (await readBody(request, 8 * 1024)) || {};
    } catch {
      parsed = {};
    }
    const version = Number(parsed.version);
    if (!Number.isInteger(version) || version < 1) fail(400, 'Actualiza la orden antes de revertir la pieza.');
    const idempotencyKey = typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey.trim() : '';
    if (idempotencyKey.length > 100) fail(400, 'Clave de idempotencia inválida.');

    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>(
        'SELECT id,version,order_code,status,yard_piece_ready,yard_piece_ready_at,yard_ready_photos FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE',
        [orderId]
      );
      if (!orders[0]) fail(404, 'Orden no encontrada');
      const orderRow = orders[0];
      if (!YARD_REVERT_STATUSES.has(statusFromDatabase(orderRow.status))) {
        fail(409, 'La orden ya no está en una etapa de patio.');
      }
      if (!Boolean(orderRow.yard_piece_ready)) {
        await connection.commit();
        sendJson(response, 200, { ok: true, yardPieceReady: false, alreadyPending: true });
        return true;
      }
      if (Number(orderRow.version) !== version) {
        fail(409, 'La orden cambió. Actualiza los datos antes de revertir la pieza.');
      }
      if (idempotencyKey) {
        const replayId = await beginIdempotentRequest(connection, 'revert-yard-ready', idempotencyKey, Number(claims.sub), { orderId: Number(orderId), version });
        if (replayId) {
          await connection.commit();
          sendJson(response, 200, { ok: true, yardPieceReady: false, alreadyPending: true });
          return true;
        }
      }

      await connection.execute(
        'UPDATE orders SET yard_piece_ready=0,yard_piece_ready_at=NULL,yard_piece_ready_by=NULL,yard_piece_ready_ack_at=NULL,yard_piece_ready_ack_by=NULL,yard_ready_photos=NULL,version=version+1 WHERE id=?',
        [orderId]
      );
      const revertStatus = statusFromDatabase(orderRow.status);
      await connection.execute(
        'INSERT INTO status_orders (order_id,status,description,user_id) VALUES (?,?,?,?)',
        [
          orderId,
          orderRow.status || 'Pagado',
          revertStatus === 'pagado'
            ? '↩️ Confirmación de pieza lista revertida por administrador. La orden vuelve a pendientes de patio.'
            : '↩️ Confirmación de pieza lista revertida por administrador. La orden permanece en preparación.',
          Number(claims.sub)
        ]
      );
      await connection.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'YARD_PIECE_READY_REVERTED','order',?,?)",
        [
          Number(claims.sub),
          String(claims.sub),
          String(orderId),
          JSON.stringify({
            orderCode: orderRow.order_code,
            previousReadyAt: orderRow.yard_piece_ready_at || null,
            previousPhotos: parseYardReadyPhotoList(orderRow.yard_ready_photos),
          })
        ]
      );
      if (idempotencyKey) {
        await finishIdempotentRequest(connection, 'revert-yard-ready', idempotencyKey, Number(orderId));
      }

      await connection.commit();
      broadcast('order:updated', {
        orderId: Number(orderId),
        action: 'YARD_PIECE_READY_REVERTED',
        yardPieceReady: false,
        timestamp: Date.now()
      });
      sendJson(response, 200, { ok: true, yardPieceReady: false, alreadyPending: false });
      return true;
    } catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
  }

  if (yardUnavailable) {
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    const orderId = yardUnavailable[1];
    let parsed: any = {};
    try {
      parsed = (await readBody(request, 64 * 1024)) || {};
    } catch {
      parsed = {};
    }
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
      ? parsed.reason.trim()
      : 'Pieza no encontrada o no disponible en patio físico';
    if (reason.length > YARD_REASON_MAX_LENGTH) {
      fail(400, `El motivo no puede superar los ${YARD_REASON_MAX_LENGTH} caracteres.`);
    }
    if (parsed.consultedJoseRodriguez !== true) {
      fail(400, 'Debes confirmar que consultaste a José Rodríguez y está de acuerdo con marcar la pieza como no disponible.');
    }
    if (parsed.searchedAndNotFound !== true) {
      fail(400, 'Debes confirmar que buscaste la pieza en el patio y no la encontraste.');
    }
    const version = Number(parsed.version);
    if (!Number.isInteger(version) || version < 1) fail(400, 'Actualiza la orden antes de reportar la pieza.');
    const idempotencyKey = typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey.trim() : '';
    if (idempotencyKey.length > 100) fail(400, 'Clave de idempotencia inválida.');
    const actorId = resolveClaimActorId(claims);
    const actorStorageId = resolveClaimStorageUserId(claims);
    const actorName = resolveClaimActorName(claims);
    const yardOperatorName = resolveYardOperatorName(claims);

    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>(
        `SELECT id,version,order_code,user_id,workflow_data,status,product_type,year,brand,model,
                (SELECT TRIM(CONCAT_WS(' ',c.first_name,c.last_name)) FROM customers c WHERE c.id=orders.customer_id LIMIT 1) AS customer_name
         FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE`,
        [orderId]
      );
      if (!orders[0]) fail(404, 'Orden no encontrada');
      const orderRow = orders[0];

      let workflowData: Record<string, unknown> = {};
      try {
        workflowData = typeof orderRow.workflow_data === 'string'
          ? JSON.parse(orderRow.workflow_data || '{}')
          : (orderRow.workflow_data || {});
      } catch {
        workflowData = {};
      }

      if (!YARD_ACTION_STATUSES.has(statusFromDatabase(orderRow.status))) {
        fail(409, 'La orden ya no está en una etapa de patio.');
      }
      if (workflowData.yardPieceUnavailable === true) {
        await connection.commit();
        sendJson(response, 200, {
          ok: true,
          auctionActive: true,
          yardPieceUnavailable: true,
          alreadyUnavailable: true,
          reason: typeof workflowData.yardPieceUnavailableReason === 'string' ? workflowData.yardPieceUnavailableReason : reason,
        });
        return true;
      }
      if (Number(orderRow.version) !== version) {
        fail(409, 'La orden cambió. Actualiza los datos antes de reportar la pieza.');
      }
      if (idempotencyKey) {
        const replayId = await beginIdempotentRequest(connection, 'yard-unavailable', idempotencyKey, actorStorageId, { orderId: Number(orderId), version });
        if (replayId) {
          await connection.commit();
          sendJson(response, 200, { ok: true, auctionActive: true, yardPieceUnavailable: true, alreadyUnavailable: true, reason });
          return true;
        }
      }

      const nowIso = new Date().toISOString();
      workflowData.yardPieceUnavailable = true;
      workflowData.yardPieceUnavailableAt = nowIso;
      workflowData.yardPieceUnavailableBy = actorId;
      workflowData.yardPieceUnavailableReason = reason;
      workflowData.yardPieceUnavailableConsultedJoseRodriguez = true;
      workflowData.yardPieceUnavailableSearchedAndNotFound = true;

      // Update order: activate auction search, mark piece not ready in yard, save workflow_data
      await connection.execute(
        'UPDATE orders SET auction_search_active=1, yard_piece_ready=0, yard_piece_ready_ack_at=NULL, yard_piece_ready_ack_by=NULL, workflow_data=?, version=version+1 WHERE id=?',
        [JSON.stringify(workflowData), orderId]
      );

      // Record in status_orders timeline
      await connection.execute(
        'INSERT INTO status_orders (order_id,status,description,user_id) VALUES (?,?,?,?)',
        [
          orderId,
          orderRow.status || 'Pagado',
          `⚠️ Pieza NO disponible en patio reportada por Yarda. Búsqueda en subasta activada. Se requiere contactar al cliente para extensión de tiempo o definir cancelación/reembolso. Confirmó consulta a José Rodríguez y búsqueda en patio sin resultado. Motivo: ${reason}`,
          actorId
        ]
      );

      // Record in audit_logs
      await connection.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'YARD_PIECE_UNAVAILABLE','order',?,?)",
        [
          actorId,
          actorName,
          String(orderId),
          JSON.stringify({
            orderCode: orderRow.order_code,
            reason,
            auctionActive: true,
            yardPieceUnavailable: true,
            confirmations: {
              consultedJoseRodriguez: true,
              searchedAndNotFound: true,
            },
          })
        ]
      );

      // Send alert notification to the auction channel and directly to admins
      const vehicle = [orderRow.year, orderRow.brand, orderRow.model].filter(Boolean).join(' ') || 'Vehículo no especificado';
      let alertMsg = formatYardUnavailableMessage({
        orderId: Number(orderId),
        version: Number(orderRow.version),
        orderCode: String(orderRow.order_code || ''),
        customerName: orderRow.customer_name ? String(orderRow.customer_name) : null,
        vehicle,
        part: orderRow.product_type ? String(orderRow.product_type) : null,
        reason,
        operatorId: actorStorageId,
        operatorName: yardOperatorName,
      });
      let notifiedRecipients = 0;
      let adminTextsQueued = 0;
      try {
        const dispatch = await queueYardUnavailableAdminDispatch(connection, {
          orderId: Number(orderId),
          version: Number(orderRow.version),
          orderCode: String(orderRow.order_code || ''),
          customerName: orderRow.customer_name ? String(orderRow.customer_name) : null,
          vehicle,
          part: orderRow.product_type ? String(orderRow.product_type) : null,
          reason,
          operatorId: actorStorageId,
          operatorName: yardOperatorName,
        });
        alertMsg = dispatch.message;
        notifiedRecipients = dispatch.notifiedRecipients;
        adminTextsQueued = dispatch.textQueued;
      } catch (e) {
        console.warn('[YardUnavailable] Could not queue direct admin notification:', e);
      }

      // 1. Queue to BUSQUEDA_SUBASTAS channel (superadmin & multicast)
      try {
        const { queueSystemNotification } = await import('../integrations/wasender/notificationService');
        await queueSystemNotification(connection, 'BUSQUEDA_SUBASTAS', alertMsg, {
          creatorUserId: orderRow.user_id,
          orderStatus: String(orderRow.status || 'pagado'),
        });
      } catch (e) {
        console.warn('[YardUnavailable] Could not queue channel notification:', e);
      }

      if (idempotencyKey) {
        await finishIdempotentRequest(connection, 'yard-unavailable', idempotencyKey, Number(orderId));
      }

      await connection.commit();

      broadcast('order:updated', {
        orderId: Number(orderId),
        action: 'YARD_PIECE_UNAVAILABLE',
        auctionActive: true,
        yardPieceUnavailable: true,
        yardPieceUnavailableReason: reason,
        yardPieceUnavailableAt: nowIso,
        consultedJoseRodriguez: true,
        searchedAndNotFound: true,
        timestamp: Date.now()
      });

      sendJson(response, 200, {
        ok: true,
        auctionActive: true,
        yardPieceUnavailable: true,
        reason,
        notifiedRecipients,
        textQueued: adminTextsQueued,
      });
      return true;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  if (claimReady) {
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    const orderId = claimReady[1];
    let parsed: any = {};
    try {
      parsed = (await readBody(request, 64 * 1024)) || {};
    } catch {
      parsed = {};
    }
    const version = Number(parsed.version);
    if (!Number.isInteger(version) || version < 1) fail(400, 'Actualiza la orden antes de notificar la pieza de cambio.');
    const idempotencyKey = typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey.trim() : '';
    if (idempotencyKey.length > 100) fail(400, 'Clave de idempotencia inválida.');
    const actorId = resolveClaimActorId(claims);
    const actorStorageId = resolveClaimStorageUserId(claims);
    const actorName = resolveClaimActorName(claims);
    const yardOperatorName = resolveYardOperatorName(claims);

    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>(
        `SELECT id,version,order_code,status,workflow_data,claim_ready_photos,user_id,customer_id,product_type,stock_nr,
          brand,model,year,claim_reason
         FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE`,
        [orderId]
      );
      if (!orders[0]) fail(404, 'Orden no encontrada');
      const orderRow = orders[0];
      if (statusFromDatabase(orderRow.status) !== 'reclamo') {
        fail(409, 'La orden ya no está en reclamo.');
      }

      let workflowData: Record<string, unknown> = {};
      try {
        workflowData = typeof orderRow.workflow_data === 'string'
          ? JSON.parse(orderRow.workflow_data || '{}')
          : (orderRow.workflow_data || {});
      } catch {
        workflowData = {};
      }

      if (workflowData.claimPieceReady === true) {
        await connection.commit();
        sendJson(response, 200, {
          ok: true,
          claimPieceReady: true,
          alreadyReady: true,
          claimPieceReadyAt: typeof workflowData.claimPieceReadyAt === 'string' ? workflowData.claimPieceReadyAt : undefined,
          claimReadyPhotos: parseYardReadyPhotoList(orderRow.claim_ready_photos),
        });
        return true;
      }
      if (Number(orderRow.version) !== version) {
        fail(409, 'La orden cambió. Actualiza los datos antes de notificar la pieza.');
      }
      if (idempotencyKey) {
        const replayId = await beginIdempotentRequest(connection, 'claim-ready', idempotencyKey, actorStorageId, { orderId: Number(orderId), version });
        if (replayId) {
          await connection.commit();
          sendJson(response, 200, {
            ok: true, claimPieceReady: true, alreadyReady: true,
            claimReadyPhotos: parseYardReadyPhotoList(orderRow.claim_ready_photos),
          });
          return true;
        }
      }
      if (!Array.isArray(parsed.photos)) {
        fail(400, 'Debes subir al menos 3 fotos de la pieza de cambio.');
      }
      const parsedPhotos = claimReadyPhotosSchema.safeParse(parsed.photos);
      if (!parsedPhotos.success) {
        fail(400, parsedPhotos.error.issues[0]?.message || 'Debes subir al menos 3 fotos de la pieza de cambio.');
      }
      const photos = parsedPhotos.data;
      await assertYardReadyPhotosUploaded(connection, orderId, photos, claims, 'pieza de cambio');

      const nowIso = new Date().toISOString();
      workflowData.claimPieceReady = true;
      workflowData.claimPieceReadyAt = nowIso;
      workflowData.claimPieceReadyBy = actorId;

      await connection.execute(
        'UPDATE orders SET workflow_data=?, claim_ready_photos=?, version=version+1 WHERE id=?',
        [JSON.stringify(workflowData), JSON.stringify(photos), orderId]
      );
      await connection.execute(
        'INSERT INTO status_orders (order_id,status,description,user_id) VALUES (?,?,?,?)',
        [
          orderId,
          orderRow.status,
          '🔔 Pieza de cambio lista en patio. Asesores y administradores notificados para coordinar el cambio.',
          actorId
        ]
      );
      await connection.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'CLAIM_REPLACEMENT_READY','order',?,?)",
        [
          actorId,
          actorName,
          String(orderId),
          JSON.stringify({ orderCode: orderRow.order_code, claimPieceReadyAt: nowIso, photosCount: photos.length, photos })
        ]
      );

      const [customerRows] = await connection.query<RowDataPacket[]>(
        'SELECT first_name,last_name FROM customers WHERE id=? LIMIT 1',
        [orderRow.customer_id]
      );
      const [claimRows] = await connection.query<RowDataPacket[]>(
        'SELECT assigned_user_id FROM claims WHERE order_id=? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
        [orderId]
      );
      const claimAssigneeId = Number(claimRows[0]?.assigned_user_id) || 0;
      const customerName = [customerRows[0]?.first_name, customerRows[0]?.last_name].filter(Boolean).join(' ') || 'Cliente';
      const vehicle = [orderRow.year, orderRow.brand, orderRow.model].filter(Boolean).join(' ') || 'Vehículo no especificado';
      let notifiedRecipients = 0;
      let photosQueued = 0;
      try {
        const dispatch = await queueYardReadyDispatch(connection, {
          kind: 'reclamo',
          orderId: Number(orderId),
          version: Number(orderRow.version),
          orderCode: String(orderRow.order_code || ''),
          customerName,
          vehicle,
          part: String(orderRow.product_type || 'Refacción'),
          stockNumber: orderRow.stock_nr ? String(orderRow.stock_nr) : null,
          claimReason: orderRow.claim_reason ? String(orderRow.claim_reason) : null,
          operatorId: actorStorageId,
          operatorName: yardOperatorName,
          advisorId: Number(orderRow.user_id) || null,
          claimAssigneeId: claimAssigneeId || null,
          photos,
          baseUrl: resolvePublicBaseUrl(request),
        });
        notifiedRecipients = dispatch.notifiedRecipients;
        photosQueued = dispatch.photosQueued;
      } catch (notificationError) {
        console.warn('[ClaimReady] Could not queue notifications:', notificationError);
      }

      if (idempotencyKey) {
        await finishIdempotentRequest(connection, 'claim-ready', idempotencyKey, Number(orderId));
      }

      await connection.commit();

      broadcast('order:updated', {
        orderId: Number(orderId),
        action: 'CLAIM_REPLACEMENT_READY',
        claimPieceReady: true,
        claimPieceReadyAt: nowIso,
        claimReadyPhotos: photos,
        timestamp: Date.now()
      });

      sendJson(response, 200, {
        ok: true,
        claimPieceReady: true,
        claimPieceReadyAt: nowIso,
        notifiedRecipients,
        photosQueued,
        claimReadyPhotos: photos,
      });
      return true;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  if (claimReadyRevert) {
    if (!requireRole(response, claims, 'admin')) return true;
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    const orderId = claimReadyRevert[1];
    let parsed: any = {};
    try {
      parsed = (await readBody(request, 8 * 1024)) || {};
    } catch {
      parsed = {};
    }
    const version = Number(parsed.version);
    if (!Number.isInteger(version) || version < 1) fail(400, 'Actualiza la orden antes de revertir la pieza de cambio.');
    const idempotencyKey = typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey.trim() : '';
    if (idempotencyKey.length > 100) fail(400, 'Clave de idempotencia inválida.');

    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>(
        'SELECT id,version,order_code,status,workflow_data,claim_ready_photos FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE',
        [orderId]
      );
      if (!orders[0]) fail(404, 'Orden no encontrada');
      const orderRow = orders[0];
      if (statusFromDatabase(orderRow.status) !== 'reclamo') {
        fail(409, 'La orden ya no está en reclamo.');
      }

      let workflowData: Record<string, unknown> = {};
      try {
        workflowData = typeof orderRow.workflow_data === 'string'
          ? JSON.parse(orderRow.workflow_data || '{}')
          : (orderRow.workflow_data || {});
      } catch {
        workflowData = {};
      }

      if (workflowData.claimPieceReady !== true) {
        await connection.commit();
        sendJson(response, 200, { ok: true, claimPieceReady: false, alreadyPending: true });
        return true;
      }
      if (Number(orderRow.version) !== version) {
        fail(409, 'La orden cambió. Actualiza los datos antes de revertir la pieza de cambio.');
      }
      if (idempotencyKey) {
        const replayId = await beginIdempotentRequest(connection, 'revert-claim-ready', idempotencyKey, Number(claims.sub), { orderId: Number(orderId), version });
        if (replayId) {
          await connection.commit();
          sendJson(response, 200, { ok: true, claimPieceReady: false, alreadyPending: true });
          return true;
        }
      }

      const previousReadyAt = typeof workflowData.claimPieceReadyAt === 'string' ? workflowData.claimPieceReadyAt : null;
      delete workflowData.claimPieceReady;
      delete workflowData.claimPieceReadyAt;
      delete workflowData.claimPieceReadyBy;
      workflowData.claimPieceReadyRevertedAt = new Date().toISOString();
      workflowData.claimPieceReadyRevertedBy = Number(claims.sub);

      await connection.execute(
        'UPDATE orders SET workflow_data=?, claim_ready_photos=NULL, version=version+1 WHERE id=?',
        [JSON.stringify(workflowData), orderId]
      );
      await connection.execute(
        'INSERT INTO status_orders (order_id,status,description,user_id) VALUES (?,?,?,?)',
        [
          orderId,
          orderRow.status || 'Reclamo',
          '↩️ Notificación de pieza de cambio revertida por administrador. La pieza vuelve a pendiente de cambio.',
          Number(claims.sub)
        ]
      );
      await connection.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'CLAIM_REPLACEMENT_READY_REVERTED','order',?,?)",
        [
          Number(claims.sub),
          String(claims.sub),
          String(orderId),
          JSON.stringify({
            orderCode: orderRow.order_code,
            previousReadyAt,
            previousPhotos: parseYardReadyPhotoList(orderRow.claim_ready_photos),
          })
        ]
      );

      if (idempotencyKey) {
        await finishIdempotentRequest(connection, 'revert-claim-ready', idempotencyKey, Number(orderId));
      }

      await connection.commit();
      broadcast('order:updated', {
        orderId: Number(orderId),
        action: 'CLAIM_REPLACEMENT_READY_REVERTED',
        claimPieceReady: false,
        timestamp: Date.now()
      });
      sendJson(response, 200, { ok: true, claimPieceReady: false, alreadyPending: false });
      return true;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  if (verifyDownpayment) {
    if (!requireRole(response, claims, 'admin')) return true;
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    if (!financeVaultExpiry(request, claims)) {
      sendJson(response, 403, { code: 'FINANCE_LOCKED', message: 'Desbloquea la bóveda de seguridad antes de verificar anticipos.' });
      return true;
    }
    const orderId = verifyDownpayment[1];
    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>('SELECT id,version,order_code,status,user_id,is_yard_sale,created_at FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE', [orderId]);
      if (!orders[0]) fail(404, 'Orden no encontrada');
      await connection.execute("UPDATE orders SET downpayment_verified=1,downpayment_verified_at=CURRENT_TIMESTAMP,downpayment_verified_by=?,status='Pagado',version=version+1 WHERE id=?",
        [Number(claims.sub), orderId]);
      await connection.execute('INSERT INTO status_orders (order_id,status,description,user_id) VALUES (?,?,?,?)',
        [orderId, 'Pagado', 'Anticipo verificado en banco por el Administrador', Number(claims.sub)]);
      await connection.execute("INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'DOWNPAYMENT_VERIFIED','order',?,?)",
        [Number(claims.sub), String(claims.sub), String(orderId), JSON.stringify({ orderCode: orders[0].order_code })]);
      await queueOrderSaleNotification(connection, orderId, Number(claims.sub));
      if (orders[0].user_id) {
        await recordDownpaymentCommission(connection as any, {
          orderId: Number(orderId),
          userId: Number(orders[0].user_id),
          isYardSale: Boolean(orders[0].is_yard_sale),
          createdAt: orders[0].created_at ? new Date(orders[0].created_at) : new Date(),
        });
      }
      await connection.commit();
      broadcast('order:updated', { orderId: Number(orderId), action: 'DOWNPAYMENT_VERIFIED', status: 'pagado', downpaymentVerified: true, timestamp: Date.now() });
      sendJson(response, 200, { ok: true, status: 'pagado', downpaymentVerified: true });
      return true;
    } catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
  }

  if (exemptDownpayment) {
    if (!requireRole(response, claims, 'admin')) return true;
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    if (!financeVaultExpiry(request, claims)) {
      sendJson(response, 403, { code: 'FINANCE_LOCKED', message: 'Desbloquea la bóveda de seguridad antes de exonerar anticipos.' });
      return true;
    }
    const orderId = exemptDownpayment[1];
    let parsedBody: any = {};
    try {
      parsedBody = (await readBody(request, 1024 * 1024)) || {};
    } catch {
      parsedBody = {};
    }
    const adminNotes = typeof parsedBody.notes === 'string' && parsedBody.notes.trim()
      ? parsedBody.notes.trim()
      : 'Anticipo exonerado por Administrador. Cobro del 100% acordado contra entrega al cliente.';

    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>(
        'SELECT id,version,order_code,status,down_payment FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE',
        [orderId]
      );
      if (!orders[0]) fail(404, 'Orden no encontrada');
      const currentOrder = orders[0];
      const currentStatus = statusFromDatabase(currentOrder.status);
      if (['entregado', 'cancelado', 'archivado', 'reembolsado'].includes(currentStatus)) {
        fail(409, `No se puede exonerar una orden en estado ${currentStatus}.`);
      }

      await connection.execute(
        "UPDATE orders SET downpayment_verified=1,downpayment_verified_at=CURRENT_TIMESTAMP,downpayment_verified_by=?,status='Pagado',version=version+1 WHERE id=?",
        [Number(claims.sub), orderId]
      );

      await connection.execute(
        'INSERT INTO status_orders (order_id,status,description,user_id) VALUES (?,?,?,?)',
        [orderId, 'Pagado', `Anticipo exonerado por Administrador: ${adminNotes}`, Number(claims.sub)]
      );

      const [actors] = await connection.query<RowDataPacket[]>('SELECT name FROM users WHERE id=?', [Number(claims.sub)]);
      const actorName = actors[0]?.name || 'Super Administrador';
      const today = workflowDate(new Date());
      const nextDue = addWorkingDays(today, 1);
      await connection.execute(
        `INSERT INTO order_workflow_events (
          order_id, task, outcome, actor_id, actor_name, notes, evidence,
          task_due_date, next_due_date, next_action, downpayment_details
        ) VALUES (?, 'ack', 'completed', ?, ?, ?, 'Exoneración autorizada por Administrador', ?, ?, ?, NULL)`,
        [
          orderId,
          Number(claims.sub),
          actorName,
          adminNotes,
          today,
          nextDue,
          'Buscar, desmontar y preparar la refacción en patio para entrega o retiro',
        ]
      );

      await connection.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'DOWNPAYMENT_EXEMPTED','order',?,?)",
        [Number(claims.sub), String(claims.sub), String(orderId), JSON.stringify({ orderCode: currentOrder.order_code, reason: adminNotes })]
      );

      await queueOrderSaleNotification(connection, orderId, Number(claims.sub));

      await connection.commit();
      broadcast('order:updated', {
        orderId: Number(orderId),
        action: 'DOWNPAYMENT_EXEMPTED',
        status: 'pagado',
        downpaymentVerified: true,
        timestamp: Date.now(),
      });
      sendJson(response, 200, { ok: true, status: 'pagado', downpaymentVerified: true, orderId: Number(orderId) });
      return true;
    } catch (error) {
      await connection.rollback();
      console.error('[ExemptDownpayment Error]:', error);
      const message = error instanceof Error ? error.message : 'No fue posible completar la solicitud';
      sendJson(response, 500, { message: `Error al exonerar anticipo: ${message}` });
      return true;
    } finally {
      connection.release();
    }
  }
  if (assignment) {
    if (!requireRole(response, claims, 'admin')) return true;
    if (request.method !== 'POST') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    const input = z.object({ version: z.number().int().positive(), advisorId: z.number().int().positive().nullable() }).strict().parse(await readBody(request));
    const connection = await database.getConnection();
    try {
      await connection.beginTransaction();
      const [orders] = await connection.query<RowDataPacket[]>('SELECT id,version,user_id FROM orders WHERE id=? AND deleted_at IS NULL FOR UPDATE', [assignment[1]]);
      const order = orders[0];
      if (!order) fail(404, 'Orden no encontrada');
      if (Number(order.version) !== input.version) fail(409, 'La orden cambió; actualiza antes de asignar el seguimiento.');
      if (input.advisorId !== null) {
        const [advisors] = await connection.query<RowDataPacket[]>("SELECT id FROM users WHERE id=? AND role='operator' AND active=1 AND deleted_at IS NULL", [input.advisorId]);
        if (!advisors.length) fail(400, 'Selecciona un asesor activo de call center.');
        await connection.execute(`INSERT INTO order_followup_assignments (order_id,advisor_id,assigned_by,assigned_at) VALUES (?,?,?,UTC_TIMESTAMP())
          ON DUPLICATE KEY UPDATE advisor_id=VALUES(advisor_id),assigned_by=VALUES(assigned_by),assigned_at=UTC_TIMESTAMP()`,
          [order.id, input.advisorId, Number(claims.sub)]);
      } else await connection.execute('DELETE FROM order_followup_assignments WHERE order_id=?', [order.id]);
      await connection.execute("INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'ORDER_FOLLOWUP_ASSIGNED','order',?,?)",
        [Number(claims.sub), String(claims.sub), String(order.id), JSON.stringify({ advisorId: input.advisorId, sellerId: order.user_id })]);
      await connection.execute('UPDATE orders SET version=version+1 WHERE id=?', [order.id]);
      await connection.commit();
      broadcast('order:updated', { orderId: Number(order.id), action: 'FOLLOWUP_ASSIGNED', timestamp: Date.now() });
      sendJson(response, 200, { ok: true, version: input.version + 1 });
      return true;
    } catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
  }
  if (pbxContext) {
    if (request.method !== 'GET') { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
    const [orders] = await database.query<RowDataPacket[]>(
      `SELECT o.id, o.order_code, o.customer_id, o.contact_phone, c.phone AS customer_phone, c.whatsapp AS customer_whatsapp
       FROM orders o LEFT JOIN customers c ON c.id=o.customer_id
       WHERE o.id=? AND o.deleted_at IS NULL LIMIT 1`, [pbxContext[1]],
    );
    if (!orders.length) fail(404, 'Orden no encontrada');
    let context = emptyPbxContext();
    try {
      context = await loadOrderPbxContext(database, orders[0]);
    } catch (error) {
      console.warn('[Workflow] Contexto PBX no disponible:', error);
    }
    sendJson(response, 200, context);
    return true;
  }
  if (request.method === 'GET') {
    const queueUrl = new URL(request.url || '/', 'http://localhost');
    const isSupervisor = claims.role === 'admin' || claims.role === 'marketing';
    const requestedOperatorId = isSupervisor ? Number(queueUrl.searchParams.get('operatorId')) || null : null;
    const params: (string | number)[] = [];
    let where = 'o.deleted_at IS NULL';
    if (match) { where += ' AND o.id=?'; params.push(match[1]); }
    else { where += " AND o.created_at>='2026-10-21 04:00:00'"; }
    if (!isSupervisor) {
      const numericSub = Number(claims.sub);
      if (!Number.isFinite(numericSub) || numericSub <= 0) {
        where += ' AND 1=0';
      } else {
        where += ' AND (o.user_id=? OR (COALESCE(o.delivered_at,' + deliveredHistoryDateSql + ') IS NOT NULL AND f.advisor_id=?) OR (o.id IN (SELECT c.order_id FROM claims c WHERE c.assigned_user_id=? AND c.deleted_at IS NULL AND c.status IN (\'Pending\',\'In Process\'))))';
        params.push(numericSub, numericSub, numericSub);
      }
    }
    const [rows] = await database.query<RowDataPacket[]>(
      `SELECT o.*, u.name AS advisor,u.role AS advisor_role,f.advisor_id AS followup_user_id,fu.name AS followup_advisor,c.first_name,c.last_name,c.language AS customer_crm_language,c.phone AS customer_phone,c.whatsapp AS customer_whatsapp, ${incidentDateSql}, ${confirmationPolicySql}, ${deliveryHistorySql}, ${match ? quoteCreatorSql : 'NULL AS quote_created_by'} FROM orders o LEFT JOIN users u ON u.id=o.user_id LEFT JOIN customers c ON c.id=o.customer_id LEFT JOIN order_followup_assignments f ON f.order_id=o.id LEFT JOIN users fu ON fu.id=f.advisor_id WHERE ${where}`, params,
    );
    if (match && !rows.length) fail(404, 'Orden no encontrada o no asignada a este operador.');
    const ids = rows.map(row => row.id);
    const [eventRows] = ids.length ? await database.query<RowDataPacket[]>(
      'SELECT * FROM order_workflow_events WHERE order_id IN (?) ORDER BY id', [ids],
    ) : [[]];
    const today = workflowDate(new Date());
    const tasks: WorkflowTask[] = [];
    const eventsByOrder = new Map<string, WorkflowEvent[]>();
    const queueOrderIds = rows.map(row => String(row.id));
    const operators = new Map<number | null, { userId: number | null; name: string; completed: number; onTime: number; attempts: number; overdue: number; escalated: number; blocked: number; unassigned: number; penaltyPoints: number; overdueFollowups: number }>();
    const operatorSummary = (userId: number | null, name: string) => {
      let summary = operators.get(userId);
      if (!summary) {
        summary = { userId, name, completed: 0, onTime: 0, attempts: 0, overdue: 0, escalated: 0, blocked: 0, unassigned: 0, penaltyPoints: 0, overdueFollowups: 0 };
        operators.set(userId, summary);
      }
      return summary;
    };
    for (const row of rows) {
      const order = workflowOrderFromRow(row);
      const events = eventRows.filter(event => Number(event.order_id) === Number(row.id)).map(workflowEventFromRow);
      if (!match) eventsByOrder.set(String(row.id), events);
      const pending = workflowTasks(order, events, today).filter(task => {
        if (match) return true;
        const assigneeId = workflowTaskAssignee(order, task.task).userId;
        // "Mi trabajo de hoy": solo Post-entrega (activas/vencidas), Pieza lista, Listo para entregar/enviar y Reclamos
        const isAllowedQueue =
          task.task.startsWith('post_')
          || Boolean(order.yardPieceReady)
          || order.status === 'listo_retiro'
          || order.status === 'listo_despacho'
          || task.task === 'incident';
        if (!isAllowedQueue) return false;
        if (requestedOperatorId) return assigneeId === requestedOperatorId;
        if (isSupervisor) return true;
        return assigneeId === Number(claims.sub);
      });
      if (match) {
        const [contacts] = await database.query<RowDataPacket[]>('SELECT id,operator_name,notes,created_at FROM order_delivery_followups WHERE order_id=? ORDER BY id DESC', [order.id]);
        sendJson(response, 200, { order, required: workflowRequired(order.createdAt), events, tasks: pending,
          contacts: contacts.map(contact => ({ id: String(contact.id), actor: contact.operator_name, notes: contact.notes, createdAt: new Date(contact.created_at).toISOString() })) });
        return true;
      }
      tasks.push(...pending);
      const assignee = workflowTaskAssignee(order, pending[0]?.task || (order.deliveredAt ? 'post_3' : 'prepare'));
      const summary = operatorSummary(assignee.userId, assignee.name);
      for (let i = 0; i < events.length; i++) {
        const event = events[i];
        const actorSummary = operatorSummary(event.actorId, event.actorName);
        if (event.outcome === 'completed') {
          actorSummary.completed++;
          if (event.taskDueDate && event.taskDueDate >= workflowDate(event.createdAt)) actorSummary.onTime++;
        } else if (event.outcome === 'no_response') actorSummary.attempts++;
      }
      summary.overdue += pending.filter(task => task.overdue && task.bucket !== 'blocked').length;
      summary.escalated += pending.filter(task => task.escalated).length;
      summary.blocked += pending.filter(task => task.bucket === 'blocked').length;
      summary.unassigned += assignee.userId === null ? pending.length : 0;
      for (const t of pending) {
        if (t.task.startsWith('post_') && t.overdue) {
          summary.overdueFollowups++;
          summary.penaltyPoints += (t.penaltyPoints || 0);
        }
      }
    }
    const lastRecords = new Map<string, WorkflowLastRecord>();
    for (const [orderId, events] of eventsByOrder) {
      const lastEvent = events[events.length - 1];
      if (!lastEvent) continue;
      const result = lastEvent.contactResult || lastEvent.partStatus || lastEvent.outcome;
      lastRecords.set(orderId, {
        at: lastEvent.createdAt,
        actor: lastEvent.actorName || 'Operador',
        result: String(result),
        notes: lastEvent.notes || undefined,
        task: lastEvent.task,
      });
    }
    let notesByOrder = new Map<string, WorkflowLastRecord>();
    let pbxByOrder = new Map<string, WorkflowPbxContext>();
    try {
      notesByOrder = await loadQueueLastNotes(database, queueOrderIds);
    } catch (error) {
      console.warn('[Workflow] Últimas notas no disponibles en cola:', error);
    }
    try {
      pbxByOrder = await loadQueuePbxContexts(database, rows);
    } catch (error) {
      console.warn('[Workflow] Contexto PBX no disponible en cola:', error);
    }
    for (const task of tasks) {
      const orderId = String(task.order.id);
      const eventRecord = lastRecords.get(orderId);
      const noteRecord = notesByOrder.get(orderId);
      task.lastRecord = eventRecord && noteRecord
        ? (Date.parse(noteRecord.at) >= Date.parse(eventRecord.at) ? noteRecord : eventRecord)
        : (noteRecord || eventRecord || null);
      task.pbxContext = pbxByOrder.get(orderId) || null;
    }
    const rank = { overdue: 0, today: 1, blocked: 2, waiting: 3, upcoming: 4 };
    tasks.sort((a, b) => Number(b.escalated) - Number(a.escalated) || rank[a.bucket] - rank[b.bucket] || a.dueDate.localeCompare(b.dueDate));
    const [advisors] = isSupervisor
      ? await database.query<RowDataPacket[]>("SELECT id,name FROM users WHERE role='operator' AND active=1 AND deleted_at IS NULL ORDER BY name,id") : [[]];
    sendJson(response, 200, { tasks, today, operators: isSupervisor ? [...operators.values()] : [],
      followupAdvisors: advisors.map(advisor => ({ id: Number(advisor.id), name: advisor.name })) });
    return true;
  }
  if (request.method !== 'POST' || !match) { sendJson(response, 405, { message: 'Método no permitido' }); return true; }
  const requestAction = workflowActionSchema.parse(await readBody(request));
  if (requestAction.exemptDownpayment && !financeVaultExpiry(request, claims)) {
    sendJson(response, 403, { code: 'FINANCE_LOCKED', message: 'Desbloquea la bóveda de seguridad antes de exonerar anticipos.' });
    return true;
  }
  const connection = await database.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT o.*,o.scheduled_pickup_date AS previous_scheduled_pickup_date,o.scheduled_pickup_time AS previous_scheduled_pickup_time,u.name AS advisor,u.role AS advisor_role,f.advisor_id AS followup_user_id,fu.name AS followup_advisor,c.first_name,c.last_name,c.phone AS customer_phone,c.language AS customer_crm_language,${incidentDateSql},${confirmationPolicySql},${deliveryHistorySql}
       FROM orders o LEFT JOIN users u ON u.id=o.user_id LEFT JOIN customers c ON c.id=o.customer_id LEFT JOIN order_followup_assignments f ON f.order_id=o.id LEFT JOIN users fu ON fu.id=f.advisor_id
       WHERE o.id=? AND o.deleted_at IS NULL FOR UPDATE`, [match[1]],
    );
    if (!rows.length) fail(404, 'Orden no encontrada');
    let previous = rows[0];
    const original = workflowOrderFromRow(previous);
    assertWorkflowAssignee(original, claims, requestAction.task);
    if (original.version !== requestAction.version) fail(409, 'La orden cambió; recarga antes de registrar la gestión.');
    if (requestAction.deliveryPhotos !== undefined) {
      if (!original.customerName) fail(409, 'La orden requiere el nombre del cliente para registrar la entrega.');
      requestAction.notes = `Recibe la pieza: ${original.customerName}`;
      requestAction.evidence = JSON.stringify(requestAction.deliveryPhotos);
    }
    if (requestAction.task === 'delivery' && requestAction.settlement?.payments.some(payment => !isBalancePaymentMethod(payment.method))) {
      fail(409, 'El saldo de entrega se paga únicamente en efectivo, Cash App o Zelle.');
    }
    if (requestAction.completion && (original.deliveredAt || original.status === 'entregado')) fail(409, 'La entrega ya está registrada.');
    if (requestAction.settlement) previous = await applyOrderSettlement(connection, previous, requestAction.settlement, claims);
    const events = await loadWorkflowEvents(connection, original.id);
    const actions: WorkflowAction[] = [];
    if (requestAction.completion) {
      const completed = completedWorkflowStages(events, original);
      if (completed.includes('ack') && requestAction.completion.downpayment) fail(409, 'La confirmación ya está verificada; no vuelvas a documentar el abono.');
      if (completed.includes('prepare') && requestAction.completion.preparation) fail(409, 'Preparación y cita ya están verificadas.');
      if (!completed.includes('ack')) {
        const paidNow = !original.paid && previous.down_payment;
        const downpayment = paidNow ? downpaymentSchema.parse(requestAction.settlement!.payments.map(payment => ({
          amount: payment.amount, method: payment.method, receivedBy: payment.receivedBy, receipt: payment.receipt || null,
        }))) : requestAction.completion.downpayment;
        if (paidNow && requestAction.completion.downpayment) fail(409, 'No hay abono anterior; la confirmación usa únicamente los pagos recibidos ahora.');
        actions.push({ task: 'ack', outcome: 'completed', notes: requestAction.notes, evidence: requestAction.evidence,
          confirmed: requestAction.confirmed, downpayment });
      }
      if (!completed.includes('prepare')) actions.push({
        task: 'prepare', outcome: 'completed', notes: '', preparation: requestAction.completion.preparation,
      });
    }
    actions.push(requestAction);
    let eventId = '';
    for (const action of actions) {
      const order = workflowOrderFromRow(previous);
      if (action.exemptDownpayment && claims.role !== 'admin') {
        fail(403, 'Solo el Administrador puede exonerar el anticipo.');
      }
      const validationOrder = action.task === 'ack' && original.paid > 0 ? { ...order, paid: original.paid } : order;
      try { validateWorkflowAction(validationOrder, events, action); }
      catch (error) { fail(409, error instanceof Error ? error.message : 'Gestión inválida'); }
      const images = [
        ...(action.downpayment?.flatMap(payment => payment.receipt ? [payment.receipt] : []) || []),
        ...(action.notificationScreenshots || []),
        ...(action.preparation?.screenshots || []),
        ...(action.deliveryPhotos || []),
        ...(action.communication?.screenshots || []),
      ];
      await assertPaymentImages(connection, order.id, images, claims);
      if (action.communication?.audio?.length) await assertUploadedOrderAudio(connection, order.id, action.communication.audio, claims);
      const [actors] = await connection.query<RowDataPacket[]>('SELECT name FROM users WHERE id=?', [Number(claims.sub)]);
      if (!actors.length) fail(403, 'Operador autenticado no encontrado');
      const actorName = actors[0].name;
      if (action.task === 'delivery' && action.outcome === 'completed' && order.status !== 'entregado') {
        await completeOrderDelivery(connection, previous, claims, 'Entrega verificada con evidencia');
      }
      let nextStatus: string | null = null;
      if (action.outcome === 'completed' && !order.deliveredAt) {
        if (action.task === 'ack' && ['cotizacion', 'espera_confirmacion', 'pagado'].includes(order.status)) {
          if (action.exemptDownpayment) {
            nextStatus = statusToDatabase.pagado;
            await connection.execute("UPDATE orders SET downpayment_verified=1,downpayment_verified_at=CURRENT_TIMESTAMP,downpayment_verified_by=? WHERE id=?",
              [Number(claims.sub), order.id]);
          } else if (action.downpayment?.length) {
            const hasP2P = action.downpayment.some(p => ['zelle', 'cashapp'].includes(p.method));
            if (hasP2P && claims.role !== 'admin' && !order.downpaymentVerified) {
              nextStatus = statusToDatabase.espera_confirmacion;
            } else {
              nextStatus = statusToDatabase.pagado;
              if (ackNotificationRequired(order.createdAt)) {
                await connection.execute("UPDATE orders SET downpayment_verified=1,downpayment_verified_at=COALESCE(downpayment_verified_at,CURRENT_TIMESTAMP),downpayment_verified_by=COALESCE(downpayment_verified_by,?) WHERE id=?",
                  [Number(claims.sub), order.id]);
              }
            }
          }
        }
        if (action.task === 'prepare' && action.preparation && action.preparation.appointmentStatus !== 'pending_confirmation') nextStatus = action.preparation.deliveryType === 'envio_domicilio' ? statusToDatabase.listo_despacho : statusToDatabase.listo_retiro;
      }
      if (action.preparation) {
        const preparation = action.preparation;
        const newStyleAppointment = Boolean(preparation.appointmentStatus || preparation.appointmentTime);
        if (newStyleAppointment) {
          const appointmentStatus = preparation.appointmentStatus || 'confirmed';
          const confirmed = appointmentStatus === 'confirmed';
          const appointmentDate = preparation.appointmentDate || null;
          const appointmentTime = preparation.appointmentTime || null;
          const changeReason = preparation.customerNotes?.trim() || null;
          const shipping = preparation.deliveryType === 'envio_domicilio';
          if (confirmed) {
            await connection.execute(
              `UPDATE orders SET preparation_details=?,shipping_toggle=?,shipping_address=IF(?, ?, shipping_address),
                 scheduled_pickup_at=NULL,scheduled_pickup_date=?,scheduled_pickup_time=?,appointment_status=?,
                 appointment_confirmed_at=CURRENT_TIMESTAMP,appointment_confirmed_by=?,appointment_change_reason=? WHERE id=?`,
              [JSON.stringify(preparation), shipping, shipping, preparation.address,
                appointmentDate, appointmentTime, appointmentStatus, Number(claims.sub), changeReason, order.id],
            );
          } else {
            await connection.execute(
              `UPDATE orders SET preparation_details=?,shipping_toggle=?,shipping_address=IF(?, ?, shipping_address),
                 scheduled_pickup_at=NULL,scheduled_pickup_date=?,scheduled_pickup_time=?,appointment_status=?,
                 appointment_confirmed_at=NULL,appointment_confirmed_by=NULL,appointment_change_reason=? WHERE id=?`,
              [JSON.stringify(preparation), shipping, shipping, preparation.address,
                appointmentDate, appointmentTime, appointmentStatus, changeReason, order.id],
            );
          }
          const previousDate = dbDateText(previous.scheduled_pickup_date)
            ?? dbDateText(previous.previous_scheduled_pickup_date)
            ?? dbDateText(previous.scheduled_pickup_at);
          const previousTime = normalizeTimeText(previous.scheduled_pickup_time as string | null)
            ?? normalizeTimeText(previous.previous_scheduled_pickup_time as string | null)
            ?? normalizeTimeText(previous.scheduled_pickup_at instanceof Date
              ? previous.scheduled_pickup_at.toISOString().slice(11, 19)
              : typeof previous.scheduled_pickup_at === 'string'
                ? previous.scheduled_pickup_at.match(/[ T](\d{2}:\d{2}(?::\d{2})?)/)?.[1] ?? null
                : null);
          await connection.execute(
            `INSERT INTO order_schedule_history
              (order_id,kind,previous_from,new_from,previous_date,new_date,previous_time,new_time,modality,reason,source,actor_id,actor_name)
             VALUES (?,?,?,?,?,?,?,?,?,?,'workflow',?,?)`,
            [order.id, appointmentStatus, null, null, previousDate, appointmentDate, previousTime, appointmentTime,
              preparation.deliveryType, changeReason, Number(claims.sub), actorName],
          );
          previous = {
            ...previous,
            preparation_details: JSON.stringify(preparation),
            shipping_toggle: shipping,
            shipping_address: shipping ? preparation.address : previous.shipping_address,
            scheduled_pickup_at: null,
            scheduled_pickup_date: appointmentDate,
            scheduled_pickup_time: appointmentTime,
            appointment_status: appointmentStatus,
          } as RowDataPacket;
        } else {
          await connection.execute(
            'UPDATE orders SET preparation_details=?,shipping_toggle=?,shipping_address=IF(?, ?, shipping_address),scheduled_pickup_at=? WHERE id=?',
            [JSON.stringify(preparation), preparation.deliveryType === 'envio_domicilio',
            preparation.deliveryType === 'envio_domicilio', preparation.address,
            `${preparation.dateFrom} 16:00:00`, order.id],
          );
          previous = {
            ...previous, preparation_details: JSON.stringify(preparation),
            shipping_toggle: preparation.deliveryType === 'envio_domicilio',
            shipping_address: preparation.deliveryType === 'envio_domicilio' ? preparation.address : previous.shipping_address,
            scheduled_pickup_at: `${preparation.dateFrom} 16:00:00`
          } as RowDataPacket;
        }
      }
      if (nextStatus && nextStatus !== previous.status) {
        await connection.execute('UPDATE orders SET status=? WHERE id=?', [nextStatus, order.id]);
        await connection.execute('INSERT INTO status_orders (order_id,status,description,user_id) VALUES (?,?,?,?)',
          [order.id, nextStatus, `Cambio automático por flujo verificado: ${action.task}`, Number(claims.sub)]);
        if (statusFromDatabase(nextStatus) === 'pagado') {
          await queueOrderSaleNotification(connection, order.id, Number(claims.sub));
        }
        previous = { ...previous, status: nextStatus } as RowDataPacket;
      }
      const [insert] = await connection.execute<ResultSetHeader>(
        `INSERT INTO order_workflow_events (order_id,task,outcome,actor_id,actor_name,notes,evidence,task_due_date,next_due_date,next_action,blocked_by,scheduled_at,contact_result,part_status,downpayment_details,preparation_details)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [order.id, action.task, action.outcome, Number(claims.sub), actorName,
        action.exemptDownpayment ? (action.notes || 'Anticipo exonerado por Administrador. Cobro del 100% acordado contra entrega al cliente.')
          : action.downpayment && action.notificationScreenshots?.length ? 'Downpayment documentado y capture de notificación al cliente registrado.'
          : action.downpayment ? 'Downpayment existente documentado; no se agregó dinero al acumulado.'
          : action.notificationScreenshots?.length ? 'Capture de notificación al cliente registrado; etapa de Confirmación completada.'
          : action.preparation ? action.preparation.channel === 'in_person' ? 'Preparación verificada con el cliente presente para entrega inmediata en yarda; sin llamada ni cita futura.' : 'Preparación y cita verificadas con el cliente; sin registrar cobros ni recepción del core.' : action.notes,
        action.notificationScreenshots?.length ? JSON.stringify({ format: 'ack-notification-v1', screenshots: action.notificationScreenshots })
          : action.downpayment ? '' : action.communication ? encodeCommunicationEvidence(action.evidence || '', action.communication)
          : action.evidence || '', workflowTasks(order, events)[0]?.objectiveDueDate || null,
        action.nextDueDate || null, action.nextAction || null, action.blockedBy || null,
        action.outcome === 'completed' ? toMysqlDateTime(action.scheduledAt) : null,
        action.preparation ? action.preparation.channel === 'in_person' ? null : action.preparation.channel === 'sms' ? 'sms_replied' : 'answered' : action.contactResult || null,
        action.partStatus || null, action.downpayment ? JSON.stringify(action.downpayment) : null,
        action.preparation ? JSON.stringify(action.preparation) : null],
      );
      eventId = String(insert.insertId);
      if (action.task.startsWith('post_') && action.communication && hasContactResponse(action.contactResult)) {
        const evidenceRows = action.communication.channel === 'call'
          ? (action.communication.audioUnavailable
              ? (action.communication.screenshots || []).map(file => ({ kind: 'call_screenshot' as const, channel: 'call' as const, file }))
              : (action.communication.audio || []).map(file => ({ kind: 'call_audio' as const, channel: 'call' as const, file })))
          : (action.communication.screenshots || []).map(file => ({ kind: 'message_screenshot' as const, channel: action.communication!.channel, file }));
        for (const evidence of evidenceRows) {
          await connection.execute(
            `INSERT INTO followup_evidence (order_id,task,event_id,channel,kind,file_url,status,uploaded_by)
             VALUES (?,?,?,?,?,?,'pending',?)`,
            [order.id, action.task, insert.insertId, evidence.channel, evidence.kind, evidence.file, Number(claims.sub)],
          );
        }
      }
      if (action.task.startsWith('post_') && action.outcome === 'completed' && action.partStatus === 'installed_ok') {
        await connection.execute(
          `UPDATE orders SET followup_closed_at=COALESCE(followup_closed_at,CURRENT_TIMESTAMP),
             followup_closed_by=COALESCE(followup_closed_by,?),followup_closed_reason=COALESCE(followup_closed_reason,'installed_ok')
           WHERE id=?`,
          [Number(claims.sub), order.id],
        );
        await connection.execute(
          `UPDATE order_penalties
              SET status='void',
                  notes=COALESCE(notes, 'Seguimiento cerrado: pieza instalada y funcionando correctamente')
            WHERE order_id=? AND source='post_delivery' AND status='pending'`,
          [order.id],
        );
      }
      events.push({
        ...action, id: eventId, actorId: Number(claims.sub), actorName, createdAt: new Date().toISOString(),
        evidence: action.evidence || '', nextDueDate: action.nextDueDate || null, nextAction: action.nextAction || null,
        blockedBy: action.blockedBy || null, scheduledAt: action.scheduledAt || null,
        contactResult: action.contactResult || null, partStatus: action.partStatus || null
      });
      if (action.task.startsWith('post_')) {
        const [previousContacts] = await connection.query<RowDataPacket[]>(
          'SELECT part_status FROM order_delivery_followups WHERE order_id=? ORDER BY id DESC LIMIT 1', [order.id]);
        await connection.execute(
          `INSERT INTO order_delivery_followups (order_id,operator_name,contact_channel,call_result,part_status,warranty_warning_given,promised_install_date,notes)
         VALUES (?,?,?,?,?,?,?,?)`,
          [order.id, actorName, action.communication?.channel || (action.contactResult?.startsWith('sms') ? 'sms' : 'call'),
          action.contactResult || 'no_answer', action.partStatus || previousContacts[0]?.part_status || 'not_installed', Number(action.communication?.warrantyWarningGiven || false),
          action.scheduledAt ? workflowDate(action.scheduledAt) : null, action.notes],
        );
        try {
          await connection.execute('SAVEPOINT call_register_mirror');
          await connection.execute(
            `INSERT INTO call_register (order_id,caller_name,caller_phone,attended_by,conversation_summary,whatsapp_dispatched)
           VALUES (?,?,?,?,?,0)`,
            [order.id, [previous.first_name, previous.last_name].filter(Boolean).join(' ') || 'Cliente', previous.customer_phone || '',
              actorName, `[FLUJO ${action.task} · ${action.contactResult || 'no_answer'}] ${action.notes}`],
          );
          await connection.execute('RELEASE SAVEPOINT call_register_mirror');
        } catch (mirrorError) {
          await connection.execute('ROLLBACK TO SAVEPOINT call_register_mirror').catch(() => {});
          console.warn('[Workflow] No se pudo espejar llamada en call_register:', mirrorError);
          try {
            await connection.execute(
              `INSERT INTO call_register (order_id,phone,contact_name,description,whatsapp_dispatched)
             VALUES (?,?,?,?,0)`,
              [order.id, String(previous.customer_phone || '').slice(0, 20),
                ([previous.first_name, previous.last_name].filter(Boolean).join(' ') || 'Cliente').slice(0, 100),
                `[FLUJO ${action.task} · ${action.contactResult || 'no_answer'}] ${action.notes}`],
            );
          } catch {
            // Secondary call_register mirror is non-critical; canonical records live in order_workflow_events & order_delivery_followups.
          }
        }
      }
      await connection.execute(
        "INSERT INTO audit_logs (user_id,username,action,resource_type,resource_id,details) VALUES (?,?,'ORDER_WORKFLOW_RECORDED','order',?,?)",
        [Number(claims.sub), actorName, order.id, JSON.stringify({ eventId: insert.insertId, ...action })],
      );
    }
    const ackIncomplete = requestAction.task === 'ack' && ackNotificationRequired(original.createdAt) && !requestAction.notificationScreenshots?.length;
    const pendingPrepare = requestAction.task === 'prepare' && requestAction.preparation?.appointmentStatus === 'pending_confirmation';
    const stageIndex = ackIncomplete || pendingPrepare ? -1 : ['quote', 'ack', 'prepare', 'delivery'].indexOf(requestAction.task);
    await connection.execute(
      'UPDATE orders SET version=version+1,workflow_step=IF(? >= 0,?,workflow_step) WHERE id=?',
      [requestAction.outcome === 'completed' ? stageIndex : -1, Math.min(4, stageIndex + 2), original.id],
    );
    if ((requestAction.task === 'prepare' && requestAction.outcome === 'completed' || Boolean(requestAction.preparation)) && Boolean(previous.yard_piece_ready)) {
      await performYardImagesCleanup(connection, Number(original.id), previous.yard_compatibility, original.code, claims);
    }
    await connection.commit();
    broadcast('order:updated', { orderId: Number(original.id), action: 'WORKFLOW_RECORDED', timestamp: Date.now() });
    const hasP2P = requestAction.downpayment?.some(p => ['zelle', 'cashapp'].includes(p.method));
    if (requestAction.task === 'ack' && hasP2P && claims.role !== 'admin') {
      try {
        const [admins] = await database.query<RowDataPacket[]>(
          "SELECT phone FROM users WHERE role = 'admin' AND phone IS NOT NULL AND phone != ''"
        );
        const adminPhones = admins.map(a => a.phone).filter(Boolean);
        if (!adminPhones.length) {
          adminPhones.push('+584127307933');
        }
        const zelleLines = requestAction.downpayment?.filter(p => ['zelle', 'cashapp'].includes(p.method)) || [];
        const desc = zelleLines.map(p => `• ${p.method.toUpperCase()}: $${p.amount.toFixed(2)} (Remitente: ${p.senderName || 'No indicado'})`).join('\n');
        const msg = `🚨 *ANTICIPO POR VERIFICAR EN BANCO*\n━━━━━━━━━━━━━━━━━━━━━━━━━\n📦 *Orden:* ${original.code}\n👤 *Cliente:* ${original.customerName || 'Cliente'}\n💳 *Método:* Zelle / Cash App\n${desc}\n━━━━━━━━━━━━━━━━━━━━━━━━━\n👉 Ingresa a la orden en Radar y presiona "Aprobar Anticipo (Banco)" para pasar a Pagado.`;
        for (const phone of adminPhones) {
          void wasender.sendText({ to: phone, text: msg });
        }
      } catch (err) {
        console.error('[Workflow] Error notificando WhatsApp al admin:', err);
      }
    }
    sendJson(response, 201, { ok: true, version: original.version + 1, eventId });
    return true;
  } catch (error) { await connection.rollback(); throw error; }
  finally { connection.release(); }
}
