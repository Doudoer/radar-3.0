import crypto from 'node:crypto';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { formatWasenderPhone } from '../integrations/wasender/client';
import { SUPERADMIN_FALLBACK_PHONE } from './yardReadyDispatch';

export interface YardUnavailableDispatchParams {
  orderId: number;
  version: number;
  orderCode: string;
  customerName?: string | null;
  vehicle?: string | null;
  part?: string | null;
  reason: string;
  operatorId: number;
  operatorName?: string;
}

export interface YardUnavailableDispatchResult {
  message: string;
  notifiedRecipients: number;
  textQueued: number;
}

const hashKey = (value: string, length = 32) => crypto.createHash('sha256').update(value).digest('hex').slice(0, length);

export const formatYardUnavailableMessage = (params: YardUnavailableDispatchParams): string => {
  const lines: string[] = [
    '⚠️ *ALERTA PATIO - PIEZA NO DISPONIBLE*',
    `Orden: #${params.orderCode}`,
    `Cliente: ${params.customerName || 'Cliente'}`,
    `Vehículo: ${params.vehicle || 'Vehículo no especificado'}`,
    `Pieza: ${params.part || 'Refacción'}`,
    `Motivo: ${params.reason}`,
    '',
    'Confirmaciones del operador:',
    '✅ Consultó a José Rodríguez y está de acuerdo',
    '✅ Buscó la pieza en el patio y no la encontró',
  ];
  if (params.operatorName) lines.push(`Reportada por: ${params.operatorName}`);
  lines.push(
    '',
    'Se activó la búsqueda en subasta Copart/IAAI.',
    'Administrador debe contactar al cliente para:',
    '1. Solicitar extensión de tiempo de entrega.',
    '2. Evaluar cancelación de orden o reembolso.',
  );
  return lines.join('\n');
};

export async function queueYardUnavailableAdminDispatch(
  connection: PoolConnection,
  params: YardUnavailableDispatchParams,
): Promise<YardUnavailableDispatchResult> {
  const [recipientRows] = await connection.query<RowDataPacket[]>(
    `SELECT phone FROM users
      WHERE deleted_at IS NULL AND role='admin' AND phone IS NOT NULL AND phone <> ''`,
  );

  let operatorName = String(params.operatorName || '').trim();
  if (!operatorName && params.operatorId) {
    const [operatorRows] = await connection.query<RowDataPacket[]>(
      'SELECT name FROM users WHERE id = ? LIMIT 1',
      [params.operatorId],
    );
    operatorName = String(operatorRows[0]?.name || '').trim();
  }

  const message = formatYardUnavailableMessage({ ...params, operatorName });
  const recipients = new Map<string, string>();
  for (const row of recipientRows) {
    const rawPhone = String(row.phone || '').trim();
    if (!rawPhone) continue;
    const phone = formatWasenderPhone(rawPhone);
    if (phone && phone !== '+' && !recipients.has(phone)) recipients.set(phone, phone);
  }
  if (recipients.size === 0) recipients.set(SUPERADMIN_FALLBACK_PHONE, SUPERADMIN_FALLBACK_PHONE);

  let textQueued = 0;
  for (const phone of recipients.values()) {
    const [result] = await connection.execute<ResultSetHeader>(
      'INSERT IGNORE INTO notification_outbox (payload,dedupe_key) VALUES (?,?)',
      [
        JSON.stringify({ to: phone, text: message }),
        `yard-unavailable:${params.orderId}:v${params.version}:admin:${hashKey(phone, 16)}`,
      ],
    );
    textQueued += Number(result?.affectedRows || 0);
  }

  return {
    message,
    notifiedRecipients: recipients.size,
    textQueued,
  };
}
