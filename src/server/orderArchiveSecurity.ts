import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { requireRole, type Claims } from './auth';
import { recordAuditLog } from './audit';
import { fail } from './business';
import { readBody, sendJson } from './http';
import { statusFromDatabase } from './orders';
import {
  archiveOrderOtpRequestSchema,
  archiveOrderSchema,
  deleteArchivedOrderOtpRequestSchema,
  deleteArchivedOrderSchema,
} from './schemas';
import { verifyAndConsumeBackupCode, verifyTotpCode, type BackupCodeItem } from './totp';
import { formatWasenderPhone } from '../integrations/wasender/client';
import type { Order } from '../types';

export type SecurityActionKind = 'archive' | 'delete_archived';
export type VerificationMethod = 'whatsapp_otp' | 'totp' | 'backup_code';

export interface OrderSecurityOtpState {
  action: SecurityActionKind;
  orderId: number;
  code: string;
  expiresAt: number;
  requestedAt: number;
  requestedByUserId: number;
  targetPhone: string;
  reason: string;
  failedAttempts: number;
}

export interface WasenderLike {
  configured: boolean;
  isTestMode: boolean;
  sendText: (payload: { to: string; text: string }) => Promise<unknown>;
}

export interface OrderArchiveSecurityDeps {
  pool: Pool;
  wasender: WasenderLike;
  broadcastRealtimeEvent: (event: string, data: Record<string, unknown>) => void;
  purgeOrderFiles: (pool: Pool, orderId: number) => Promise<{ filesDeleted: number; bytesFreed: number }>;
  getOrders: (options: { id?: number; limit?: number }) => Promise<Order[]>;
  otpStore?: Map<string, OrderSecurityOtpState>;
  now?: () => number;
}

const OTP_TTL_MS = 3 * 60 * 1000;
const OTP_COOLDOWN_MS = 30_000;
const MAX_OTP_FAILED_ATTEMPTS = 5;

const defaultOtpStore = new Map<string, OrderSecurityOtpState>();

const otpKey = (action: SecurityActionKind, orderId: number) => `${action}:${orderId}`;

const safeEqualCode = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const normalizeSecurityCode = (raw: string): string => raw.replace(/[\s-]/g, '').trim();

async function resolveAdminPhone(pool: Pool, callerUserId: number): Promise<{ id: number; name: string; phone: string } | null> {
  const [callerRows] = await pool.query<RowDataPacket[]>(
    "SELECT id, name, phone FROM users WHERE id = ? AND role = 'admin' AND active = 1 AND deleted_at IS NULL LIMIT 1",
    [callerUserId],
  );
  let adminUser = callerRows[0];
  if (!adminUser?.phone) {
    const [fallbackRows] = await pool.query<RowDataPacket[]>(
      "SELECT id, name, phone FROM users WHERE role = 'admin' AND active = 1 AND phone IS NOT NULL AND phone != '' AND deleted_at IS NULL ORDER BY (id = 1) DESC, id ASC LIMIT 1",
    );
    adminUser = fallbackRows[0];
  }
  if (!adminUser?.phone) return null;
  return {
    id: Number(adminUser.id),
    name: String(adminUser.name || 'Super Admin'),
    phone: String(adminUser.phone),
  };
}

