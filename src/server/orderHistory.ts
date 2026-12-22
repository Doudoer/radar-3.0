import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { requireRole, type Claims } from './auth';
import { sendJson } from './http';
import type { OrderHistoryEvent, OrderHistoryResponse } from '../types';

export type QueryExecutor = Pick<Pool, 'query'> | Pick<PoolConnection, 'query'>;

const MYSQL_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

const CLAIM_STATUS_LABELS: Record<string, string> = {
  Pending: 'Pendiente',
  'In Process': 'En proceso',
  Resolved: 'Resuelto',
  Denied: 'Rechazado',
};

const parseJsonObject = (value: unknown): Record<string, unknown> => {
  if (typeof value === 'string') {
    if (!value.trim()) return {};
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
};

const asOptionalString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

const asFiniteNumber = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export const normalizeHistoryDate = (value: unknown): string | undefined => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const isoCandidate = MYSQL_DATETIME_PATTERN.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const parsed = Date.parse(isoCandidate);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
};

const parseCancelReason = (description: string): string | undefined => {
  const match = description.match(/Motivo:\s*([\s\S]+?)(?:\.\s*(?:Devolución automática de|Sin cobros pendientes)|$)/i);
  return asOptionalString(match?.[1]?.replace(/\.$/, ''));
};

const parseCancelRefundDetail = (description: string): string | undefined => {
  const match = description.match(/(Devolución automática[\s\S]+|Sin cobros pendientes[\s\S]*)$/i);
  return asOptionalString(match?.[1]);
};

const parseYardUnavailableReason = (description: string): string | undefined => {
  const match = description.match(/Motivo:\s*([\s\S]+)$/i);
  return asOptionalString(match?.[1]);
};

