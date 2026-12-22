import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  DOWNPAYMENT_COMMISSION_AMOUNT,
  DELIVERY_CLOSED_COMMISSION_AMOUNT,
  YARD_VERIFICATION_HOURS,
  DEFAULT_CANCELLATION_RULE,
  evaluateCancellationDiscount,
  isYardEmployee,
  type CancellationAnchor,
  type CancellationRuleConfig,
  type EmployeeCommissionItem,
  type EmployeeCommissionsSummary,
} from '../utils/commissions';
import { payPeriodFor } from '../utils/penalties';

const toSqlDate = (date: Date) => date.toISOString().slice(0, 19).replace('T', ' ');

export const recordDownpaymentCommission = async (
  pool: Pool | PoolConnection,
  params: {
    orderId: number;
    userId: number;
    isYardSale?: boolean;
    createdAt?: Date;
  },
): Promise<boolean> => {
  const { orderId, userId, isYardSale = false, createdAt = new Date() } = params;
  if (!orderId || !userId || isYardSale) return false;

  // Verify that the user is not a yard employee
  const [userRows] = await pool.query<RowDataPacket[]>(
    'SELECT role FROM users WHERE id=? AND deleted_at IS NULL LIMIT 1',
    [userId],
  );
  if (!userRows[0] || isYardEmployee(userRows[0].role)) return false;

  // Verify that the order is NOT a quotation or canceled, and has verified downpayment or paid status
  const [orderRows] = await pool.query<RowDataPacket[]>(
    'SELECT status, downpayment_verified, created_at FROM orders WHERE id=? LIMIT 1',
    [orderId],
  );
  if (orderRows && orderRows[0]) {
    const status = String(orderRows[0].status || '').toLowerCase().trim();
    if (['cotización', 'cotizacion', 'cancelado', 'cancelada'].includes(status)) return false;
    if (!orderRows[0].downpayment_verified && !['pagado', 'listo para retiro', 'entregado'].includes(status)) return false;
  }

  const orderCreated = orderRows && orderRows[0]?.created_at ? new Date(orderRows[0].created_at) : createdAt;
  const effectiveCreated = createdAt || orderCreated;
  const availableAt = new Date(effectiveCreated.getTime() + YARD_VERIFICATION_HOURS * 3_600_000);

  try {
    await pool.execute(
      `INSERT INTO employee_commissions
         (user_id, order_id, type, amount, status, available_at, created_at)
       VALUES (?, ?, 'downpayment_sale', ?, 'pending_yard_check', ?, ?)
       ON DUPLICATE KEY UPDATE updated_at=CURRENT_TIMESTAMP`,
      [userId, orderId, DOWNPAYMENT_COMMISSION_AMOUNT, toSqlDate(availableAt), toSqlDate(createdAt)],
    );
    return true;
  } catch (err) {
    console.warn('[Commissions] Failed to record downpayment commission:', err);
    return false;
  }
};

export const recordDeliveryCommission = async (
  pool: Pool | PoolConnection,
  params: {
    orderId: number;
    userId: number;
    isYardSale?: boolean;
    deliveredAt?: Date;
  },
): Promise<boolean> => {
  const { orderId, userId, isYardSale = false, deliveredAt = new Date() } = params;
  if (!orderId || !userId || isYardSale) return false;

  const [userRows] = await pool.query<RowDataPacket[]>(
    'SELECT role FROM users WHERE id=? AND deleted_at IS NULL LIMIT 1',
    [userId],
  );
  if (!userRows[0] || isYardEmployee(userRows[0].role)) return false;

  // The order MUST have been sold (created) in the same week period as delivery!
  const [orderRows] = await pool.query<RowDataPacket[]>(
    'SELECT created_at FROM orders WHERE id=? LIMIT 1',
    [orderId],
  );
  if (!orderRows[0] || !orderRows[0].created_at) return false;

  const orderCreatedAt = new Date(orderRows[0].created_at);
  const period = payPeriodFor(deliveredAt);
  const periodStart = new Date(period.start);
  const periodEnd = new Date(period.end);

  if (orderCreatedAt.getTime() < periodStart.getTime() || orderCreatedAt.getTime() > periodEnd.getTime()) {
    // Si la orden se creó en otro periodo, no se otorga el $2. Se conserva el historial:
    // solo se anulan comisiones aún no pagadas, nunca se borran filas.
    await pool.execute(
      `UPDATE employee_commissions
          SET status = 'voided_availability', notes = 'delivery_outside_period',
              voided_reason = 'delivery_outside_period', voided_at = COALESCE(voided_at, CURRENT_TIMESTAMP)
        WHERE order_id = ? AND type = 'delivered_closed'
          AND status IN ('pending_yard_check', 'earned')`,
      [orderId],
    );
    return false;
  }

  try {
    await pool.execute(
      `INSERT INTO employee_commissions
         (user_id, order_id, type, amount, status, available_at, earned_at, created_at)
       VALUES (?, ?, 'delivered_closed', ?, 'earned', ?, ?, ?)
       ON DUPLICATE KEY UPDATE updated_at=CURRENT_TIMESTAMP`,
      [
        userId,
        orderId,
        DELIVERY_CLOSED_COMMISSION_AMOUNT,
        toSqlDate(deliveredAt),
        toSqlDate(deliveredAt),
        toSqlDate(deliveredAt),
      ],
    );
    return true;
  } catch (err) {
    console.warn('[Commissions] Failed to record delivery commission:', err);
    return false;
  }
};