async function verifyAdminSecurityCode(options: {
  connection: PoolConnection;
  otpStore: Map<string, OrderSecurityOtpState>;
  action: SecurityActionKind;
  orderId: number;
  callerUserId: number;
  rawCode: string;
  now: number;
}): Promise<{ ok: true; method: VerificationMethod; consumedOtpKey?: string } | { ok: false; message: string }> {
  const { connection, otpStore, action, orderId, callerUserId, rawCode, now } = options;
  const cleanCode = normalizeSecurityCode(rawCode);
  const key = otpKey(action, orderId);
  const activeOtp = otpStore.get(key);

  if (activeOtp && activeOtp.expiresAt <= now) {
    otpStore.delete(key);
  }

  const validOtp = otpStore.get(key);
  if (validOtp && validOtp.expiresAt > now && safeEqualCode(validOtp.code, cleanCode)) {
    return { ok: true, method: 'whatsapp_otp', consumedOtpKey: key };
  }

  // Check caller's Google Authenticator (TOTP) or Emergency Backup Code
  const [userRows] = await connection.query<RowDataPacket[]>(
    "SELECT id, name, totp_secret, backup_codes FROM users WHERE id = ? AND role = 'admin' AND active = 1 AND deleted_at IS NULL LIMIT 1 FOR UPDATE",
    [callerUserId],
  );
  const caller = userRows[0];

  if (caller?.totp_secret && /^\d{6}$/.test(cleanCode) && verifyTotpCode(String(caller.totp_secret), cleanCode, 1, now)) {
    return { ok: true, method: 'totp' };
  }

  if (caller?.backup_codes && /^[a-zA-Z0-9]{8}$/.test(cleanCode)) {
    try {
      const parsedCodes: BackupCodeItem[] =
        typeof caller.backup_codes === 'string' ? JSON.parse(caller.backup_codes) : caller.backup_codes;
      if (Array.isArray(parsedCodes)) {
        const { valid, updatedCodes } = verifyAndConsumeBackupCode(parsedCodes, cleanCode);
        if (valid) {
          await connection.execute('UPDATE users SET backup_codes = ? WHERE id = ?', [
            JSON.stringify(updatedCodes),
            caller.id,
          ]);
          return { ok: true, method: 'backup_code' };
        }
      }
    } catch {
      // Malformed backup_codes JSON — ignore and fall through to failure
    }
  }

  if (validOtp && validOtp.expiresAt > now) {
    validOtp.failedAttempts += 1;
    if (validOtp.failedAttempts >= MAX_OTP_FAILED_ATTEMPTS) {
      otpStore.delete(key);
      return {
        ok: false,
        message: 'Demasiados intentos fallidos. El código de seguridad fue invalidado; solicita uno nuevo.',
      };
    }
    return {
      ok: false,
      message: 'El código de seguridad ingresado es incorrecto. Verifica el código de WhatsApp o Authenticator.',
    };
  }

  return {
    ok: false,
    message: 'Código de seguridad inválido o expirado. Solicita un código por WhatsApp o usa tu Google Authenticator.',
  };
}