export const loadOrderHistory = async (
  executor: QueryExecutor,
  orderId: number,
): Promise<OrderHistoryResponse | null> => {
  const [orderRows] = await executor.query<RowDataPacket[]>(
    'SELECT id, workflow_data FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1',
    [orderId],
  );
  const orderRow = orderRows[0];
  if (!orderRow) return null;

  const [statusRows] = await executor.query<RowDataPacket[]>(
    `SELECT so.id, so.status, so.description, so.created_at, so.user_id, u.name AS user_name
     FROM status_orders so
     LEFT JOIN users u ON u.id = so.user_id
     WHERE so.order_id = ?
     ORDER BY so.created_at ASC, so.id ASC`,
    [orderId],
  );

  const [auditRows] = await executor.query<RowDataPacket[]>(
    `SELECT a.id, a.action, a.details, a.created_at, a.user_id,
            COALESCE(NULLIF(u.name, ''), NULLIF(a.username, '')) AS actor_name
     FROM audit_logs a
     LEFT JOIN users u ON u.id = a.user_id
     WHERE a.resource_type = 'order' AND a.resource_id = ?
       AND a.action IN ('ORDER_CANCELLED_ADMIN', 'YARD_PIECE_UNAVAILABLE', 'YARD_PIECE_READY_OWNER_AUTHORIZED')
     ORDER BY a.created_at DESC, a.id DESC`,
    [String(orderId)],
  );

  const [claimRows] = await executor.query<RowDataPacket[]>(
    `SELECT id, description, status, created_at
     FROM claims
     WHERE order_id = ? AND deleted_at IS NULL
     ORDER BY created_at ASC, id ASC`,
    [orderId],
  );

  const [refundRows] = await executor.query<RowDataPacket[]>(
    `SELECT r.id, r.amount, r.payment_method, r.reason, r.completed_at, r.created_at, r.updated_at,
            u.name AS completed_by_name
     FROM refund_requests r
     LEFT JOIN users u ON u.id = r.completed_by
     WHERE r.order_id = ? AND r.deleted_at IS NULL AND r.status = 'completed'
     ORDER BY COALESCE(r.completed_at, r.updated_at, r.created_at) ASC, r.id ASC`,
    [orderId],
  );

  const events: OrderHistoryEvent[] = [];
  const workflowData = parseJsonObject(orderRow.workflow_data);

  const yardAudit = auditRows.find((row) => row.action === 'YARD_PIECE_UNAVAILABLE');
  const yardStatus = [...statusRows].reverse().find((row) =>
    /pieza\s+no\s+disponible\s+en\s+patio/i.test(String(row.description || '')),
  );
  const yardUnavailable = Boolean(workflowData.yardPieceUnavailable) || Boolean(yardStatus) || Boolean(yardAudit);
  if (yardUnavailable) {
    const yardDetails = parseJsonObject(yardAudit?.details);
    const occurredAt = normalizeHistoryDate(workflowData.yardPieceUnavailableAt)
      || normalizeHistoryDate(yardStatus?.created_at)
      || normalizeHistoryDate(yardAudit?.created_at);
    if (occurredAt) {
      const actorId = asFiniteNumber(workflowData.yardPieceUnavailableBy);
      const reason = asOptionalString(workflowData.yardPieceUnavailableReason)
        || asOptionalString(yardDetails.reason)
        || parseYardUnavailableReason(String(yardStatus?.description || ''));
      const actorName = asOptionalString(yardStatus?.user_name)
        || asOptionalString(yardAudit?.actor_name)
        || (actorId && actorId > 0 ? `Usuario #${actorId}` : undefined);
      events.push({
        id: yardStatus ? `yard-unavailable:${yardStatus.id}` : yardAudit ? `yard-unavailable:audit:${yardAudit.id}` : 'yard-unavailable',
        type: 'yard_unavailable',
        title: 'Pieza marcada como no disponible en patio',
        occurredAt,
        actorName,
        reason,
        detail: 'Búsqueda en subasta activada.',
      });
    }
  }

  const cancelAudit = auditRows.find((row) => row.action === 'ORDER_CANCELLED_ADMIN');
  const cancelStatus = [...statusRows].reverse().find((row) => {
    const description = String(row.description || '').trim();
    return String(row.status || '').trim().toLowerCase() === 'cancelado'
      && !/^Orden actualizada desde RADAR 3\.0$/i.test(description);
  });
  if (cancelAudit || cancelStatus) {
    const cancelDetails = parseJsonObject(cancelAudit?.details);
    const occurredAt = normalizeHistoryDate(cancelAudit?.created_at)
      || normalizeHistoryDate(cancelStatus?.created_at);
    if (occurredAt) {
      const cancelDescription = String(cancelStatus?.description || '');
      const reason = asOptionalString(cancelDetails.reason) || parseCancelReason(cancelDescription);
      const actorName = asOptionalString(cancelAudit?.actor_name) || asOptionalString(cancelStatus?.user_name);
      const netPaidRefunded = asFiniteNumber(cancelDetails.netPaidRefunded);
      const paymentMethod = asOptionalString(cancelDetails.paymentMethod);
      let detail: string | undefined;
      if (netPaidRefunded !== undefined) {
        detail = netPaidRefunded > 0
          ? `Devolución automática de $${netPaidRefunded.toFixed(2)} procesada${paymentMethod ? ` (${paymentMethod})` : ''}.`
          : 'Sin cobros pendientes por devolver.';
      } else {
        detail = parseCancelRefundDetail(cancelDescription);
      }
      events.push({
        id: cancelAudit ? `cancel:audit:${cancelAudit.id}` : `cancel:status:${cancelStatus?.id}`,
        type: 'order_cancelled',
        title: 'Orden cancelada',
        occurredAt,
        actorName,
        reason,
        detail,
      });
    }
  }

  for (const row of auditRows.filter((audit) => audit.action === 'YARD_PIECE_READY_OWNER_AUTHORIZED')) {
    const occurredAt = normalizeHistoryDate(row.created_at);
    if (!occurredAt) continue;
    const details = parseJsonObject(row.details);
    const ownerName = asOptionalString(details.ownerName) || 'José Rodríguez';
    const photosCount = asFiniteNumber(details.photosCount) || 0;
    events.push({
      id: `yard-ready-admin:audit:${row.id}`,
      type: 'yard_ready_admin',
      title: 'Pieza marcada lista en yarda por administración',
      occurredAt,
      actorName: asOptionalString(row.actor_name),
      reason: `Confirmación del dueño: ${ownerName} notificó que la pieza está lista.`,
      detail: photosCount > 0
        ? `Se adjuntaron ${photosCount} ${photosCount === 1 ? 'foto' : 'fotos'} de evidencia.`
        : 'Sin fotos de evidencia; autorización registrada por notificación del dueño.',
    });
  }

  for (const row of claimRows) {
    const occurredAt = normalizeHistoryDate(row.created_at);
    if (!occurredAt) continue;
    const rawStatus = asOptionalString(row.status);
    const statusLabel = rawStatus ? CLAIM_STATUS_LABELS[rawStatus] || rawStatus : undefined;
    events.push({
      id: `claim:${row.id}`,
      type: 'claim_requested',
      title: 'Solicitud de reclamo registrada',
      occurredAt,
      reference: `REC-${row.id}`,
      reason: asOptionalString(row.description),
      detail: statusLabel ? `Estado: ${statusLabel}` : undefined,
    });
  }

  for (const row of refundRows) {
    const occurredAt = normalizeHistoryDate(row.completed_at)
      || normalizeHistoryDate(row.updated_at)
      || normalizeHistoryDate(row.created_at);
    if (!occurredAt) continue;
    events.push({
      id: `refund:${row.id}`,
      type: 'refund_completed',
      title: 'Reembolso completado',
      occurredAt,
      actorName: asOptionalString(row.completed_by_name),
      reference: `REF-${row.id}`,
      amount: asFiniteNumber(row.amount),
      paymentMethod: asOptionalString(row.payment_method),
      reason: asOptionalString(row.reason),
    });
  }

  events.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
  return { orderId, events };
};

export const handleOrderHistoryRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  claims: Claims | null,
  executor: QueryExecutor,
): Promise<boolean> => {
  const match = pathname.match(/^\/api\/orders\/(\d+)\/history$/);
  if (!match || request.method !== 'GET') return false;
  if (!claims) {
    sendJson(response, 401, { message: 'Autenticación requerida' });
    return true;
  }
  if (!requireRole(response, claims, 'admin', 'operator')) return true;
  const history = await loadOrderHistory(executor, Number(match[1]));
  if (!history) {
    sendJson(response, 404, { message: 'Orden no encontrada' });
    return true;
  }
  sendJson(response, 200, history);
  return true;
};
