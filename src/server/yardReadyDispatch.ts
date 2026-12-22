import crypto from 'node:crypto';
import path from 'node:path';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { formatWasenderPhone } from '../integrations/wasender/client';
import { buildPatioMediaUrl } from './publicMedia';

export type YardReadyEvidenceKind = 'venta' | 'reclamo';

export const SUPERADMIN_FALLBACK_PHONE = '+584127307933';

export interface YardReadyDispatchParams {
  kind: YardReadyEvidenceKind;
  orderId: number;
  version: number;
  orderCode: string;
  customerName: string;
  vehicle: string;
  part: string;
  stockNumber?: string | null;
  claimReason?: string | null;
  operatorId: number;
  operatorName?: string;
  advisorId?: number | null;
  claimAssigneeId?: number | null;
  photos: string[];
  baseUrl: string;
  ownerAuthorized?: boolean;
}

export interface YardReadyDispatchResult {
  notifiedRecipients: number;
  textQueued: number;
  photosQueued: number;
}

const hashKey = (value: string, length = 32) => crypto.createHash('sha256').update(value).digest('hex').slice(0, length);

export const formatYardReadyMessage = (
  params: Pick<YardReadyDispatchParams, 'kind' | 'orderCode' | 'customerName' | 'vehicle' | 'part' | 'stockNumber' | 'claimReason' | 'operatorName' | 'ownerAuthorized'>,
  photoCount: number,
  includePhotos: boolean,
): string => {
  const isClaim = params.kind === 'reclamo';
  const lines: string[] = [
    isClaim ? '🔔 *PIEZA DE CAMBIO LISTA*' : '✅ *PIEZA LISTA EN YARDA*',
    `Orden: #${params.orderCode}`,
    `Cliente: ${params.customerName}`,
    `Vehículo: ${params.vehicle}`,
    `Pieza: ${params.part || 'Refacción'}`,
  ];
  if (isClaim) {
    lines.push(`Ubicación / Pallet: ${params.stockNumber || 'Pendiente'}`);
    if (params.claimReason) lines.push(`Motivo del reclamo: ${params.claimReason}`);
  }
  if (params.operatorName) lines.push(`Confirmada por: ${params.operatorName}`);
  if (params.ownerAuthorized) lines.push('Autorizada por: notificación del dueño (José Rodríguez)');
  if (includePhotos && photoCount > 0) {
    lines.push(`📷 ${photoCount} ${photoCount === 1 ? 'foto' : 'fotos'} de la pieza a continuación`);
  }
  lines.push('');
  lines.push(
    isClaim
      ? 'La pieza de cambio está lista en patio. Coordinen con el cliente para realizar el cambio.'
      : params.ownerAuthorized
        ? 'La pieza ya está lista en patio por confirmación del dueño. Contacta al cliente para acordar retiro/entrega y pasa la orden a *Listo para Retiro*.'
        : includePhotos
          ? 'La pieza ya está lista en patio y fue verificada con fotos por el operador.'
          : 'La pieza ya está lista en patio. Contacta al cliente para acordar retiro/entrega y pasa la orden a *Listo para Retiro*.',
  );
  return lines.join('\n');
};

/**
 * Encola en el outbox el aviso de pieza lista (texto + fotos firmadas).
 * Los administradores reciben texto y fotos; asesores/operadores asignados reciben solo texto.
 */
export async function queueYardReadyDispatch(
  connection: PoolConnection,
  params: YardReadyDispatchParams,
): Promise<YardReadyDispatchResult> {
  const recipientSql = params.kind === 'venta'
    ? `SELECT phone, (role = 'admin') AS is_admin FROM users
       WHERE deleted_at IS NULL AND phone IS NOT NULL AND phone <> ''
         AND (role = 'admin' OR id = ?)`
    : `SELECT phone, (role = 'admin') AS is_admin FROM users
       WHERE deleted_at IS NULL AND phone IS NOT NULL AND phone <> ''
         AND (role IN ('admin','operator') OR id IN (?, ?))`;
  const recipientArgs = params.kind === 'venta'
    ? [Number(params.advisorId) || 0]
    : [Number(params.claimAssigneeId) || 0, Number(params.advisorId) || 0];

  const [recipientRows] = await connection.query<RowDataPacket[]>(recipientSql, recipientArgs);

  let operatorName = String(params.operatorName || '').trim();
  if (!operatorName && params.operatorId) {
    const [operatorRows] = await connection.query<RowDataPacket[]>(
      'SELECT name FROM users WHERE id = ? LIMIT 1',
      [params.operatorId],
    );
    operatorName = String(operatorRows[0]?.name || '').trim();
  }

  const recipients = new Map<string, { phone: string; isAdmin: boolean }>();
  const addRecipient = (rawPhone: unknown, isAdmin: boolean) => {
    const phone = formatWasenderPhone(String(rawPhone || ''));
    if (!phone) return;
    const existing = recipients.get(phone);
    if (existing) {
      existing.isAdmin = existing.isAdmin || isAdmin;
      return;
    }
    recipients.set(phone, { phone, isAdmin });
  };
  for (const row of recipientRows) {
    addRecipient(row.phone, Boolean(Number(row.is_admin)) || row.is_admin === true);
  }
  if (![...recipients.values()].some((recipient) => recipient.isAdmin)) {
    addRecipient(SUPERADMIN_FALLBACK_PHONE, true);
  }

  const adminMessage = formatYardReadyMessage({ ...params, operatorName }, params.photos.length, params.photos.length > 0);
  const plainMessage = formatYardReadyMessage({ ...params, operatorName }, params.photos.length, false);
  const cycleKey = `yard-ready:${params.kind}:${params.orderId}:v${params.version}`;

  let textQueued = 0;
  for (const recipient of recipients.values()) {
    const [result] = await connection.execute<ResultSetHeader>(
      'INSERT IGNORE INTO notification_outbox (payload,dedupe_key) VALUES (?,?)',
      [
        JSON.stringify({ to: recipient.phone, text: recipient.isAdmin ? adminMessage : plainMessage }),
        `${cycleKey}:text:${hashKey(recipient.phone, 16)}`,
      ],
    );
    textQueued += Number(result.affectedRows || 0);
  }

  let photosQueued = 0;
  for (const recipient of recipients.values()) {
    if (!recipient.isAdmin) continue;
    for (const photoUrl of params.photos) {
      const mediaUrl = buildPatioMediaUrl(params.baseUrl, path.basename(photoUrl));
      if (!mediaUrl) continue;
      const [result] = await connection.execute<ResultSetHeader>(
        'INSERT IGNORE INTO notification_outbox (payload,dedupe_key) VALUES (?,?)',
        [
          JSON.stringify({ to: recipient.phone, text: '', mediaUrl, mediaType: 'image' }),
          `${cycleKey}:img:${hashKey(recipient.phone, 16)}:${hashKey(photoUrl)}`,
        ],
      );
      photosQueued += Number(result.affectedRows || 0);
    }
  }

  if (params.photos.length > 0 && photosQueued === 0) {
    console.warn('[YardReady] No se pudieron firmar las fotos para WhatsApp. Revisa JWT_SECRET.');
  }

  return {
    notifiedRecipients: recipients.size,
    textQueued,
    photosQueued,
  };
}