export async function handleOrderArchiveSecurityRequest(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  claims: Claims | null,
  deps: OrderArchiveSecurityDeps,
): Promise<boolean> {
  const archiveOtpMatch = pathname.match(/^\/api\/orders\/(\d+)\/archive-admin\/request-otp$/);
  const archiveExecMatch = pathname.match(/^\/api\/orders\/(\d+)\/archive-admin$/);
  const deleteOtpMatch = pathname.match(/^\/api\/orders\/(\d+)\/delete-archived\/request-otp$/);
  const deleteExecMatch = pathname.match(/^\/api\/orders\/(\d+)\/delete-archived$/);

  if (!archiveOtpMatch && !archiveExecMatch && !deleteOtpMatch && !deleteExecMatch) {
    return false;
  }

  if (request.method !== 'POST') {
    return false;
  }

  if (!claims) {
    sendJson(response, 401, { message: 'Autenticación requerida' });
    return true;
  }
  if (!requireRole(response, claims, 'admin')) return true;

  const otpStore = deps.otpStore ?? defaultOtpStore;
  const now = (deps.now ?? Date.now)();
  const callerUserId = Number(claims.sub);

  // 1) REQUEST OTP (Archive or Delete Archived)
  if (archiveOtpMatch || deleteOtpMatch) {
    const action: SecurityActionKind = archiveOtpMatch ? 'archive' : 'delete_archived';
    const targetOrderId = Number((archiveOtpMatch || deleteOtpMatch)![1]);
    const rawBody = await readBody(request);
    const body = action === 'archive'
      ? archiveOrderOtpRequestSchema.parse(rawBody)
      : deleteArchivedOrderOtpRequestSchema.parse(rawBody);

    const [orderRows] = await deps.pool.query<RowDataPacket[]>(
      'SELECT id, order_code, status FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1',
      [targetOrderId],
    );
    const orderRow = orderRows[0];
    if (!orderRow) {
      sendJson(response, 404, { message: 'Orden no encontrada' });
      return true;
    }

    const currentStatus = statusFromDatabase(String(orderRow.status || ''));
    if (action === 'archive' && currentStatus === 'archivado') {
      sendJson(response, 400, { message: 'Esta orden ya se encuentra archivada.' });
      return true;
    }
    if (action === 'delete_archived' && currentStatus !== 'archivado') {
      sendJson(response, 409, { message: 'Solo se pueden eliminar órdenes que ya se encuentren en estado Archivado.' });
      return true;
    }

    const key = otpKey(action, targetOrderId);
    const existing = otpStore.get(key);
    if (existing && (now - existing.requestedAt) < OTP_COOLDOWN_MS && existing.expiresAt > now) {
      const remaining = Math.max(1, Math.ceil((OTP_COOLDOWN_MS - (now - existing.requestedAt)) / 1000));
      sendJson(response, 429, {
        ok: false,
        message: 'Por favor espera unos segundos antes de solicitar otro código.',
        cooldownSeconds: remaining,
      });
      return true;
    }

    const adminUser = await resolveAdminPhone(deps.pool, callerUserId);
    if (!adminUser) {
      sendJson(response, 409, {
        message: 'No hay teléfono configurado para el Super Administrador. Puedes usar Google Authenticator (TOTP) o un código de respaldo.',
      });
      return true;
    }

    const targetPhone = formatWasenderPhone(adminUser.phone);
    const otpCode = crypto.randomInt(100000, 1000000).toString();
    otpStore.set(key, {
      action,
      orderId: targetOrderId,
      code: otpCode,
      expiresAt: now + OTP_TTL_MS,
      requestedAt: now,
      requestedByUserId: callerUserId,
      targetPhone,
      reason: body.reason,
      failedAttempts: 0,
    });

    const orderLabel = String(orderRow.order_code || targetOrderId);
    const messageText = action === 'archive'
      ? `📦 *Radar Security Alert · Archivado de Orden*\n\nHola *${adminUser.name}*, se ha solicitado archivar la orden *#${orderLabel}* (estado actual: ${orderRow.status}).\n\nMotivo: _${body.reason}_\n\nTu código de seguridad de un solo uso es:\n👉 *${otpCode}* 👈\n\n⏱️ Válido por 3 minutos. Si no solicitaste esta acción, ignora este mensaje.`
      : `🗑️ *Radar Security Alert · Eliminación de Orden Archivada*\n\nHola *${adminUser.name}*, se ha solicitado *ELIMINAR* la orden archivada *#${orderLabel}*.\n\nMotivo: _${body.reason}_\n\nTu código de seguridad de un solo uso es:\n👉 *${otpCode}* 👈\n\n⏱️ Válido por 3 minutos. Esta acción ocultará permanentemente la orden y depurará sus archivos adjuntos.`;

    if (!deps.wasender.configured || deps.wasender.isTestMode) {
      if (deps.wasender.isTestMode && process.env.NODE_ENV !== 'production') {
        console.log(`[TEST MODE] OTP para ${action} orden ${targetOrderId}: ${otpCode}`);
      } else {
        otpStore.delete(key);
        sendJson(response, 503, {
          message: deps.wasender.isTestMode
            ? 'El envío por WhatsApp está deshabilitado en producción. Usa tu código de Google Authenticator (TOTP) o un código de respaldo.'
            : 'El servicio de WhatsApp (Wasender) no está configurado. Usa tu código de Google Authenticator (TOTP) o un código de respaldo.',
        });
        return true;
      }
    } else {
      try {
        await deps.wasender.sendText({ to: targetPhone, text: messageText });
      } catch (err) {
        console.error(`[Order Security OTP · ${action}] Error enviando WhatsApp:`, err);
        otpStore.delete(key);
        sendJson(response, 503, {
          message: 'Error al enviar el código por WhatsApp. Puedes usar Google Authenticator (TOTP) o un código de respaldo.',
        });
        return true;
      }
    }

    void recordAuditLog(deps.pool, {
      userId: callerUserId,
      username: claims.email,
      action: action === 'archive' ? 'ORDER_ARCHIVE_OTP_REQUESTED' : 'ORDER_DELETE_OTP_REQUESTED',
      resourceType: 'order',
      resourceId: String(targetOrderId),
      details: {
        orderCode: orderLabel,
        targetPhoneMasked: `***${targetPhone.slice(-4)}`,
        reason: body.reason,
      },
      ipAddress: request.socket?.remoteAddress || 'unknown',
      userAgent: request.headers['user-agent'] || null,
    });

    sendJson(response, 200, {
      ok: true,
      message: 'Código de seguridad enviado por WhatsApp exitosamente.',
      cooldownSeconds: 30,
      targetPhoneMasked: `***${targetPhone.slice(-4)}`,
    });
    return true;
  }

  // 2) EXECUTE ARCHIVE ORDER WITH SECURITY CODE
  if (archiveExecMatch) {
    const targetOrderId = Number(archiveExecMatch[1]);
    const data = archiveOrderSchema.parse(await readBody(request));
    const connection = await deps.pool.getConnection();
    try {
      await connection.beginTransaction();
      const [orderRows] = await connection.query<RowDataPacket[]>(
        'SELECT id, order_code, status, inventory_part_id, delivered_at, version FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
        [targetOrderId],
      );
      const orderRow = orderRows[0];
      if (!orderRow) fail(404, 'Orden no encontrada');

      const currentStatus = statusFromDatabase(String(orderRow.status || ''));
      if (currentStatus === 'archivado') {
        fail(400, 'Esta orden ya se encuentra archivada.');
      }
      if (data.version !== undefined && Number(orderRow.version) !== data.version) {
        fail(409, 'La orden cambió recientemente. Actualiza la lista antes de archivar.');
      }

      const verification = await verifyAdminSecurityCode({
        connection,
        otpStore,
        action: 'archive',
        orderId: targetOrderId,
        callerUserId,
        rawCode: data.code,
        now,
      });
      if (!verification.ok) {
        const failMessage = 'message' in verification ? verification.message : 'Código de seguridad inválido.';
        await connection.rollback();
        void recordAuditLog(deps.pool, {
          userId: callerUserId,
          username: claims.email,
          action: 'ORDER_ARCHIVE_SECURITY_FAILED',
          resourceType: 'order',
          resourceId: String(targetOrderId),
          details: { orderCode: orderRow.order_code, reason: data.reason },
          ipAddress: request.socket?.remoteAddress || null,
          userAgent: request.headers['user-agent'] || null,
        });
        sendJson(response, 400, { message: failMessage });
        return true;
      }

      const [adminRows] = await connection.query<RowDataPacket[]>(
        'SELECT name FROM users WHERE id = ? LIMIT 1',
        [callerUserId],
      );
      const adminName = String(adminRows[0]?.name || claims.email || 'Administrador');

      // Preserve 'vendido' on delivered/sold parts, release only 'reservado' parts
      let releasedInventoryPartId: number | null = null;
      if (orderRow.inventory_part_id) {
        const [partRows] = await connection.query<RowDataPacket[]>(
          'SELECT id, status FROM inventory_parts WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
          [orderRow.inventory_part_id],
        );
        if (partRows[0] && partRows[0].status === 'reservado' && !orderRow.delivered_at) {
          await connection.execute(
            "UPDATE inventory_parts SET status = 'disponible' WHERE id = ? AND deleted_at IS NULL",
            [orderRow.inventory_part_id],
          );
          releasedInventoryPartId = Number(orderRow.inventory_part_id);
        }
      }

      const [updateResult] = await connection.execute<ResultSetHeader>(
        "UPDATE orders SET status = 'Archivado', scheduled_pickup_at = NULL, auction_search_active = 0, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL",
        [targetOrderId],
      );
      if (!updateResult.affectedRows) fail(409, 'No se pudo archivar la orden.');

      const methodLabel =
        verification.method === 'whatsapp_otp'
          ? 'OTP WhatsApp'
          : verification.method === 'totp'
            ? 'Google Authenticator'
            : 'Código de respaldo';

      await connection.execute(
        `INSERT INTO order_workflow_events (order_id, task, outcome, actor_id, actor_name, notes, evidence) VALUES (?, 'archive', 'archived_by_admin', ?, ?, ?, '[]')`,
        [
          targetOrderId,
          callerUserId,
          adminName,
          `Orden archivada por el Administrador (${methodLabel}). Estado previo: ${orderRow.status}. Motivo: ${data.reason}.`,
        ],
      );

      await connection.execute(
        'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
        [
          targetOrderId,
          'Archivado',
          `Archivada por ${adminName} (${methodLabel}). Motivo: ${data.reason}.`,
          callerUserId,
        ],
      );

      await connection.execute(
        "INSERT INTO audit_logs (user_id, username, action, resource_type, resource_id, details, ip_address, user_agent) VALUES (?, ?, 'ORDER_ARCHIVED_ADMIN', 'order', ?, ?, ?, ?)",
        [
          callerUserId,
          claims.email || null,
          String(targetOrderId),
          JSON.stringify({
            orderCode: orderRow.order_code,
            fromStatus: orderRow.status,
            toStatus: 'Archivado',
            reason: data.reason,
            verificationMethod: verification.method,
            releasedInventoryPartId,
          }),
          request.socket?.remoteAddress || null,
          request.headers['user-agent']?.slice(0, 255) || null,
        ],
      );

      await connection.commit();
      if (verification.consumedOtpKey) {
        otpStore.delete(verification.consumedOtpKey);
      }

      const refreshed = await deps.getOrders({ id: targetOrderId, limit: 1 });
      const updatedOrder = refreshed[0] ?? null;

      deps.broadcastRealtimeEvent('order:updated', {
        orderId: targetOrderId,
        action: 'ORDER_ARCHIVED_ADMIN',
        status: 'archivado',
        timestamp: now,
      });

      sendJson(response, 200, {
        ok: true,
        message: `Orden #${orderRow.order_code} archivada exitosamente.`,
        newStatus: 'archivado',
        verificationMethod: verification.method,
        order: updatedOrder,
      });
      return true;
    } catch (error) {
      await connection.rollback();
      const statusCode = typeof (error as { statusCode?: number })?.statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
      sendJson(response, statusCode, {
        message: error instanceof Error ? error.message : 'No fue posible archivar la orden.',
      });
      return true;
    } finally {
      connection.release();
    }
  }

  // 3) EXECUTE DELETE ARCHIVED ORDER WITH SECURITY CODE
  const targetOrderId = Number(deleteExecMatch![1]);
  const data = deleteArchivedOrderSchema.parse(await readBody(request));
  const connection = await deps.pool.getConnection();
  try {
    await connection.beginTransaction();
    const [orderRows] = await connection.query<RowDataPacket[]>(
      'SELECT id, order_code, status, customer_id, user_id, price, down_payment, inventory_part_id, delivered_at, version FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
      [targetOrderId],
    );
    const orderRow = orderRows[0];
    if (!orderRow) fail(404, 'Orden no encontrada');

    const currentStatus = statusFromDatabase(String(orderRow.status || ''));
    if (currentStatus !== 'archivado') {
      fail(409, 'Solo se pueden eliminar órdenes que ya se encuentren en estado Archivado.');
    }

    const expectedCode = String(orderRow.order_code || '').trim().toUpperCase();
    if (data.confirmOrderCode.trim().toUpperCase() !== expectedCode) {
      fail(400, `El código de confirmación no coincide con la orden (${orderRow.order_code}).`);
    }

    if (data.version !== undefined && Number(orderRow.version) !== data.version) {
      fail(409, 'La orden cambió recientemente. Actualiza la lista antes de eliminar.');
    }

    const verification = await verifyAdminSecurityCode({
      connection,
      otpStore,
      action: 'delete_archived',
      orderId: targetOrderId,
      callerUserId,
      rawCode: data.code,
      now,
    });
    if (!verification.ok) {
      const failMessage = 'message' in verification ? verification.message : 'Código de seguridad inválido.';
      await connection.rollback();
      void recordAuditLog(deps.pool, {
        userId: callerUserId,
        username: claims.email,
        action: 'ORDER_DELETE_SECURITY_FAILED',
        resourceType: 'order',
        resourceId: String(targetOrderId),
        details: { orderCode: orderRow.order_code, reason: data.reason },
        ipAddress: request.socket?.remoteAddress || null,
        userAgent: request.headers['user-agent'] || null,
      });
      sendJson(response, 400, { message: failMessage });
      return true;
    }

    const [adminRows] = await connection.query<RowDataPacket[]>(
      'SELECT name FROM users WHERE id = ? LIMIT 1',
      [callerUserId],
    );
    const adminName = String(adminRows[0]?.name || claims.email || 'Administrador');

    let releasedInventoryPartId: number | null = null;
    if (orderRow.inventory_part_id) {
      const [partRows] = await connection.query<RowDataPacket[]>(
        'SELECT id, status FROM inventory_parts WHERE id = ? AND deleted_at IS NULL LIMIT 1 FOR UPDATE',
        [orderRow.inventory_part_id],
      );
      if (partRows[0] && partRows[0].status === 'reservado' && !orderRow.delivered_at) {
        await connection.execute(
          "UPDATE inventory_parts SET status = 'disponible' WHERE id = ? AND deleted_at IS NULL",
          [orderRow.inventory_part_id],
        );
        releasedInventoryPartId = Number(orderRow.inventory_part_id);
      }
    }

    const [deleteResult] = await connection.execute<ResultSetHeader>(
      'UPDATE orders SET deleted_at = CURRENT_TIMESTAMP, version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL',
      [targetOrderId],
    );
    if (!deleteResult.affectedRows) fail(409, 'No se pudo eliminar la orden archivada.');

    // Cascade soft-delete to associated active claims and refund requests so no orphans linger
    await connection.execute(
      'UPDATE claims SET deleted_at = CURRENT_TIMESTAMP WHERE order_id = ? AND deleted_at IS NULL',
      [targetOrderId],
    );
    await connection.execute(
      'UPDATE refund_requests SET deleted_at = CURRENT_TIMESTAMP WHERE order_id = ? AND deleted_at IS NULL',
      [targetOrderId],
    );

    const methodLabel =
      verification.method === 'whatsapp_otp'
        ? 'OTP WhatsApp'
        : verification.method === 'totp'
          ? 'Google Authenticator'
          : 'Código de respaldo';

    await connection.execute(
      'INSERT INTO status_orders (order_id, status, description, user_id) VALUES (?, ?, ?, ?)',
      [
        targetOrderId,
        'Eliminada',
        `Orden archivada eliminada por ${adminName} (${methodLabel}). Motivo: ${data.reason}.`,
        callerUserId,
      ],
    );

    await connection.execute(
      "INSERT INTO audit_logs (user_id, username, action, resource_type, resource_id, details, ip_address, user_agent) VALUES (?, ?, 'ORDER_DELETED_ARCHIVED', 'order', ?, ?, ?, ?)",
      [
        callerUserId,
        claims.email || null,
        String(targetOrderId),
        JSON.stringify({
          orderCode: orderRow.order_code,
          customerId: orderRow.customer_id,
          advisorUserId: orderRow.user_id,
          fromStatus: orderRow.status,
          price: Number(orderRow.price || 0),
          downPayment: Number(orderRow.down_payment || 0),
          reason: data.reason,
          verificationMethod: verification.method,
          releasedInventoryPartId,
        }),
        request.socket?.remoteAddress || null,
        request.headers['user-agent']?.slice(0, 255) || null,
      ],
    );

    await connection.commit();
    if (verification.consumedOtpKey) {
      otpStore.delete(verification.consumedOtpKey);
    }

    void deps.purgeOrderFiles(deps.pool, targetOrderId).catch((err) => {
      console.error('[Maintenance] Error limpiando archivos de orden archivada eliminada:', err);
    });

    deps.broadcastRealtimeEvent('order:updated', {
      orderId: targetOrderId,
      action: 'ORDER_DELETED_ARCHIVED',
      timestamp: now,
    });

    sendJson(response, 200, {
      ok: true,
      message: `Orden archivada #${orderRow.order_code} eliminada exitosamente.`,
      orderId: String(targetOrderId),
      orderCode: String(orderRow.order_code || ''),
      verificationMethod: verification.method,
    });
    return true;
  } catch (error) {
    await connection.rollback();
    const statusCode = typeof (error as { statusCode?: number })?.statusCode === 'number'
      ? (error as { statusCode: number }).statusCode
      : 500;
    sendJson(response, statusCode, {
      message: error instanceof Error ? error.message : 'No fue posible eliminar la orden archivada.',
    });
    return true;
  } finally {
    connection.release();
  }
}