/**
 * Checks all commissions pending yard verification (12-hour window).
 * If the order was canceled due to availability within the 12h, void the commission.
 * If 12 hours have elapsed and the order was not canceled by availability, automatically release the $5.
 */
export const releaseOrVoidYardCommissions = async (pool: Pool, now = new Date()): Promise<void> => {
  const nowSql = toSqlDate(now);

  const [pending] = await pool.query<RowDataPacket[]>(
    `SELECT c.id, c.order_id, c.available_at, c.created_at,
            o.status, o.workflow_data, o.auction_search_active
       FROM employee_commissions c
       JOIN orders o ON o.id = c.order_id
      WHERE c.status = 'pending_yard_check'`,
  );

  for (const row of pending) {
    const commissionId = Number(row.id);
    const availableAt = new Date(row.available_at);

    let workflowData: Record<string, unknown> = {};
    try {
      workflowData = typeof row.workflow_data === 'string'
        ? JSON.parse(row.workflow_data || '{}')
        : (row.workflow_data || {});
    } catch {
      workflowData = {};
    }

    const orderStatus = String(row.status || '').toLowerCase().trim();
    const isYardUnavailable = workflowData.yardPieceUnavailable === true;
    const isCanceled = orderStatus === 'cancelado' || orderStatus === 'cancelada';

    // If order was canceled due to yard unavailability during the 12h window:
    if (isYardUnavailable || (isCanceled && (isYardUnavailable || row.auction_search_active === 1))) {
      await pool.execute(
        `UPDATE employee_commissions
            SET status = 'voided_availability', voided_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        [commissionId],
      );
      continue;
    }

    // If 12 hours have elapsed and NOT canceled by availability:
    if (availableAt.getTime() <= now.getTime()) {
      await pool.execute(
        `UPDATE employee_commissions
            SET status = 'earned', earned_at = available_at
          WHERE id = ?`,
        [commissionId],
      );
    }
  }
};

export const COMMISSIONS_EFFECTIVE_DATE = '2026-11-23 00:00:00';

export const syncCommissionsSinceDate = async (
  pool: Pool,
  sinceDate = COMMISSIONS_EFFECTIVE_DATE,
  now = new Date(),
): Promise<void> => {
  try {
    // 1. Sync downpayment commissions for all eligible non-yard sales
    // EXCLUDE quotations, unconfirmed/canceled orders, and anything created before sinceDate
    const [downpaymentRows] = await pool.query<RowDataPacket[]>(
      `SELECT o.id, o.user_id, o.is_yard_sale, o.created_at, o.downpayment_verified_at, o.down_payment, o.status
         FROM orders o
        WHERE o.deleted_at IS NULL
          AND (o.is_yard_sale = 0 OR o.is_yard_sale IS NULL)
          AND o.user_id IS NOT NULL
          AND o.created_at >= ?
          AND LOWER(TRIM(o.status)) NOT IN ('cotización', 'cotizacion', 'cancelado', 'cancelada')
          AND (o.downpayment_verified = 1 OR LOWER(TRIM(o.status)) IN ('pagado', 'listo para retiro', 'entregado'))`,
      [sinceDate],
    );

    for (const row of downpaymentRows) {
      const orderDate = row.created_at ? new Date(row.created_at) : new Date();
      await recordDownpaymentCommission(pool, {
        orderId: Number(row.id),
        userId: Number(row.user_id),
        isYardSale: Boolean(row.is_yard_sale),
        createdAt: orderDate,
      });
    }

    // Anular comisiones no pagadas de cotizaciones u órdenes anteriores al inicio.
    // Las canceladas las evalúa applyOrderCancellation/syncCancellationAdjustments
    // para respetar la regla de 10 días y no tocar comisiones ganadas o pagadas.
    await pool.execute(
      `UPDATE employee_commissions c
         JOIN orders o ON o.id = c.order_id
          SET c.status = 'voided_availability',
              c.notes = 'outside_program_period',
              c.voided_reason = 'outside_program_period',
              c.voided_at = COALESCE(c.voided_at, CURRENT_TIMESTAMP)
        WHERE (LOWER(TRIM(o.status)) IN ('cotización', 'cotizacion')
               OR o.created_at < ?)
          AND c.status IN ('pending_yard_check', 'earned')`,
      [sinceDate],
    );

    // 2. Sync delivery closed commissions
    // MUST BE: both sold/created this week AND delivered this week!
    const [deliveryRows] = await pool.query<RowDataPacket[]>(
      `SELECT o.id, o.user_id, o.is_yard_sale, o.delivered_at, o.updated_at, o.created_at
         FROM orders o
        WHERE o.deleted_at IS NULL
          AND (o.is_yard_sale = 0 OR o.is_yard_sale IS NULL)
          AND o.user_id IS NOT NULL
          AND (
            (o.delivered_at IS NOT NULL AND o.delivered_at >= ?)
            OR (LOWER(TRIM(o.status)) = 'entregado' AND o.updated_at >= ?)
          )
          AND o.created_at >= ?`,
      [sinceDate, sinceDate, sinceDate],
    );

    for (const row of deliveryRows) {
      const deliveredDate = row.delivered_at ? new Date(row.delivered_at) : (row.updated_at ? new Date(row.updated_at) : new Date());
      await recordDeliveryCommission(pool, {
        orderId: Number(row.id),
        userId: Number(row.user_id),
        isYardSale: Boolean(row.is_yard_sale),
        deliveredAt: deliveredDate,
      });
    }

    // Anular (sin borrar) comisiones de entrega de órdenes anteriores al inicio del programa
    await pool.execute(
      `UPDATE employee_commissions c
         JOIN orders o ON o.id = c.order_id
          SET c.status = 'voided_availability', c.notes = 'outside_program_period',
              c.voided_reason = 'outside_program_period',
              c.voided_at = COALESCE(c.voided_at, CURRENT_TIMESTAMP)
        WHERE c.type = 'delivered_closed'
          AND o.created_at < ?
          AND c.status IN ('pending_yard_check', 'earned')`,
      [sinceDate],
    );

    // 3. Auto-release (after 12h) or void (if canceled by yard)
    await releaseOrVoidYardCommissions(pool, now);

    // 4. Sync commission voiding or deductions for refunded orders
    await syncRefundCommissions(pool, now);

    // 5. Regla de cancelación antes de entrega dentro de 10 días (idempotente)
    await syncCancellationAdjustments(pool, sinceDate, now);
  } catch (err) {
    console.warn('[Commissions] Failed to sync retroactive commissions:', err);
  }
};

/**
 * Processes refund requests on orders and applies commission voiding rules:
 * - Escenario A: Reembolso solicitado en la MISMA semana de entrega (o antes de entrega):
 *   Se descuentan ambas comisiones ($5 venta + $2 cierre).
 * - Escenario B: Reembolso solicitado en una SEMANA POSTERIOR a la entrega:
 *   SOLO se descuentan los $2 del cierre. Los $5 de la venta se conservan intactos.
 */
export const syncRefundCommissions = async (
  pool: Pool,
  now = new Date(),
): Promise<void> => {
  try {
    const [refundRows] = await pool.query<RowDataPacket[]>(
      `SELECT r.id AS refund_id, r.order_id, r.created_at AS refund_created_at, r.status AS refund_status,
              o.delivered_at, o.created_at AS order_created_at
         FROM refund_requests r
         JOIN orders o ON o.id = r.order_id
        WHERE r.status IN ('pending', 'completed')
          AND COALESCE(r.refund_scope, 'purchase') = 'purchase'`,
    );

    for (const row of refundRows) {
      const orderId = Number(row.order_id);
      const refundCreatedAt = row.refund_created_at ? new Date(row.refund_created_at) : now;
      const deliveredAt = row.delivered_at ? new Date(row.delivered_at) : null;
      const refundSql = toSqlDate(refundCreatedAt);

      if (deliveredAt) {
        const deliveryPeriod = payPeriodFor(deliveredAt);
        const refundPeriod = payPeriodFor(refundCreatedAt);
        const isSameWeek = deliveryPeriod.start === refundPeriod.start;

        if (isSameWeek) {
          // Escenario A: Misma semana de entrega -> se descuentan AMBAS comisiones ($5 venta y $2 cierre)
          await pool.execute(
            `UPDATE employee_commissions
                SET status = 'voided_availability', notes = 'voided_refund', voided_at = ?
              WHERE order_id = ?
                AND status IN ('earned', 'pending_yard_check')`,
            [refundSql, orderId],
          );
        } else {
          // Escenario B: Semana posterior a la entrega -> SOLO se descuentan los $2 del cierre
          await pool.execute(
            `UPDATE employee_commissions
                SET status = 'voided_availability', notes = 'voided_refund', voided_at = ?
              WHERE order_id = ?
                AND type = 'delivered_closed'
                AND status IN ('earned', 'pending_yard_check')`,
            [refundSql, orderId],
          );
          // Los $5 de venta NO se descuentan; si estaban marcados como voided_refund, se restauran a earned
          await pool.execute(
            `UPDATE employee_commissions
                SET status = 'earned', notes = NULL, voided_at = NULL
              WHERE order_id = ?
                AND type = 'downpayment_sale'
                AND notes = 'voided_refund'`,
            [orderId],
          );
        }
      } else {
        // Orden no entregada (cancelada o reembolsada en preparación) -> anular comisión de venta
        await pool.execute(
          `UPDATE employee_commissions
              SET status = 'voided_availability', notes = 'voided_refund', voided_at = ?
            WHERE order_id = ?
              AND status IN ('earned', 'pending_yard_check')`,
          [refundSql, orderId],
        );
      }
    }

    // Restaurar comisiones si la solicitud de reembolso fue cancelada o rechazada
    await pool.execute(
      `UPDATE employee_commissions c
          SET c.status = 'earned', c.notes = NULL, c.voided_at = NULL
        WHERE c.notes = 'voided_refund'
          AND NOT EXISTS (
            SELECT 1 FROM refund_requests r
             WHERE r.order_id = c.order_id
               AND r.status IN ('pending', 'completed')
               AND COALESCE(r.refund_scope, 'purchase') = 'purchase'
          )`,
    );
  } catch (err) {
    console.warn('[Commissions] Failed to sync refund commissions:', err);
  }
};

export const getUserCommissionsSummary = async (
  pool: Pool,
  userId: number,
  period: { start: string; end: string },
  now = new Date(),
  options: { skipSync?: boolean } = {},
): Promise<EmployeeCommissionsSummary> => {
  // First, auto-sync and auto-release/void pending commissions since effective start date
  if (!options.skipSync) {
    await syncCommissionsSinceDate(pool, COMMISSIONS_EFFECTIVE_DATE, now);
  }

  const startSql = toSqlDate(new Date(period.start));
  const endSql = toSqlDate(new Date(period.end));

  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT c.id, c.user_id, c.order_id, c.type, c.amount, c.status, c.notes,
            c.available_at, c.earned_at, c.voided_at, c.created_at,
            o.order_code, o.year, o.brand, o.model, o.created_at AS order_created_at,
            cust.first_name, cust.last_name
       FROM employee_commissions c
       JOIN orders o ON o.id = c.order_id
       LEFT JOIN customers cust ON cust.id = o.customer_id
      WHERE c.user_id = ?
        AND (
          (c.status = 'earned' AND c.earned_at >= ? AND c.earned_at <= ?)
          OR (c.status = 'paid' AND c.earned_at >= ? AND c.earned_at <= ?)
          OR c.status = 'pending_yard_check'
          OR (c.status = 'voided_availability' AND c.voided_at >= ? AND c.voided_at <= ?)
        )
        AND (
          c.type != 'delivered_closed'
          OR c.notes = 'voided_refund'
          OR (o.created_at >= ? AND o.created_at <= ?)
        )
      ORDER BY c.created_at DESC`,
    [userId, startSql, endSql, startSql, endSql, startSql, endSql, startSql, endSql],
  );

  const items: EmployeeCommissionItem[] = rows.map((r) => {
    const avail = new Date(r.available_at);
    const msRemaining = avail.getTime() - now.getTime();
    const minutesRemaining = msRemaining > 0 ? Math.ceil(msRemaining / 60_000) : 0;
    const vehicle = [r.year, r.brand, r.model].filter(Boolean).join(' ');
    const customerName = [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || 'Cliente';
    const status: EmployeeCommissionItem['status'] = r.notes === 'voided_refund' ? 'voided_refund' : r.status;

    return {
      id: Number(r.id),
      userId: Number(r.user_id),
      orderId: Number(r.order_id),
      orderCode: String(r.order_code || ''),
      type: r.type,
      amount: Number(r.amount),
      status,
      availableAt: r.available_at ? new Date(r.available_at).toISOString() : '',
      earnedAt: r.earned_at ? new Date(r.earned_at).toISOString() : null,
      voidedAt: r.voided_at ? new Date(r.voided_at).toISOString() : null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : '',
      customerName,
      vehicle,
      minutesRemaining,
    };
  });

  const earnedItems = items.filter((i) => i.status === 'earned');
  const pendingItems = items.filter((i) => i.status === 'pending_yard_check');
  const voidedItems = items.filter((i) => i.status === 'voided_availability' || i.status === 'voided_refund');

  const earnedAmount = Math.round(earnedItems.reduce((acc, i) => acc + i.amount, 0) * 100) / 100;
  const pendingYardAmount = Math.round(pendingItems.reduce((acc, i) => acc + i.amount, 0) * 100) / 100;
  const voidedAmount = Math.round(voidedItems.reduce((acc, i) => acc + i.amount, 0) * 100) / 100;

  return {
    userId,
    periodStart: period.start,
    periodEnd: period.end,
    earnedAmount,
    pendingYardAmount,
    voidedAmount,
    earnedCount: earnedItems.length,
    pendingYardCount: pendingItems.length,
    voidedCount: voidedItems.length,
    items,
  };
};

export const getUserCarryoverDebt = async (
  pool: Pool,
  userId: number,
): Promise<{ totalDebt: number; lastPeriodEnd: string | null }> => {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT carryover_amount, covered_amount, period_end
       FROM employee_penalty_carryover
      WHERE user_id = ? AND status = 'pending'
      ORDER BY id DESC LIMIT 1`,
    [userId],
  );

  if (!rows[0]) return { totalDebt: 0, lastPeriodEnd: null };
  const netDebt = Math.max(0, Number(rows[0].carryover_amount || 0) - Number(rows[0].covered_amount || 0));
  return {
    totalDebt: Math.round(netDebt * 100) / 100,
    lastPeriodEnd: rows[0].period_end ? String(rows[0].period_end) : null,
  };
};

export const saveUserCarryoverDebt = async (
  pool: Pool,
  userId: number,
  periodEnd: string,
  newDebtAmount: number,
  coveredAmount: number,
): Promise<void> => {
  const status = newDebtAmount <= 0 ? 'cleared' : 'pending';
  await pool.execute(
    `INSERT INTO employee_penalty_carryover
       (user_id, period_end, carryover_amount, covered_amount, status)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       carryover_amount = VALUES(carryover_amount),
       covered_amount = VALUES(covered_amount),
       status = VALUES(status),
       updated_at = CURRENT_TIMESTAMP`,
    [userId, periodEnd.slice(0, 32), newDebtAmount, coveredAmount, status],
  );
};

// ============================================================================
// Regla de cancelación antes de entrega dentro de 10 días (ajuste de $5)
// ============================================================================

export const CANCELLATION_SETTING_KEYS = {
  enabled: 'cancellation_discount.enabled',
  amount: 'cancellation_discount.amount',
  days: 'cancellation_discount.days',
  anchor: 'cancellation_discount.anchor',
  exemptYardUnavailable: 'cancellation_discount.exempt_yard_unavailable',
  effectiveFrom: 'cancellation_discount.effective_from',
} as const;

const CANCELLATION_ANCHORS: CancellationAnchor[] = ['sale', 'downpayment_verified', 'scheduled_delivery'];

const parseBooleanSetting = (value: unknown, fallback: boolean): boolean => {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'si', 'sí', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
};

export const readCancellationRule = async (
  db: Pool | PoolConnection,
): Promise<CancellationRuleConfig & { exemptYardUnavailable: boolean }> => {
  const defaults = {
    ...DEFAULT_CANCELLATION_RULE,
    exemptYardUnavailable: true,
  };
  try {
    const [rows] = await db.query<RowDataPacket[]>(
      `SELECT setting_key, setting_value FROM app_settings
        WHERE setting_key LIKE 'cancellation_discount.%'`,
    );
    if (!Array.isArray(rows) || rows.length === 0) return defaults;
    const map = new Map<string, string>();
    for (const row of rows) map.set(String(row.setting_key), String(row.setting_value ?? ''));
    const amount = Number(map.get(CANCELLATION_SETTING_KEYS.amount));
    const days = Number(map.get(CANCELLATION_SETTING_KEYS.days));
    const anchorRaw = map.get(CANCELLATION_SETTING_KEYS.anchor) || 'sale';
    const anchor = CANCELLATION_ANCHORS.includes(anchorRaw as CancellationAnchor)
      ? anchorRaw as CancellationAnchor
      : 'sale';
    const effectiveFromRaw = map.get(CANCELLATION_SETTING_KEYS.effectiveFrom)?.trim() || null;
    const effectiveFrom = effectiveFromRaw && Number.isFinite(new Date(effectiveFromRaw).getTime())
      ? effectiveFromRaw
      : null;
    return {
      enabled: parseBooleanSetting(map.get(CANCELLATION_SETTING_KEYS.enabled), defaults.enabled),
      discountAmount: Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) / 100 : defaults.discountAmount,
      windowDays: Number.isFinite(days) && days >= 0 ? Math.floor(days) : defaults.windowDays,
      anchor,
      effectiveFrom,
      exemptYardUnavailable: parseBooleanSetting(map.get(CANCELLATION_SETTING_KEYS.exemptYardUnavailable), true),
    };
  } catch (err) {
    console.warn('[Commissions] Could not read cancellation rule settings, using defaults:', err);
    return defaults;
  }
};

export const saveCancellationRule = async (
  db: Pool | PoolConnection,
  patch: Partial<CancellationRuleConfig & { exemptYardUnavailable: boolean }>,
  updatedBy?: number | null,
): Promise<void> => {
  const entries: Array<[string, string]> = [];
  if (patch.enabled !== undefined) entries.push([CANCELLATION_SETTING_KEYS.enabled, patch.enabled ? '1' : '0']);
  if (patch.discountAmount !== undefined) entries.push([CANCELLATION_SETTING_KEYS.amount, Number(patch.discountAmount).toFixed(2)]);
  if (patch.windowDays !== undefined) entries.push([CANCELLATION_SETTING_KEYS.days, String(Math.max(0, Math.floor(Number(patch.windowDays))))]);
  if (patch.anchor !== undefined) entries.push([CANCELLATION_SETTING_KEYS.anchor, patch.anchor]);
  if (patch.exemptYardUnavailable !== undefined) entries.push([CANCELLATION_SETTING_KEYS.exemptYardUnavailable, patch.exemptYardUnavailable ? '1' : '0']);
  if (patch.effectiveFrom !== undefined) entries.push([CANCELLATION_SETTING_KEYS.effectiveFrom, patch.effectiveFrom || '']);
  for (const [key, value] of entries) {
    await db.execute(
      `INSERT INTO app_settings (setting_key, setting_value, updated_by)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
      [key, value, updatedBy ?? null],
    );
  }
};

export interface ApplyOrderCancellationParams {
  orderId: number;
  reason?: string | null;
  actorId?: number | null;
  source?: string;
  cancelledAt?: Date | string | null;
  force?: boolean;
}

export interface ApplyOrderCancellationResult {
  applies: boolean;
  amount: number;
  adjustmentCreated: boolean;
  commissionAction: 'none' | 'void_pending' | 'adjustment' | 'skip_voided';
  daysSinceAnchor: number | null;
  reason: string;
}

const parseWorkflowData = (value: unknown): Record<string, unknown> => {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' ? value as Record<string, unknown> : {};
};

/**
 * Servicio central de cancelación: se llama dentro de la misma transacción que
 * cambia la orden a Cancelado. Aplica la regla de $5 una sola vez y conserva
 * el historial de comisiones (solo anula pendientes o crea un ajuste débito).
 */
export const applyOrderCancellation = async (
  db: Pool | PoolConnection,
  params: ApplyOrderCancellationParams,
): Promise<ApplyOrderCancellationResult> => {
  const empty = (reason: string): ApplyOrderCancellationResult => ({
    applies: false,
    amount: 0,
    adjustmentCreated: false,
    commissionAction: 'none',
    daysSinceAnchor: null,
    reason,
  });

  const orderId = Number(params.orderId);
  if (!orderId) return empty('invalid_order');

  const [orderRows] = await db.query<RowDataPacket[]>(
    `SELECT o.id, o.order_code, o.user_id, o.status, o.is_yard_sale, o.created_at,
            o.downpayment_verified_at, o.delivered_at, o.workflow_data,
            o.promised_delivery_date, o.updated_at,
            (SELECT MAX(so.created_at) FROM status_orders so
              WHERE so.order_id = o.id
                AND LOWER(TRIM(so.status)) IN ('cancelado', 'cancelada')) AS canceled_at,
            u.role AS user_role
       FROM orders o
       LEFT JOIN users u ON u.id = o.user_id
      WHERE o.id = ? AND o.deleted_at IS NULL
      LIMIT 1`,
    [orderId],
  );
  const order = orderRows?.[0];
  if (!order) return empty('order_not_found');

  const status = String(order.status || '').toLowerCase().trim();
  const isCanceled = ['cancelado', 'cancelada', 'reembolsado'].includes(status) || params.force === true;
  if (!isCanceled) return empty('order_not_canceled');

  const rule = await readCancellationRule(db);
  const workflowData = parseWorkflowData(order.workflow_data);
  if (Boolean(order.is_yard_sale) || isYardEmployee(order.user_role)) {
    return empty('yard_excluded');
  }
  if (!order.user_id) return empty('missing_advisor');
  if (order.delivered_at) return empty('already_delivered');

  const userId = Number(order.user_id);
  const [commissionRows] = await db.query<RowDataPacket[]>(
    `SELECT id, type, status, notes, paid_at, settlement_id, earned_at
       FROM employee_commissions
      WHERE order_id = ? AND type IN ('downpayment_sale', 'delivered_closed')`,
    [orderId],
  );
  const commissions = Array.isArray(commissionRows) ? commissionRows : [];
  const downpayment = commissions.find((row) => row.type === 'downpayment_sale');
  const delivery = commissions.find((row) => row.type === 'delivered_closed');
  const downpaymentStatus = downpayment ? String(downpayment.status || '') : '';

  let commissionAction: ApplyOrderCancellationResult['commissionAction'] = 'none';
  let adjustmentCreated = false;

  // No hubo entrega: una comisión de entrega errónea se anula, nunca se suma al ajuste de $5.
  if (delivery && ['pending_yard_check', 'earned'].includes(String(delivery.status || ''))) {
    await db.execute(
      `UPDATE employee_commissions
          SET status = 'voided_availability', notes = 'voided_cancellation',
              voided_reason = 'cancellation_10d', voided_at = COALESCE(voided_at, CURRENT_TIMESTAMP)
        WHERE id = ? AND status IN ('pending_yard_check', 'earned')`,
      [Number(delivery.id)],
    );
  }

  const voidDownpayment = async (reason: string, notes: string, fromStatus: string): Promise<boolean> => {
    if (!downpayment || downpaymentStatus !== fromStatus) return false;
    const [res] = await db.execute<ResultSetHeader>(
      `UPDATE employee_commissions
          SET status = 'voided_availability', notes = ?, voided_reason = ?,
              voided_at = COALESCE(voided_at, CURRENT_TIMESTAMP)
        WHERE id = ? AND status = ?`,
      [notes, reason, Number(downpayment.id), fromStatus],
    );
    return Number(res?.affectedRows || 0) > 0;
  };
  const voidPending = (reason: string, notes: string) => voidDownpayment(reason, notes, 'pending_yard_check');

  // Excepción por indisponibilidad de yarda: no hay descuento de $5; el pendiente se anula.
  if (rule.exemptYardUnavailable && workflowData.yardPieceUnavailable === true) {
    if (await voidPending('yard_unavailable', 'voided_availability')) commissionAction = 'void_pending';
    return { ...empty('yard_unavailable_exempt'), commissionAction };
  }

  // Si ya está anulada o reembolsada, no se duplica el descuento.
  if (
    downpaymentStatus === 'voided_availability'
    || downpaymentStatus === 'voided_refund'
    || String(downpayment?.notes || '') === 'voided_refund'
  ) {
    return empty('commission_already_voided');
  }

  const anchorDate = rule.anchor === 'downpayment_verified'
    ? (order.downpayment_verified_at || order.created_at)
    : rule.anchor === 'scheduled_delivery'
      ? (order.promised_delivery_date || order.created_at)
      : order.created_at;

  const rawCancelledAt = params.cancelledAt || order.canceled_at || order.updated_at || new Date();
  const cancelledAt = rawCancelledAt instanceof Date ? rawCancelledAt : new Date(rawCancelledAt);
  const evaluation = evaluateCancellationDiscount({
    cancelledAt,
    anchorAt: anchorDate,
    deliveredAt: order.delivered_at,
    isYardSale: Boolean(order.is_yard_sale),
    config: {
      enabled: rule.enabled,
      windowDays: rule.windowDays,
      discountAmount: rule.discountAmount,
      anchor: rule.anchor,
      effectiveFrom: rule.effectiveFrom,
    },
  });

  if (!evaluation.applies) {
    // Aunque la regla no aplique (día 11, desactivada o anterior a effective_from),
    // una comisión pendiente de una orden cancelada nunca entra a nómina.
    if (await voidPending('cancellation', 'voided_cancellation')) commissionAction = 'void_pending';
    return { ...empty(evaluation.reason), commissionAction, daysSinceAnchor: evaluation.daysSinceAnchor };
  }

  const alreadyPaid = downpaymentStatus === 'paid' || Boolean(downpayment?.paid_at) || Boolean(downpayment?.settlement_id);
  const earnedAt = downpayment?.earned_at ? new Date(downpayment.earned_at) : null;
  const periodAtCancellation = payPeriodFor(cancelledAt);
  const earnedThisOpenPeriod = !alreadyPaid
    && downpaymentStatus === 'earned'
    && earnedAt !== null
    && !Number.isNaN(earnedAt.getTime())
    && earnedAt.getTime() >= new Date(periodAtCancellation.start).getTime();

  // 1. $5 pendiente o ganado dentro del periodo abierto (aún no pagable): se anula.
  if (downpayment && downpaymentStatus === 'pending_yard_check') {
    if (await voidPending('cancellation_10d', 'voided_cancellation')) commissionAction = 'void_pending';
  } else if (earnedThisOpenPeriod) {
    if (await voidDownpayment('cancellation_10d', 'voided_cancellation', 'earned')) commissionAction = 'void_pending';
  } else if (downpayment && (downpaymentStatus === 'earned' || alreadyPaid)) {
    // 2. $5 ganado de un periodo pagable o ya pagado: ajuste débito idempotente de $5.
    const period = payPeriodFor(new Date());
    const periodStartSql = toSqlDate(new Date(period.start));
    const periodEndSql = toSqlDate(new Date(period.end));
    const reasonText = (params.reason || 'Cancelación antes de entrega dentro de 10 días').slice(0, 500);
    const referenceKey = `cancel10d:order:${orderId}`;
    const metadata = JSON.stringify({
      evaluation: evaluation.reason,
      daysSinceAnchor: evaluation.daysSinceAnchor,
      anchor: rule.anchor,
      windowDays: rule.windowDays,
      source: params.source || 'order_cancel',
      commissionId: Number(downpayment.id),
      commissionStatus: downpaymentStatus,
    });
    const [result] = await db.execute(
      `INSERT INTO payroll_adjustments
         (user_id, order_id, commission_id, adjustment_type, direction, amount,
          period_start, period_end, status, reason, reference_key, metadata, created_by)
       VALUES (?, ?, ?, 'cancellation_10d', 'debit', ?, ?, ?, 'pending', ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE reference_key = reference_key`,
      [
        userId,
        orderId,
        Number(downpayment.id),
        evaluation.amount,
        periodStartSql,
        periodEndSql,
        reasonText,
        referenceKey,
        metadata,
        params.actorId ?? null,
      ],
    );
    adjustmentCreated = Number((result as { affectedRows?: number })?.affectedRows || 0) > 0;
    commissionAction = 'adjustment';
  } else if (!downpayment) {
    commissionAction = 'none';
  } else {
    commissionAction = 'skip_voided';
  }

  return {
    applies: true,
    amount: evaluation.amount,
    adjustmentCreated,
    commissionAction,
    daysSinceAnchor: evaluation.daysSinceAnchor,
    reason: evaluation.reason,
  };
};

export interface CreditAdjustmentParams {
  userId: number;
  amount: number;
  adjustmentType: string;
  referenceKey: string;
  reason: string;
  metadata?: Record<string, unknown>;
  orderId?: number | null;
  commissionId?: number | null;
  actorId?: number | null;
  periodEnd?: Date | null;
}

/**
 * Crea un crédito idempotente a favor del empleado (apelaciones aprobadas después
 * del cierre, anulaciones tardías). Se aplica en la siguiente nómina oficial.
 */
export const createPayrollCreditAdjustment = async (
  db: Pool | PoolConnection,
  params: CreditAdjustmentParams,
): Promise<{ id: number | null; created: boolean; amount: number }> => {
  const amount = Math.round(Math.max(0, Number(params.amount || 0)) * 100) / 100;
  if (!amount) return { id: null, created: false, amount: 0 };
  const period = payPeriodFor(new Date());
  const periodEndDate = params.periodEnd || new Date(period.end);
  const [result] = await db.execute<ResultSetHeader>(
    `INSERT INTO payroll_adjustments
       (user_id, order_id, commission_id, adjustment_type, direction, amount,
        period_start, period_end, status, reason, reference_key, metadata, created_by)
     VALUES (?, ?, ?, ?, 'credit', ?, ?, ?, 'pending', ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE reference_key = reference_key`,
    [
      params.userId,
      params.orderId ?? null,
      params.commissionId ?? null,
      params.adjustmentType,
      amount,
      toSqlDate(new Date(period.start)),
      toSqlDate(periodEndDate),
      params.reason.slice(0, 500),
      params.referenceKey.slice(0, 160),
      JSON.stringify(params.metadata || {}),
      params.actorId ?? null,
    ],
  );
  const created = Number(result?.affectedRows || 0) > 0;
  let id: number | null = created ? Number(result.insertId || 0) || null : null;
  if (!id) {
    const [rows] = await db.query<RowDataPacket[]>(
      'SELECT id FROM payroll_adjustments WHERE reference_key = ? LIMIT 1',
      [params.referenceKey.slice(0, 160)],
    );
    id = rows[0] ? Number(rows[0].id) : null;
  }
  return { id, created, amount };
};

/**
 * Recuperación idempotente para cancelaciones ocurridas antes de existir el hook
 * transaccional o si el servidor estuvo caído. Solo procesa órdenes canceladas
 * no entregadas dentro de los últimos 90 días.
 */
export const syncCancellationAdjustments = async (
  pool: Pool,
  sinceDate = COMMISSIONS_EFFECTIVE_DATE,
  now = new Date(),
): Promise<void> => {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT o.id,
            COALESCE(
              (SELECT MAX(so.created_at) FROM status_orders so
                WHERE so.order_id = o.id
                  AND LOWER(TRIM(so.status)) IN ('cancelado', 'cancelada')),
              o.updated_at
            ) AS canceled_at
       FROM orders o
      WHERE o.deleted_at IS NULL
        AND LOWER(TRIM(o.status)) IN ('cancelado', 'cancelada')
        AND o.delivered_at IS NULL
        AND (o.is_yard_sale = 0 OR o.is_yard_sale IS NULL)
        AND o.created_at >= ?
        AND o.created_at >= DATE_SUB(?, INTERVAL 90 DAY)
      ORDER BY o.id DESC
      LIMIT 300`,
    [sinceDate, toSqlDate(now)],
  );
  for (const row of rows) {
    try {
      await applyOrderCancellation(pool, {
        orderId: Number(row.id),
        cancelledAt: row.canceled_at ? new Date(row.canceled_at) : now,
        source: 'sync_cancellations',
        reason: 'Cancelación antes de entrega dentro de 10 días',
      });
    } catch (err) {
      console.warn('[Commissions] Failed to sync cancellation adjustment for order', row.id, err);
    }
  }
};
