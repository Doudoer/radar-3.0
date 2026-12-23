import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  PENALTY_PERCENT_PER_UNIT,
  payPeriodFor,
  latestCutoff,
  localDateKey,
  postDeliveryAccrual,
  readyPieceAccrual,
  summarizePenalties,
  isPenaltyEligibleRole,
  type PenaltyPause,
} from '../utils/penalties';
import { ACK_NOTIFICATION_CUTOFF, POST_DELIVERY_FOLLOWUP_CUTOFF } from '../utils/orderWorkflow';
import { settleEmployeeCompensation, type EmployeeCommissionsSummary, type EmployeeSettlementSummary } from '../utils/commissions';
import {
  DEFAULT_EXCHANGE_FEE_RATE,
  roundMoney,
  type PayrollAdjustmentInput,
} from '../utils/payroll';
import {
  consumeManualEntriesForSettlement,
  loadPendingManualEntries,
} from './payrollManualEntries';
import {
  COMMISSIONS_EFFECTIVE_DATE,
  getUserCommissionsSummary,
  getUserCarryoverDebt,
  saveUserCarryoverDebt,
  syncCommissionsSinceDate,
} from './commissions';
import { isDuringPbxBusinessHours, parseRejectedExts, resolveUserPbxExtensions } from './pbxCalls';

const LOOKBACK_DAYS = 90;
const OPEN_CLAIM_STATUSES = ['Pending', 'In Process'];

export interface PenaltySettings {
  enabled: boolean;
  enabledSince: string | null;
  accrualSince: string | null;
  updatedAt: string | null;
  updatedBy: number | null;
}

export interface PenaltySourceSummary {
  source: 'post_delivery' | 'ready_piece' | 'ack_notification' | 'claim' | 'call_missed' | 'call_rejected';
  units: number;
  percent: number;
  amount: number;
}

export interface PenaltyAppealInfo {
  id: number;
  category: string;
  reason: string;
  evidenceUrls: string[];
  status: 'pending' | 'approved' | 'rejected';
  resolutionNote?: string | null;
  reviewedBy?: number | null;
  reviewedByName?: string | null;
  reviewedAt?: string | null;
  createdAt: string;
  deadlineAt?: string | null;
  originalPenaltyStatus?: string | null;
  resolutionAction?: string | null;
  creditAdjustmentId?: number | null;
}

export interface PenaltyOrderLine extends PenaltySourceSummary {
  id: number;
  orderId: number;
  orderCode: string;
  customerName: string;
  date: string | null;
  nextDueDate: string | null;
  status: string;
  appeal?: PenaltyAppealInfo | null;
  deadlineAt?: string | null;
}

export interface PenaltyHistoryEntry {
  periodEnd: string;
  units: number;
  percent: number;
  amount: number;
  cutAt: string;
  status: string;
}

export interface PayrollAdjustmentView {
  id: number;
  adjustmentType: string;
  direction: 'debit' | 'credit';
  amount: number;
  status: string;
  reason: string;
  periodEnd: string | null;
  orderId: number | null;
  createdAt: string | null;
}

export interface UserPenaltySnapshot {
  userId: number;
  weeklySalary: number | null;
  rate: number;
  enabled: boolean;
  period: { start: string; end: string; label: string; cutoffLabel: string };
  open: { units: number; percent: number; amount: number; lines: PenaltySourceSummary[] };
  appealed?: { units: number; percent: number; amount: number; count: number };
  details: PenaltyOrderLine[];
  history: PenaltyHistoryEntry[];
  commissions?: EmployeeCommissionsSummary;
  carryoverDebt?: { totalDebt: number; lastPeriodEnd: string | null };
  settlement?: EmployeeSettlementSummary;
  adjustments?: PayrollAdjustmentView[];
  manualFaults?: { amount: number; count: number; pausedCount: number; pausedAmount: number };
  mode?: 'official' | 'advance';
}

const toSqlDate = (date: Date) => date.toISOString().slice(0, 19).replace('T', ' ');

const parseDate = (value: unknown): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const parseWorkflowData = (value: unknown): Record<string, unknown> => {
  if (!value) return {};
  if (typeof value === 'object') return value as Record<string, unknown>;
  try {
    return JSON.parse(String(value));
  } catch {
    return {};
  }
};

const customerName = (row: RowDataPacket) =>
  [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || 'Cliente';

const salaryForRow = (row: RowDataPacket): number | null =>
  row.weekly_salary === null || row.weekly_salary === undefined ? null : Number(row.weekly_salary);

const lookbackStart = (now: Date): Date =>
  new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);

export const PAYROLL_MANUAL_FAULT_EFFECTIVE_SINCE = COMMISSIONS_EFFECTIVE_DATE;

export const getUserManualFaultsForPeriod = async (
  pool: Pool,
  userId: number,
  range: { start: Date; end: Date },
  options: { includeUnsettledBeforeStart?: boolean } = {},
): Promise<{ amount: number; count: number; pausedCount: number; pausedAmount: number }> => {
  try {
    const startSql = toSqlDate(range.start);
    const endSql = toSqlDate(range.end);
    const lowerBound = options.includeUnsettledBeforeStart ? PAYROLL_MANUAL_FAULT_EFFECTIVE_SINCE : startSql;
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT f.amount,
              EXISTS (
                SELECT 1 FROM fault_appeals fa
                 WHERE fa.fault_id = f.id AND fa.status = 'pendiente'
              ) AS appeal_pending
         FROM employee_faults f
        WHERE f.user_id = ?
          AND f.status = 'activa'
          AND COALESCE(f.effective_at, CONCAT(f.fault_date, ' 12:00:00')) >= ?
          AND COALESCE(f.effective_at, CONCAT(f.fault_date, ' 12:00:00')) <= ?
          ${options.includeUnsettledBeforeStart ? 'AND f.settlement_id IS NULL' : ''}`,
      [userId, lowerBound, endSql],
    );
    let amount = 0;
    let count = 0;
    let pausedAmount = 0;
    let pausedCount = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      const value = Number(row.amount || 0);
      if (Number(row.appeal_pending) === 1) {
        pausedAmount += value;
        pausedCount += 1;
        continue;
      }
      amount += value;
      count += 1;
    }
    return {
      amount: Math.round(amount * 100) / 100,
      count,
      pausedAmount: Math.round(pausedAmount * 100) / 100,
      pausedCount,
    };
  } catch {
    return { amount: 0, count: 0, pausedAmount: 0, pausedCount: 0 };
  }
};

export const listUserPendingAdjustments = async (
  pool: Pool,
  userId: number,
  upToPeriodEnd?: Date,
): Promise<PayrollAdjustmentView[]> => {
  try {
    const params: (string | number)[] = [userId];
    let endFilter = '';
    if (upToPeriodEnd) {
      endFilter = 'AND (period_end IS NULL OR period_end <= ?)';
      params.push(toSqlDate(upToPeriodEnd));
    }
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id, adjustment_type, direction, amount, status, reason, period_end, order_id, created_at
         FROM payroll_adjustments
        WHERE user_id = ? AND status = 'pending' ${endFilter}
        ORDER BY id ASC`,
      params,
    );
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      id: Number(row.id),
      adjustmentType: String(row.adjustment_type || ''),
      direction: row.direction === 'credit' ? 'credit' : 'debit',
      amount: Number(row.amount || 0),
      status: String(row.status || 'pending'),
      reason: String(row.reason || ''),
      periodEnd: parseDate(row.period_end),
      orderId: row.order_id ? Number(row.order_id) : null,
      createdAt: parseDate(row.created_at),
    }));
  } catch {
    return [];
  }
};

export const readPenaltySettings = async (pool: Pool): Promise<PenaltySettings> => {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT setting_key, setting_value, updated_at, updated_by FROM app_settings WHERE setting_key IN (?, ?, ?)',
    ['penalties.enabled', 'penalties.enabled_since', 'penalties.accrual_since'],
  );
  const map = new Map(rows.map(row => [String(row.setting_key), row]));
  const enabled = String(map.get('penalties.enabled')?.setting_value ?? '1') === '1';
  return {
    enabled,
    enabledSince: parseDate(map.get('penalties.enabled_since')?.setting_value),
    accrualSince: parseDate(map.get('penalties.accrual_since')?.setting_value),
    updatedAt: parseDate(map.get('penalties.enabled')?.updated_at),
    updatedBy: map.get('penalties.enabled')?.updated_by ? Number(map.get('penalties.enabled').updated_by) : null,
  };
};

export const writePenaltySettings = async (pool: Pool, enabled: boolean, userId: number, now = new Date()) => {
  const current = await readPenaltySettings(pool);
  if (current.enabled === enabled) return current;
  await pool.execute(
    "INSERT INTO app_settings (setting_key, setting_value, updated_by) VALUES ('penalties.enabled', ?, ?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value), updated_by=VALUES(updated_by)",
    [enabled ? '1' : '0', userId],
  );
  if (enabled) {
    const since = now.toISOString().slice(0, 19).replace('T', ' ');
    await pool.execute(
      "INSERT INTO app_settings (setting_key, setting_value, updated_by) VALUES ('penalties.enabled_since', ?, ?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value), updated_by=VALUES(updated_by)",
      [since, userId],
    );
  }
  return readPenaltySettings(pool);
};

const ensureAccrualSince = async (pool: Pool, settings: PenaltySettings, now: Date): Promise<string> => {
  if (settings.accrualSince) return settings.accrualSince;
  const since = now.toISOString().slice(0, 19).replace('T', ' ');
  await pool.execute(
    "INSERT INTO app_settings (setting_key, setting_value) VALUES ('penalties.accrual_since', ?) ON DUPLICATE KEY UPDATE setting_value=setting_value",
    [since],
  );
  return new Date(`${since.replace(' ', 'T')}Z`).toISOString();
};

export interface PbxPenaltyConfig {
  timeZone: string;
  startHour: number;
  endHour: number;
  missedCallScope: 'ringing' | 'all';
  missedCallGroupExtensions: string[];
}

export const readPbxPenaltyConfig = async (pool: Pool): Promise<PbxPenaltyConfig> => {
  const defaults: PbxPenaltyConfig = {
    timeZone: 'America/Tegucigalpa',
    startHour: 8,
    endHour: 17,
    missedCallScope: 'ringing',
    missedCallGroupExtensions: [],
  };
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT setting_key, setting_value FROM app_settings WHERE setting_key LIKE 'pbx.%'`,
    );
    const map = new Map<string, string>();
    for (const row of Array.isArray(rows) ? rows : []) {
      map.set(String(row.setting_key), String(row.setting_value ?? ''));
    }
    const timeZone = map.get('pbx.business_hours_timezone')?.trim() || defaults.timeZone;
    const parsedStart = Number(map.get('pbx.business_hours_start'));
    const parsedEnd = Number(map.get('pbx.business_hours_end'));
    const scope = map.get('pbx.missed_call_scope')?.trim().toLowerCase() === 'all' ? 'all' : 'ringing';
    const group = (map.get('pbx.missed_call_group_extensions') || '')
      .split(',')
      .map((ext) => ext.trim())
      .filter(Boolean);
    return {
      timeZone,
      startHour: Number.isFinite(parsedStart) && parsedStart >= 0 && parsedStart <= 23 ? Math.floor(parsedStart) : defaults.startHour,
      endHour: Number.isFinite(parsedEnd) && parsedEnd >= 1 && parsedEnd <= 24 ? Math.floor(parsedEnd) : defaults.endHour,
      missedCallScope: scope,
      missedCallGroupExtensions: group,
    };
  } catch {
    return defaults;
  }
};

const evidencePauses = async (pool: Pool, now: Date): Promise<Map<string, PenaltyPause[]>> => {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT order_id, task, status, created_at, reviewed_at FROM followup_evidence
      WHERE created_at >= ? AND (status = 'pending' OR reviewed_at IS NOT NULL)`,
    [toSqlDate(lookbackStart(now))],
  );
  const pauses = new Map<string, PenaltyPause[]>();
  const sourceForTask = (task: string) =>
    task.startsWith('post_')
      ? 'post_delivery'
      : task === 'ready_piece'
        ? 'ready_piece'
        : task === 'ack_notification' || task === 'ack' || task.startsWith('ack_')
          ? 'ack_notification'
          : task === 'claim'
            ? 'claim'
            : null;
  for (const row of rows) {
    const source = sourceForTask(String(row.task));
    if (!source || row.status === 'approved') continue;
    const from = parseDate(row.created_at);
    if (!from) continue;
    const key = `${Number(row.order_id)}:${source}`;
    const list = pauses.get(key) || [];
    list.push({ from, to: row.status === 'rejected' ? parseDate(row.reviewed_at) : null });
    pauses.set(key, list);
  }
  return pauses;
};

const userRows = async (pool: Pool) => {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT id, name, role, weekly_salary FROM users WHERE deleted_at IS NULL',
  );
  return new Map(rows.map(row => [Number(row.id), row]));
};

const dueDateFor = (row: RowDataPacket, source: string, milestone: number) => {
  const base = parseDate(source === 'claim' ? row.claim_piece_ready_at : row.yard_piece_ready_at);
  if (!base) return null;
  if (source === 'post_delivery') {
    const date = new Date(base);
    date.setUTCDate(date.getUTCDate() + milestone);
    return date.toISOString();
  }
  return new Date(new Date(base).getTime() + 86_400_000).toISOString();
};

interface AccrualCase {
  orderId: number;
  orderCode: string;
  customerName: string;
  source: PenaltySourceSummary['source'];
  referenceKey: string;
  units: number;
  userId: number;
  date: string | null;
  nextDueDate: string | null;
}

/**
 * Internal and exempt numbers that must NEVER generate call penalties.
 * Specifically includes internal extension numbers, short extension codes,
 * and test/internal lines: 169014, 9844004618, and 4356607634.
 */
export const isExemptFromCallPenalties = (
  callerNumber: string | null | undefined,
  callerName?: string | null,
  direction?: string | null,
  userExtensions?: Set<string>,
): boolean => {
  if (direction === 'internal' || direction === 'outbound') return true;

  const raw = String(callerNumber || '').trim();
  const rawName = String(callerName || '').trim();
  if (!raw && !rawName) return true;

  const digits = raw.replace(/\D/g, '');
  const digitsName = rawName.replace(/\D/g, '');

  // 1. Direct checks for internal lines / test numbers: 169014, 9844004618, and 4356607634
  if (raw === '169014' || rawName.includes('169014') || digits === '169014' || digitsName.includes('169014')) {
    return true;
  }
  if (digits.endsWith('9844004618') || digitsName.endsWith('9844004618')) {
    return true;
  }
  if (digits.endsWith('4356607634') || digitsName.endsWith('4356607634')) {
    return true;
  }

  // 2. Known user PBX extensions (e.g. 201, 202, 204, 501)
  if (userExtensions) {
    if (userExtensions.has(raw)) return true;
    if (digits.length <= 4 && userExtensions.has(digits)) return true;
  }

  // 3. Any internal extension format (<= 4 digits)
  if (digits.length >= 2 && digits.length <= 4) {
    return true;
  }

  return false;
};

/**
 * Anula amonestaciones automáticas y arrastre de puestos que no son asesores/vendedores.
 */
export const cleanIneligibleRolePenalties = async (pool: Pool): Promise<number> => {
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT id, role FROM users WHERE deleted_at IS NULL',
    );
    const ineligibleIds = (Array.isArray(rows) ? rows : [])
      .filter(row => !isPenaltyEligibleRole(String(row.role || '')))
      .map(row => Number(row.id))
      .filter(id => id > 0);
    if (!ineligibleIds.length) return 0;

    const placeholders = ineligibleIds.map(() => '?').join(',');
    const [penaltyResult] = await pool.execute<ResultSetHeader>(
      `UPDATE order_penalties
          SET status = 'void',
              notes = COALESCE(notes, ?)
        WHERE user_id IN (${placeholders})
          AND status IN ('pending', 'verified', 'liquidated')`,
      ['Anulada: el puesto no genera amonestaciones automáticas', ...ineligibleIds],
    );
    await pool.execute(
      `UPDATE employee_penalty_carryover
          SET status = 'cleared', updated_at = CURRENT_TIMESTAMP
        WHERE user_id IN (${placeholders}) AND status = 'pending'`,
      ineligibleIds,
    );
    return Number(penaltyResult.affectedRows || 0);
  } catch (err) {
    console.warn('[Penalties] Failed to clean ineligible role penalties:', err);
    return 0;
  }
};

/**
 * Removes and cleans up any existing penalties in order_penalties generated by
 * exempt or internal numbers (169014, 9844004618, 4356607634, internal extensions).
 */
export const cleanExemptCallPenalties = async (pool: Pool): Promise<number> => {
  try {
    const [result] = await pool.execute<ResultSetHeader>(
      `DELETE FROM order_penalties
        WHERE source IN ('call_missed', 'call_rejected')
          AND (
            reference_key LIKE '%169014%'
            OR reference_key LIKE '%9844004618%'
            OR reference_key LIKE '%4356607634%'
            OR SUBSTRING_INDEX(SUBSTRING_INDEX(reference_key, '-', 2), '-', -1) IN (
              SELECT CAST(id AS CHAR) FROM pbx_call_logs
               WHERE caller_number LIKE '%169014%'
                  OR caller_number LIKE '%9844004618%'
                  OR caller_number LIKE '%4356607634%'
                  OR REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(caller_number, ''), '-', ''), ' ', ''), '(', ''), ')', '') LIKE '%4356607634%'
                  OR caller_name LIKE '%169014%'
                  OR caller_name LIKE '%9844004618%'
                  OR caller_name LIKE '%4356607634%'
                  OR direction = 'internal'
                  OR CHAR_LENGTH(caller_number) <= 4
            )
          )`,
    );
    return result.affectedRows || 0;
  } catch (err) {
    console.warn('[Penalties] Failed to delete exempt call penalties:', err);
    return 0;
  }
};

export const syncPenalties = async (pool: Pool, now = new Date()): Promise<void> => {
  const settings = await readPenaltySettings(pool);
  const cutoff = latestCutoff(now);
  await pool.execute(
    `UPDATE order_penalties SET status='liquidated', liquidated_at=period_end
      WHERE status='pending' AND period_end <= ?
        AND NOT EXISTS (
          SELECT 1 FROM penalty_appeals pa
           WHERE pa.penalty_id = order_penalties.id AND pa.status = 'pending'
        )
        AND NOT (
          source = 'post_delivery'
          AND order_id IN (SELECT id FROM orders WHERE followup_closed_at IS NOT NULL)
        )`,
    [toSqlDate(cutoff)],
  );
  await cleanIneligibleRolePenalties(pool);
  if (!settings.enabled) return;

  // Anular automáticamente cualquier amonestación post-entrega pendiente en órdenes donde la pieza
  // ya fue verificada como instalada y funcionando correctamente (installed_ok).
  await pool.execute(
    `UPDATE order_penalties p
        JOIN orders o ON o.id = p.order_id
        SET p.status = 'void',
            p.notes = COALESCE(p.notes, 'Seguimiento cerrado: pieza instalada y funcionando correctamente')
      WHERE p.source = 'post_delivery'
        AND p.status = 'pending'
        AND (
          o.followup_closed_at IS NOT NULL
          OR EXISTS (
            SELECT 1 FROM order_workflow_events e
             WHERE e.order_id = o.id
               AND e.task LIKE 'post_%'
               AND e.part_status = 'installed_ok'
               AND e.outcome = 'completed'
          )
          OR EXISTS (
            SELECT 1 FROM order_delivery_followups df
             WHERE df.order_id = o.id
               AND df.part_status = 'installed_ok'
          )
        )`,
  ).catch(() => {});

  const accrualSince = await ensureAccrualSince(pool, settings, now);
  const accrualStart = new Date(accrualSince);
  const period = payPeriodFor(now);
  const periodStart = new Date(period.start);
  const periodEnd = new Date(period.end);
  const pauses = await evidencePauses(pool, now);
  const pausedObligations = new Set<string>();
  const mergePause = (key: string, pause: PenaltyPause) => {
    const list = pauses.get(key) || [];
    list.push(pause);
    pauses.set(key, list);
  };
  // Pausas por apelaciones: el contador se detiene mientras la apelación está pendiente
  // y, si se rechaza, reanuda desde la revisión (no retroactivamente).
  try {
    const [appealRows] = await pool.query<RowDataPacket[]>(
      `SELECT p.order_id, p.reference_key, p.source, pa.status, pa.created_at, pa.reviewed_at
         FROM penalty_appeals pa
         JOIN order_penalties p ON p.id = pa.penalty_id
        WHERE pa.status = 'pending' OR pa.reviewed_at IS NOT NULL`,
    );
    for (const row of appealRows) {
      const orderId = Number(row.order_id || 0);
      const source = String(row.source || '');
      if (!orderId || !source) continue;
      if (row.status === 'approved') continue;
      const from = parseDate(row.created_at);
      if (!from) continue;
      mergePause(`${orderId}:${source}`, { from, to: row.status === 'rejected' ? parseDate(row.reviewed_at) : null });
      if (row.status === 'pending') {
        pausedObligations.add(`${orderId}:${String(row.reference_key || '')}`);
      }
    }
  } catch {
    // Mocks antiguos o tabla aún no migrada
  }
  const users = await userRows(pool);
  const cases: AccrualCase[] = [];
  const since = lookbackStart(now);

  const [postRows] = await pool.query<RowDataPacket[]>(
    `SELECT o.id AS order_id, o.order_code, o.user_id, o.delivered_at, o.followup_closed_at,
            f.advisor_id AS followup_user_id, c.first_name, c.last_name
       FROM orders o
       LEFT JOIN order_followup_assignments f ON f.order_id=o.id
       LEFT JOIN customers c ON c.id=o.customer_id
      WHERE o.deleted_at IS NULL AND LOWER(TRIM(o.status))='entregado'
        AND o.delivered_at IS NOT NULL AND o.delivered_at > ? AND o.delivered_at >= ?
        AND o.followup_closed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM order_workflow_events e WHERE e.order_id=o.id AND e.task='post_14' AND e.outcome='completed')
        AND NOT EXISTS (SELECT 1 FROM order_workflow_events e WHERE e.order_id=o.id AND e.task LIKE 'post_%' AND e.part_status='installed_ok' AND e.outcome='completed')
        AND NOT EXISTS (SELECT 1 FROM order_delivery_followups df WHERE df.order_id=o.id AND df.part_status='installed_ok')`,
    [toSqlDate(new Date(POST_DELIVERY_FOLLOWUP_CUTOFF)), toSqlDate(since)],
  );
  for (const row of postRows) {
    const userId = Number(row.followup_user_id || row.user_id || 0);
    if (!userId) continue;
    const deliveredAt = parseDate(row.delivered_at);
    if (!deliveredAt) continue;
    const start = new Date(deliveredAt).getTime() > accrualStart.getTime() ? deliveredAt : accrualStart.toISOString();
    const accrual = postDeliveryAccrual({
      deliveredAt: start,
      asOf: now,
      closedAt: parseDate(row.followup_closed_at),
      paused: pauses.get(`${Number(row.order_id)}:post_delivery`),
    });
    if (!accrual.totalUnits) continue;
    const delivered = new Date(deliveredAt);
    for (const milestone of [3, 7, 14] as const) {
      const units = milestone === 3 ? accrual.day3 : milestone === 7 ? accrual.day7 : accrual.day14Daily + accrual.day14OneTime;
      if (!units) continue;
      cases.push({
        orderId: Number(row.order_id),
        orderCode: String(row.order_code || ''),
        customerName: customerName(row),
        source: 'post_delivery',
        referenceKey: `post_${milestone}`,
        units,
        userId,
        date: deliveredAt,
        nextDueDate: dueDateFor({ ...row, delivered_at: deliveredAt }, 'post_delivery', milestone),
      });
    }
  }

  const [readyRows] = await pool.query<RowDataPacket[]>(
    `SELECT o.id AS order_id, o.order_code, o.user_id, o.yard_piece_ready_at, o.yard_piece_ready_ack_at,
            o.followup_closed_at, f.advisor_id AS followup_user_id, c.first_name, c.last_name
       FROM orders o
       LEFT JOIN order_followup_assignments f ON f.order_id=o.id
       LEFT JOIN customers c ON c.id=o.customer_id
      WHERE o.deleted_at IS NULL AND o.yard_piece_ready=1 AND o.yard_piece_ready_at IS NOT NULL
        AND o.yard_piece_ready_ack_at IS NULL AND o.followup_closed_at IS NULL
        AND LOWER(TRIM(o.status)) IN ('pagado','en preparación','en preparacion')
        AND o.yard_piece_ready_at >= ?
        AND NOT EXISTS (SELECT 1 FROM order_workflow_events e WHERE e.order_id=o.id AND e.task='prepare' AND e.outcome='completed')`,
    [toSqlDate(since)],
  );
  for (const row of readyRows) {
    const userId = Number(row.followup_user_id || row.user_id || 0);
    if (!userId) continue;
    const readyAt = parseDate(row.yard_piece_ready_at);
    if (!readyAt) continue;
    const start = new Date(readyAt).getTime() > accrualStart.getTime() ? readyAt : accrualStart.toISOString();
    const units = readyPieceAccrual({
      startedAt: start,
      asOf: now,
      closedAt: parseDate(row.followup_closed_at) || parseDate(row.yard_piece_ready_ack_at),
      paused: pauses.get(`${Number(row.order_id)}:ready_piece`),
    });
    if (!units) continue;
    cases.push({
      orderId: Number(row.order_id),
      orderCode: String(row.order_code || ''),
      customerName: customerName(row),
      source: 'ready_piece',
      referenceKey: `ready_piece-${localDateKey(new Date(readyAt))}`,
      units,
      userId,
      date: readyAt,
      nextDueDate: dueDateFor(row, 'ready_piece', 1),
    });
  }

  const [ackRows] = await pool.query<RowDataPacket[]>(
    `SELECT o.id AS order_id, o.order_code, o.user_id, o.created_at, o.downpayment_verified_at,
            o.followup_closed_at, f.advisor_id AS followup_user_id, c.first_name, c.last_name
       FROM orders o
       LEFT JOIN order_followup_assignments f ON f.order_id=o.id
       LEFT JOIN customers c ON c.id=o.customer_id
       LEFT JOIN order_confirmation_rollout r ON r.order_id=o.id
      WHERE o.deleted_at IS NULL
        AND o.created_at >= ?
        AND o.followup_closed_at IS NULL
        AND COALESCE(r.confirmation_policy, 'documented') <> 'preapproved'
        AND (o.downpayment_verified = 1 OR LOWER(TRIM(o.status)) IN ('pagado', 'espera de confirmación', 'espera de confirmacion'))
        AND NOT EXISTS (
          SELECT 1 FROM order_workflow_events e
           WHERE e.order_id=o.id AND e.task='ack' AND e.outcome='completed' AND e.evidence LIKE '%ack-notification-v1%'
        )`,
    [toSqlDate(new Date(ACK_NOTIFICATION_CUTOFF))],
  );
  for (const row of ackRows) {
    const userId = Number(row.followup_user_id || row.user_id || 0);
    if (!userId) continue;
    const paidAt = parseDate(row.downpayment_verified_at) || parseDate(row.created_at);
    if (!paidAt) continue;
    const start = new Date(paidAt).getTime() > accrualStart.getTime() ? paidAt : accrualStart.toISOString();
    const units = readyPieceAccrual({
      startedAt: start,
      asOf: now,
      closedAt: parseDate(row.followup_closed_at),
      paused: pauses.get(`${Number(row.order_id)}:ack_notification`),
      graceHours: 24,
    });
    if (!units) continue;
    cases.push({
      orderId: Number(row.order_id),
      orderCode: String(row.order_code || ''),
      customerName: customerName(row),
      source: 'ack_notification',
      referenceKey: `ack_notification-${localDateKey(new Date(paidAt))}`,
      units,
      userId,
      date: paidAt,
      nextDueDate: null,
    });
  }

  const [claimRows] = await pool.query<RowDataPacket[]>(
    `SELECT cl.id AS claim_id, cl.assigned_user_id, cl.resolved_at,
            o.id AS order_id, o.order_code, o.user_id, o.workflow_data, o.followup_closed_at,
            c.first_name, c.last_name
       FROM claims cl
       JOIN orders o ON o.id=cl.order_id
       LEFT JOIN customers c ON c.id=o.customer_id
      WHERE cl.deleted_at IS NULL AND cl.status IN (?)
        AND o.deleted_at IS NULL AND LOWER(TRIM(o.status))='reclamo'
        AND o.workflow_data IS NOT NULL`,
    [OPEN_CLAIM_STATUSES],
  );
  for (const row of claimRows) {
    const data = parseWorkflowData(row.workflow_data);
    if (data.claimPieceReady !== true) continue;
    const readyAt = parseDate(data.claimPieceReadyAt);
    if (!readyAt) continue;
    const userId = Number(row.assigned_user_id || row.user_id || 0);
    if (!userId) continue;
    const start = new Date(readyAt).getTime() > accrualStart.getTime() ? readyAt : accrualStart.toISOString();
    const units = readyPieceAccrual({
      startedAt: start,
      asOf: now,
      closedAt: parseDate(row.followup_closed_at) || parseDate(row.resolved_at),
      paused: pauses.get(`${Number(row.order_id)}:claim`),
    });
    if (!units) continue;
    cases.push({
      orderId: Number(row.order_id),
      orderCode: String(row.order_code || ''),
      customerName: customerName(row),
      source: 'claim',
      referenceKey: `claim-${Number(row.claim_id)}-${localDateKey(new Date(readyAt))}`,
      units,
      userId,
      date: readyAt,
      nextDueDate: dueDateFor({ ...row, claim_piece_ready_at: readyAt }, 'claim', 1),
    });
  }

  // --- PBX Inbound Call Penalties (Missed & Rejected - Business Hours Only) ---
  try {
    // First, remove any historical penalties from exempt numbers
    await cleanExemptCallPenalties(pool);

    const pbxConfig = await readPbxPenaltyConfig(pool);
    const callScanStart = accrualStart.getTime() > periodStart.getTime() ? accrualStart : periodStart;

    const [callRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, caller_number, caller_name, direction, destination, queue_name, answered_by_ext, rejected_by_exts,
              status, started_at
         FROM pbx_call_logs
        WHERE direction = 'inbound' AND started_at >= ? AND started_at <= ?`,
      [toSqlDate(callScanStart), toSqlDate(now)],
    );

    const [extUserRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, name, pbx_extension, pbx_extensions, role FROM users
        WHERE deleted_at IS NULL AND ((pbx_extension IS NOT NULL AND pbx_extension <> '') OR (pbx_extensions IS NOT NULL AND pbx_extensions <> ''))`,
    );
    const userByExt = new Map<string, number>();
    const allKnownExtensions = new Set<string>();
    const callCenterAdvisorSet = new Set<number>();
    for (const ur of extUserRows) {
      const rawExt = (ur.pbx_extensions && String(ur.pbx_extensions).trim()) ? ur.pbx_extensions : ur.pbx_extension;
      const exts = resolveUserPbxExtensions(ur.name, rawExt);
      const uId = Number(ur.id);
      for (const ext of exts) {
        userByExt.set(ext, uId);
        allKnownExtensions.add(ext);
        if (ext !== '501' && isPenaltyEligibleRole(ur.role)) {
          callCenterAdvisorSet.add(uId);
        }
      }
    }
    const callCenterAdvisors = [...callCenterAdvisorSet];
    const configuredGroupUsers = pbxConfig.missedCallGroupExtensions
      .map(ext => userByExt.get(ext))
      .filter((id): id is number => Boolean(id));

    for (const call of callRows) {
      if (!call.started_at) continue;
      const callDate = new Date(call.started_at);
      // Strict rule: Penalties apply ONLY within business hours. Outside business hours = 0 penalty.
      if (!isDuringPbxBusinessHours(callDate, pbxConfig)) continue;

      // Strict rule: Calls from internal numbers, 169014, 9844004618, and 4356607634 never generate penalties
      if (isExemptFromCallPenalties(call.caller_number, call.caller_name, call.direction, allKnownExtensions)) {
        continue;
      }

      const callId = Number(call.id);
      const callerNum = String(call.caller_number || call.caller_name || 'Desconocido');
      const callDateIso = callDate.toISOString();
      const answeredByUserId = call.answered_by_ext ? userByExt.get(String(call.answered_by_ext).trim()) : undefined;

      // 1. Calls rejected / hung up while ringing (deduplicated per advisor & skipped if advisor answered on another ext)
      const rejectedExts = parseRejectedExts(call.rejected_by_exts);
      const penalizedRejectedUsers = new Set<number>();
      for (const rejExt of rejectedExts) {
        if (rejExt === '501') continue;
        const targetUserId = userByExt.get(rejExt);
        if (!targetUserId) continue;
        if (answeredByUserId && targetUserId === answeredByUserId) continue;
        if (penalizedRejectedUsers.has(targetUserId)) continue;
        penalizedRejectedUsers.add(targetUserId);
        cases.push({
          orderId: 0,
          orderCode: `CALL-${callId}`,
          customerName: `Llamada colgada (${rejExt}): ${callerNum}`,
          source: 'call_rejected',
          referenceKey: `call_rej-${callId}-${rejExt}`,
          units: 1,
          userId: targetUserId,
          date: callDateIso,
          nextDueDate: null,
        });
      }

      // 2. Missed total call (nobody answered)
      const wasAnswered = call.status === 'answered' || call.status === 'ended' || Boolean(call.answered_by_ext);
      if (call.status === 'missed' && !wasAnswered) {
        // Regla D6: solo extensiones que timbraron (rechazadas/destino) o grupo configurado.
        // El modo 'all' queda solo si administración lo configura explícitamente.
        const ringingUserIds = new Set<number>();
        for (const ext of rejectedExts) {
          if (ext === '501') continue;
          const uid = userByExt.get(ext);
          if (uid && uid !== answeredByUserId) ringingUserIds.add(uid);
        }
        const destinationExt = String(call.destination || '').trim();
        if (destinationExt && destinationExt !== '501') {
          const uid = userByExt.get(destinationExt);
          if (uid && uid !== answeredByUserId) ringingUserIds.add(uid);
        }
        let targetUserIds: number[] = [...ringingUserIds];
        if (targetUserIds.length === 0 && configuredGroupUsers.length > 0) {
          targetUserIds = configuredGroupUsers;
        }
        if (pbxConfig.missedCallScope === 'all') {
          targetUserIds = callCenterAdvisors;
        }
        targetUserIds = [...new Set(targetUserIds)].filter(uid => callCenterAdvisorSet.has(uid));
        for (const advisorId of targetUserIds) {
          cases.push({
            orderId: 0,
            orderCode: `CALL-${callId}`,
            customerName: `Llamada no contestada en horario: ${callerNum}`,
            source: 'call_missed',
            referenceKey: `call_miss-${callId}-${advisorId}`,
            units: 1,
            userId: advisorId,
            date: callDateIso,
            nextDueDate: null,
          });
        }
      }
    }
  } catch {
    // Si la tabla pbx_call_logs no existe o está mockeada parcialmente en pruebas unitarias
  }

  interface ExistingObligationRow {
    id: number;
    order_id: number;
    reference_key: string;
    units: number;
    period_end: string;
    status: string;
    weekly_salary: number | null;
    weekly_salary_snapshot: number | null;
    accrued_units_total: number;
    billed_units_total: number;
  }
  const obligations = new Map<string, ExistingObligationRow[]>();
  try {
    const [existingRows] = await pool.query<RowDataPacket[]>(
      `SELECT id, order_id, reference_key, units, period_end, status,
              weekly_salary, weekly_salary_snapshot, accrued_units_total, billed_units_total
         FROM order_penalties
        WHERE period_end >= ? AND period_end <= ?
          AND status IN ('pending', 'verified', 'liquidated', 'void')`,
      [toSqlDate(lookbackStart(now)), toSqlDate(periodEnd)],
    );
    for (const row of Array.isArray(existingRows) ? existingRows : []) {
      const key = `${Number(row.order_id)}:${String(row.reference_key)}`;
      const list = obligations.get(key) || [];
      list.push({
        id: Number(row.id || 0),
        order_id: Number(row.order_id || 0),
        reference_key: String(row.reference_key || ''),
        units: Number(row.units || 0),
        period_end: parseDate(row.period_end) || String(row.period_end || ''),
        status: String(row.status || 'pending'),
        weekly_salary: row.weekly_salary === null || row.weekly_salary === undefined ? null : Number(row.weekly_salary),
        weekly_salary_snapshot: row.weekly_salary_snapshot === null || row.weekly_salary_snapshot === undefined
          ? null
          : Number(row.weekly_salary_snapshot),
        accrued_units_total: Number(row.accrued_units_total || 0),
        billed_units_total: Number(row.billed_units_total || 0),
      });
      obligations.set(key, list);
    }
  } catch {
    // Pruebas unitarias sin tabla/consulta simulada: se comporta como primera facturación.
  }

  for (const entry of cases) {
    const user = users.get(entry.userId);
    if (!user || !isPenaltyEligibleRole(String(user.role || ''))) continue;
    const obligationKey = `${entry.orderId}:${entry.referenceKey}`;
    if (pausedObligations.has(obligationKey)) continue;

    const rows = obligations.get(obligationKey) || [];
    // Una obligación anulada (void) no vuelve a generarse.
    if (rows.some(row => row.status === 'void')) continue;

    const currentPeriodTime = periodEnd.getTime();
    const currentRow = rows.find(row => row.period_end && new Date(row.period_end).getTime() === currentPeriodTime);
    if (currentRow && ['liquidated', 'void', 'rejected'].includes(currentRow.status)) continue;

    const priorRows = rows.filter(row => {
      const time = row.period_end ? new Date(row.period_end).getTime() : 0;
      return time > 0 && time < currentPeriodTime && ['pending', 'verified', 'liquidated'].includes(row.status);
    });
    let alreadyBilled = 0;
    for (const row of priorRows) {
      alreadyBilled = Math.max(alreadyBilled, row.billed_units_total, row.accrued_units_total, row.units);
    }
    const deltaUnits = Math.max(0, Math.round(entry.units - alreadyBilled));
    if (deltaUnits <= 0) continue;

    const rate = PENALTY_PERCENT_PER_UNIT;
    const currentSalary = salaryForRow(user);
    const previousSnapshot = rows.find(row => row.weekly_salary_snapshot !== null)?.weekly_salary_snapshot;
    const previousSalary = rows.find(row => row.weekly_salary !== null)?.weekly_salary;
    const frozenSalary = previousSnapshot !== undefined
      ? previousSnapshot
      : previousSalary !== undefined
        ? previousSalary
        : currentSalary;
    const summary = summarizePenalties(frozenSalary, rate, [{ source: entry.source, units: deltaUnits }]);
    const percent = summary.percent;
    const amount = Math.round(Number(frozenSalary || 0) * (percent / 100) * 100) / 100;
    const periodEndSql = toSqlDate(periodEnd);

    await pool.execute(
      `INSERT INTO order_penalties
         (order_id,user_id,source,reference_key,units,rate,percent,weekly_salary,amount,period_start,period_end,cutoff_at,status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending')
       ON DUPLICATE KEY UPDATE
         user_id=IF(status NOT IN ('liquidated','void','rejected'), VALUES(user_id), user_id),
         units=IF(status NOT IN ('liquidated','void','rejected'), VALUES(units), units),
         rate=IF(status NOT IN ('liquidated','void','rejected'), VALUES(rate), rate),
         percent=IF(status NOT IN ('liquidated','void','rejected'), VALUES(percent), percent),
         weekly_salary=IF(status NOT IN ('liquidated','void','rejected'), VALUES(weekly_salary), weekly_salary),
         amount=IF(status NOT IN ('liquidated','void','rejected'), VALUES(amount), amount),
         status=IF(status IN ('liquidated','void','rejected'), status, 'pending'),
         updated_at=CURRENT_TIMESTAMP`,
      [entry.orderId, entry.userId, entry.source, entry.referenceKey, deltaUnits, rate, percent, frozenSalary, amount,
        toSqlDate(periodStart), periodEndSql, toSqlDate(cutoff)],
    );

    // Columnas de ledger incremental (migración 054): acumulado y facturado hasta este corte.
    try {
      await pool.execute(
        `UPDATE order_penalties
            SET weekly_salary_snapshot = COALESCE(weekly_salary_snapshot, ?),
                accrued_units_total = ?, billed_units_total = ?
          WHERE order_id = ? AND reference_key = ? AND period_end = ? AND status = 'pending'`,
        [frozenSalary, Math.round(entry.units), alreadyBilled + deltaUnits, entry.orderId, entry.referenceKey, periodEndSql],
      );
    } catch {
      // Compatibilidad con esquemas/mocks previos a la migración 054
    }
  }

};

let lastSyncAt = 0;

export const syncPenaltiesThrottled = async (pool: Pool, now = new Date(), minIntervalMs = 60_000) => {
  if (Date.now() - lastSyncAt < minIntervalMs) return;
  lastSyncAt = Date.now();
  try {
    await syncPenalties(pool, now);
  } catch (err) {
    console.warn('[Penalties] syncPenalties failed in background:', err);
  }
};

export const getUserPenaltySnapshot = async (pool: Pool, userId: number, now = new Date()): Promise<UserPenaltySnapshot> => {
  const settings = await readPenaltySettings(pool);
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT id, role, weekly_salary FROM users WHERE id=? AND deleted_at IS NULL LIMIT 1',
    [userId],
  );
  const user = rows[0];
  const penaltyEligible = user ? isPenaltyEligibleRole(String(user.role || '')) : true;
  const salary = user ? salaryForRow(user) : null;
  const rate = PENALTY_PERCENT_PER_UNIT;
  const period = payPeriodFor(now);
  const cutoff = latestCutoff(now);

  let detailRows: RowDataPacket[] = [];
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT p.id, p.source, p.reference_key, p.units, p.percent, p.amount, p.period_end, p.cutoff_at, p.status,
              p.order_id, o.order_code, c.first_name, c.last_name, o.delivered_at,
              o.yard_piece_ready_at, o.workflow_data,
              pa.id AS appeal_id, pa.category AS appeal_category, pa.reason AS appeal_reason,
              pa.evidence_urls AS appeal_evidence_urls, pa.status AS appeal_status,
              pa.resolution_note AS appeal_resolution_note, pa.reviewed_by AS appeal_reviewed_by,
              pa.reviewed_at AS appeal_reviewed_at, pa.created_at AS appeal_created_at,
              pa.deadline_at AS appeal_deadline_at, p.created_at AS penalty_created_at,
              pa.resolution_action AS appeal_resolution_action, pa.credit_adjustment_id AS appeal_credit_adjustment_id,
              u_rev.name AS appeal_reviewer_name
         FROM order_penalties p
         LEFT JOIN orders o ON o.id=p.order_id
         LEFT JOIN customers c ON c.id=o.customer_id
         LEFT JOIN penalty_appeals pa ON pa.penalty_id=p.id
         LEFT JOIN users u_rev ON u_rev.id=pa.reviewed_by
        WHERE p.user_id=? AND p.period_end=?
        ORDER BY p.amount DESC, p.id DESC`,
      [userId, toSqlDate(new Date(period.end))],
    );
    detailRows = rows;
  } catch {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT p.id, p.source, p.reference_key, p.units, p.percent, p.amount, p.period_end, p.cutoff_at, p.status,
              p.order_id, o.order_code, c.first_name, c.last_name, o.delivered_at,
              o.yard_piece_ready_at, o.workflow_data
         FROM order_penalties p
         LEFT JOIN orders o ON o.id=p.order_id
         LEFT JOIN customers c ON c.id=o.customer_id
        WHERE p.user_id=? AND p.period_end=?
        ORDER BY p.amount DESC, p.id DESC`,
      [userId, toSqlDate(new Date(period.end))],
    );
    detailRows = rows;
  }
  if (!penaltyEligible) detailRows = [];
  const details: PenaltyOrderLine[] = detailRows
    .filter(row => (row.status !== 'void' && row.status !== 'rejected')
      || (row.status === 'void' && Boolean(row.appeal_id) && String(row.appeal_status || '') === 'approved'))
    .map(row => {
      const data = parseWorkflowData(row.workflow_data);
      const isCall = row.source === 'call_missed' || row.source === 'call_rejected';
      const fallbackName = row.source === 'call_rejected'
        ? 'Llamada rechazada por asesor'
        : isCall
          ? 'Llamada no contestada en horario'
          : 'Cliente';
      const orderCode = String(row.order_code || (isCall ? row.reference_key : ''));
      const customer = row.order_id > 0 ? customerName(row) : fallbackName;

      let appeal: PenaltyAppealInfo | null = null;
      if (row.appeal_id) {
        let evUrls: string[] = [];
        try {
          evUrls = typeof row.appeal_evidence_urls === 'string'
            ? JSON.parse(row.appeal_evidence_urls)
            : Array.isArray(row.appeal_evidence_urls) ? row.appeal_evidence_urls : [];
        } catch {
          evUrls = [];
        }
        appeal = {
          id: Number(row.appeal_id),
          category: String(row.appeal_category || 'other'),
          reason: String(row.appeal_reason || ''),
          evidenceUrls: evUrls,
          status: (row.appeal_status as any) || 'pending',
          resolutionNote: row.appeal_resolution_note ? String(row.appeal_resolution_note) : null,
          reviewedBy: row.appeal_reviewed_by ? Number(row.appeal_reviewed_by) : null,
          reviewedByName: row.appeal_reviewer_name ? String(row.appeal_reviewer_name) : null,
          reviewedAt: parseDate(row.appeal_reviewed_at),
          createdAt: parseDate(row.appeal_created_at) || new Date().toISOString(),
          deadlineAt: parseDate(row.appeal_deadline_at),
          resolutionAction: row.appeal_resolution_action ? String(row.appeal_resolution_action) : null,
          creditAdjustmentId: row.appeal_credit_adjustment_id ? Number(row.appeal_credit_adjustment_id) : null,
        };
      }

      const effectiveStatus = appeal?.status === 'pending' ? 'appealed' : String(row.status || 'pending');
      const deadlineAt = parseDate(row.appeal_deadline_at);
      const pendingAppealDeadline = !appeal && ['pending', 'verified', 'liquidated'].includes(String(row.status || ''))
        ? new Date(new Date(row.penalty_created_at || row.created_at || row.cutoff_at || period.end).getTime() + 5 * 86_400_000).toISOString()
        : null;

      return {
        id: Number(row.id || 0),
        source: row.source,
        units: Number(row.units),
        percent: Number(row.percent),
        amount: Number(row.amount),
        orderId: Number(row.order_id || 0),
        orderCode,
        customerName: customer,
        date: parseDate(
          row.source === 'claim'
            ? data.claimPieceReadyAt
            : row.source === 'ready_piece'
              ? row.yard_piece_ready_at
              : row.delivered_at || row.cutoff_at,
        ),
        nextDueDate: null,
        status: effectiveStatus,
        appeal,
        deadlineAt: appeal ? deadlineAt : pendingAppealDeadline,
      };
    });

  const activeDetails = details.filter(line => line.status !== 'appealed' && line.status !== 'void' && line.status !== 'rejected');
  const appealedDetails = details.filter(line => line.status === 'appealed');

  const open = summarizePenalties(salary, rate, (['post_delivery', 'ready_piece', 'ack_notification', 'claim', 'call_missed', 'call_rejected'] as const).map(source => ({
    source,
    units: activeDetails.filter(line => line.source === source).reduce((total, line) => total + line.units, 0),
  })));

  const appealedUnits = appealedDetails.reduce((t, l) => t + l.units, 0);
  const appealedPercent = Math.round(appealedUnits * rate * 100) / 100;
  const appealed = {
    units: appealedUnits,
    percent: appealedPercent,
    amount: Math.round(appealedDetails.reduce((t, l) => t + l.amount, 0) * 100) / 100,
    count: appealedDetails.length,
  };

  // Commissions, manual faults, adjustments, previous carryover debt and salary-protected settlement
  let commissions: EmployeeCommissionsSummary | undefined;
  let carryoverDebt: { totalDebt: number; lastPeriodEnd: string | null } = { totalDebt: 0, lastPeriodEnd: null };
  let settlement: EmployeeSettlementSummary | undefined;
  let adjustments: PayrollAdjustmentView[] = [];
  let manualFaults: { amount: number; count: number; pausedCount: number; pausedAmount: number } = {
    amount: 0,
    count: 0,
    pausedCount: 0,
    pausedAmount: 0,
  };

  const periodStartDate = new Date(period.start);
  const periodEndDate = new Date(period.end);
  const prevPeriodRange = {
    start: new Date(periodStartDate.getTime() - 7 * 86_400_000).toISOString(),
    end: new Date(periodEndDate.getTime() - 7 * 86_400_000).toISOString(),
  };
  const currentPeriodRange = { start: period.start, end: period.end };
  const currentPeriodDates = { start: periodStartDate, end: periodEndDate };

  manualFaults = await getUserManualFaultsForPeriod(pool, userId, currentPeriodDates, { includeUnsettledBeforeStart: true });
  adjustments = await listUserPendingAdjustments(pool, userId, periodEndDate);

  try {
    // Current week commissions (accumulated in Week W, to be paid in Week W+1):
    // Se omite el re-sync masivo porque syncPenaltiesThrottled ya sincronizó antes de pedir el snapshot.
    commissions = await getUserCommissionsSummary(pool, userId, currentPeriodRange, now, { skipSync: true });
    carryoverDebt = penaltyEligible
      ? await getUserCarryoverDebt(pool, userId)
      : { totalDebt: 0, lastPeriodEnd: null };
    const pendingManual = await loadPendingManualEntries(pool, userId, periodEndDate);

    // Previous week commissions (Week W-1, payable in this week's settlement):
    // Las comisiones solo aplican a partir del 23 de noviembre de 2026.
    let prevCommissions = { earnedAmount: 0 } as EmployeeCommissionsSummary;
    try {
      const isPrevPeriodEligible = new Date(prevPeriodRange.start).getTime() >= new Date('2026-11-23T00:00:00Z').getTime();
      prevCommissions = isPrevPeriodEligible
        ? await getUserCommissionsSummary(pool, userId, prevPeriodRange, now, { skipSync: true })
        : { earnedAmount: 0, pendingYardAmount: 0, voidedAmount: 0, items: [] } as EmployeeCommissionsSummary;
    } catch {
      // Sin historial de comisiones (tests o tablas aún no inicializadas)
    }

    settlement = settleEmployeeCompensation(
      salary,
      prevCommissions.earnedAmount, // payable this week from previous week
      open.amount,
      carryoverDebt.totalDebt,
      commissions.earnedAmount, // accrued this week to be paid next week
      {
        mode: 'official',
        manualFaults: manualFaults.amount,
        adjustments: adjustments.map((adjustment) => ({
          adjustmentType: adjustment.adjustmentType,
          direction: adjustment.direction,
          amount: adjustment.amount,
          status: adjustment.status,
        })),
        pendingYardCommissions: commissions.pendingYardAmount,
        advances: pendingManual.advancesAvailable,
        pendingCredits: pendingManual.pendingCreditsAvailable,
      },
    );
  } catch {
    // Si la tabla de comisiones no está inicializada o mockeada en tests
  }

  const [historyRows] = await pool.query<RowDataPacket[]>(
    `SELECT period_end, SUM(units) AS units, SUM(amount) AS amount, MAX(cutoff_at) AS cutoff_at, status
       FROM order_penalties
      WHERE user_id=? AND period_end <= ? AND status IN ('liquidated','pending')
      GROUP BY period_end, status
      ORDER BY period_end DESC
      LIMIT 16`,
    [userId, toSqlDate(cutoff)],
  );
  const history: PenaltyHistoryEntry[] = penaltyEligible
    ? historyRows.map(row => ({
      periodEnd: parseDate(row.period_end) || '',
      units: Number(row.units),
      percent: Number((Number(row.units) * rate).toFixed(2)),
      amount: Number(row.amount),
      cutAt: parseDate(row.cutoff_at) || '',
      status: String(row.status),
    }))
    : [];

  return {
    userId,
    weeklySalary: salary,
    rate,
    enabled: settings.enabled,
    period: {
      start: period.start,
      end: period.end,
      label: `Sábado ${localDateKey(new Date(period.end)).slice(8, 10)}`,
      cutoffLabel: `Se descuenta el sábado ${localDateKey(new Date(period.end)).slice(8, 10)} a las 6:00 p. m.`,
    },
    open,
    appealed,
    details,
    history,
    commissions,
    carryoverDebt,
    settlement,
    adjustments,
    manualFaults,
    mode: 'official',
  };
};

// ============================================================================
// Cierre oficial de nómina: sábado 18:00 America/Tegucigalpa
// ============================================================================

export interface PayrollFinalizationResult {
  periodStart: string;
  periodEnd: string;
  finalized: number;
  skippedExisting: number;
  totalNetPayout: number;
  totalFinalPayout: number;
}

export const finalizePayPeriod = async (
  pool: Pool,
  periodEndInput: Date,
  options: { closedBy?: number | null; now?: Date } = {},
): Promise<PayrollFinalizationResult> => {
  const periodEnd = new Date(periodEndInput);
  const periodStart = new Date(periodEnd.getTime() - 7 * 86_400_000);
  const payableStart = new Date(periodStart.getTime() - 7 * 86_400_000);
  const payableEnd = periodStart;
  const periodStartSql = toSqlDate(periodStart);
  const periodEndSql = toSqlDate(periodEnd);
  const payableStartSql = toSqlDate(payableStart);
  const payableEndSql = toSqlDate(payableEnd);

  const [userList] = await pool.query<RowDataPacket[]>(
    `SELECT id, name, role, weekly_salary
       FROM users
      WHERE active = 1 AND deleted_at IS NULL AND role != 'vendedor_yarda'
      ORDER BY id`,
  );

  let finalized = 0;
  let skippedExisting = 0;
  let totalNetPayout = 0;
  let totalFinalPayout = 0;

  for (const userRow of Array.isArray(userList) ? userList : []) {
    const userId = Number(userRow.id);
    if (!userId) continue;
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [existing] = await connection.query<RowDataPacket[]>(
        `SELECT id FROM payroll_settlements
          WHERE user_id = ? AND period_start = ? AND period_end = ? AND mode = 'official'
          LIMIT 1 FOR UPDATE`,
        [userId, periodStartSql, periodEndSql],
      );
      if (existing.length > 0) {
        await connection.rollback();
        skippedExisting += 1;
        continue;
      }

      const salary = salaryForRow(userRow);
      const penaltyEligible = isPenaltyEligibleRole(String(userRow.role || ''));

      let penaltyRows: RowDataPacket[] = [];
      if (penaltyEligible) {
        const [rows] = await connection.query<RowDataPacket[]>(
          `SELECT p.amount
             FROM order_penalties p
            WHERE p.user_id = ? AND p.period_end = ?
              AND p.status IN ('pending', 'verified', 'liquidated')
              AND NOT EXISTS (
                SELECT 1 FROM penalty_appeals pa
                 WHERE pa.penalty_id = p.id AND pa.status = 'pending'
              )`,
          [userId, periodEndSql],
        );
        penaltyRows = Array.isArray(rows) ? rows : [];
      }
      const automaticPenalties = Math.round(penaltyRows
        .reduce((sum, row) => sum + Number(row.amount || 0), 0) * 100) / 100;

      const [adjustmentRows] = await connection.query<RowDataPacket[]>(
        `SELECT id, adjustment_type, direction, amount, status, reason, period_end, order_id, created_at
           FROM payroll_adjustments
          WHERE user_id = ? AND status = 'pending'
            AND (period_end IS NULL OR period_end <= ?)
          ORDER BY id ASC
          FOR UPDATE`,
        [userId, periodEndSql],
      );
      const adjustmentViews: PayrollAdjustmentView[] = (Array.isArray(adjustmentRows) ? adjustmentRows : []).map((row) => ({
        id: Number(row.id),
        adjustmentType: String(row.adjustment_type || ''),
        direction: row.direction === 'credit' ? 'credit' : 'debit',
        amount: Number(row.amount || 0),
        status: String(row.status || 'pending'),
        reason: String(row.reason || ''),
        periodEnd: parseDate(row.period_end),
        orderId: row.order_id ? Number(row.order_id) : null,
        createdAt: parseDate(row.created_at),
      }));
      const adjustmentIds = adjustmentViews.map((adjustment) => adjustment.id).filter((id) => id > 0);

      const [faultRows] = await connection.query<RowDataPacket[]>(
        `SELECT f.id, f.amount
           FROM employee_faults f
          WHERE f.user_id = ? AND f.status = 'activa'
            AND f.settlement_id IS NULL
            AND COALESCE(f.effective_at, CONCAT(f.fault_date, ' 12:00:00')) >= ?
            AND COALESCE(f.effective_at, CONCAT(f.fault_date, ' 12:00:00')) <= ?
            AND NOT EXISTS (
              SELECT 1 FROM fault_appeals fa
               WHERE fa.fault_id = f.id AND fa.status = 'pendiente'
            )`,
        [userId, PAYROLL_MANUAL_FAULT_EFFECTIVE_SINCE, periodEndSql],
      );
      const faultIds = (Array.isArray(faultRows) ? faultRows : []).map((row) => Number(row.id));
      const manualFaults = Math.round((Array.isArray(faultRows) ? faultRows : [])
        .reduce((sum, row) => sum + Number(row.amount || 0), 0) * 100) / 100;

      let carryoverRows: RowDataPacket[] = [];
      if (penaltyEligible) {
        const [rows] = await connection.query<RowDataPacket[]>(
          `SELECT carryover_amount, covered_amount
             FROM employee_penalty_carryover
            WHERE user_id = ? AND status = 'pending'
            ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [userId],
        );
        carryoverRows = Array.isArray(rows) ? rows : [];
      }
      const priorCarryover = carryoverRows[0]
        ? Math.round(Math.max(0, Number(carryoverRows[0].carryover_amount || 0) - Number(carryoverRows[0].covered_amount || 0)) * 100) / 100
        : 0;

      const currentCommissions = await getUserCommissionsSummary(
        pool,
        userId,
        { start: periodStart.toISOString(), end: periodEnd.toISOString() },
        options.now || periodEnd,
        { skipSync: true },
      );
      const payableCommissions = await getUserCommissionsSummary(
        pool,
        userId,
        { start: payableStart.toISOString(), end: payableEnd.toISOString() },
        options.now || periodEnd,
        { skipSync: true },
      );

      const pendingManual = await loadPendingManualEntries(connection, userId, periodEnd, { lock: true });

      const settlement = settleEmployeeCompensation(
        salary,
        payableCommissions.earnedAmount,
        automaticPenalties,
        priorCarryover,
        currentCommissions.earnedAmount,
        {
          mode: 'official',
          manualFaults,
          adjustments: adjustmentViews.map((adjustment) => ({
            adjustmentType: adjustment.adjustmentType,
            direction: adjustment.direction,
            amount: adjustment.amount,
            status: adjustment.status,
          })),
          pendingYardCommissions: currentCommissions.pendingYardAmount,
          advances: pendingManual.advancesAvailable,
          pendingCredits: pendingManual.pendingCreditsAvailable,
        },
      );

      const commissionCount = (items: EmployeeCommissionsSummary['items'], type: string) =>
        items.filter((item) => item.status === 'earned' && item.type === type).length;
      const breakdown = {
        ...settlement,
        automaticPenaltyCount: penaltyRows.length,
        manualFaultCount: faultIds.length,
        adjustmentIds,
        faultIds,
        payablePeriodStart: payableStart.toISOString(),
        payablePeriodEnd: payableEnd.toISOString(),
        periodStart: periodStart.toISOString(),
        periodEnd: periodEnd.toISOString(),
        payableSalesCount: commissionCount(payableCommissions.items, 'downpayment_sale'),
        payableDeliveryCount: commissionCount(payableCommissions.items, 'delivered_closed'),
        currentSalesCount: commissionCount(currentCommissions.items, 'downpayment_sale'),
        currentDeliveryCount: commissionCount(currentCommissions.items, 'delivered_closed'),
      };

      const [insertResult] = await connection.execute<ResultSetHeader>(
        `INSERT INTO payroll_settlements
           (user_id, period_start, period_end, cutoff_at, mode, weekly_salary,
            payable_commissions, current_accrued_commissions, pending_yard_commissions,
            automatic_penalties, manual_faults, previous_carryover,
            adjustments_credit, adjustments_debit, adjustments_net,
            total_deductions, applied_deduction, net_commissions, next_carryover, net_payout,
            status, breakdown, closed_by, closed_at,
            exchange_fee_rate, exchange_fee, net_after_exchange,
            advances_applied, pending_credit_applied, final_payout)
         VALUES (?, ?, ?, ?, 'official', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'finalized', ?, ?, ?,
                 ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          periodStartSql,
          periodEndSql,
          periodEndSql,
          settlement.weeklySalary,
          settlement.payableCommissions,
          settlement.currentAccruedCommissions,
          settlement.pendingYardCommissions,
          settlement.automaticPenalties,
          settlement.manualFaults,
          settlement.previousCarryoverDebt,
          settlement.adjustmentsCredit,
          settlement.adjustmentsDebit,
          settlement.adjustmentsNet,
          settlement.grossDeduction,
          settlement.appliedDeduction,
          settlement.netCommissions,
          settlement.nextCarryoverDebt,
          settlement.netPayout,
          JSON.stringify(breakdown),
          options.closedBy ?? null,
          periodEndSql,
          settlement.exchangeFeeRate,
          settlement.exchangeFee,
          settlement.netAfterExchange,
          settlement.advancesApplied,
          settlement.pendingCreditsApplied,
          settlement.finalPayout,
        ],
      );
      const settlementId = Number(insertResult.insertId);

      await consumeManualEntriesForSettlement(
        connection,
        pendingManual.entries,
        settlement,
        settlementId,
        periodEndSql,
      );

      if (adjustmentIds.length > 0) {
        await connection.query(
          `UPDATE payroll_adjustments
              SET status = 'applied', applied_at = ?, applied_settlement_id = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id IN (?) AND status = 'pending'`,
          [periodEndSql, settlementId, adjustmentIds],
        );
      }

      if (faultIds.length > 0) {
        await connection.query(
          `UPDATE employee_faults
              SET payroll_period_end = ?, settlement_id = ?
            WHERE id IN (?) AND settlement_id IS NULL`,
          [periodEndSql, settlementId, faultIds],
        );
      }

      if (payableCommissions.earnedAmount > 0) {
        await connection.execute(
          `UPDATE employee_commissions
              SET status = 'paid', paid_at = COALESCE(paid_at, ?), settlement_id = ?
            WHERE user_id = ? AND status = 'earned'
              AND earned_at >= ? AND earned_at <= ?`,
          [periodEndSql, settlementId, userId, payableStartSql, payableEndSql],
        );
      }

      await connection.execute(
        `UPDATE employee_penalty_carryover
            SET status = 'cleared', updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ? AND status = 'pending' AND period_end <> ?`,
        [userId, periodEndSql.slice(0, 32)],
      );
      await connection.execute(
        `INSERT INTO employee_penalty_carryover
           (user_id, period_end, carryover_amount, covered_amount, status)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           carryover_amount = VALUES(carryover_amount),
           covered_amount = VALUES(covered_amount),
           status = VALUES(status),
           updated_at = CURRENT_TIMESTAMP`,
        [
          userId,
          periodEndSql.slice(0, 32),
          settlement.nextCarryoverDebt,
          settlement.appliedDeduction,
          settlement.nextCarryoverDebt <= 0 ? 'cleared' : 'pending',
        ],
      );

      await connection.commit();
      finalized += 1;
      totalNetPayout = Math.round((totalNetPayout + settlement.netPayout) * 100) / 100;
      totalFinalPayout = Math.round((totalFinalPayout + settlement.finalPayout) * 100) / 100;
    } catch (err) {
      try { await connection.rollback(); } catch { /* ignore */ }
      console.warn('[Payroll] No se pudo cerrar la nómina del usuario', userId, err);
    } finally {
      connection.release();
    }
  }

  return {
    periodStart: periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
    finalized,
    skippedExisting,
    totalNetPayout,
    totalFinalPayout,
  };
};

export const runPayrollSchedulerTick = async (
  pool: Pool,
  now = new Date(),
  options: { closedBy?: number | null; maxCatchUpPeriods?: number } = {},
): Promise<{ ran: boolean; periodsFinalized: number; results: PayrollFinalizationResult[] }> => {
  const lockConnection = await pool.getConnection();
  let lockAcquired = false;
  try {
    const [lockRows] = await lockConnection.query<RowDataPacket[]>(
      "SELECT GET_LOCK('radar_payroll_scheduler', 5) AS acquired",
    );
    lockAcquired = Number(lockRows[0]?.acquired || 0) === 1;
    if (!lockAcquired) return { ran: false, periodsFinalized: 0, results: [] };

    const currentPeriod = payPeriodFor(now);
    let duePeriodEnd = new Date(currentPeriod.start);
    if (duePeriodEnd.getTime() > now.getTime()) {
      duePeriodEnd = new Date(duePeriodEnd.getTime() - 7 * 86_400_000);
    }

    let lastFinalizedEnd: Date | null = null;
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT MAX(period_end) AS last_period_end FROM payroll_settlements WHERE mode = 'official'",
      );
      const parsed = parseDate(rows[0]?.last_period_end);
      if (parsed) lastFinalizedEnd = new Date(parsed);
    } catch {
      return { ran: false, periodsFinalized: 0, results: [] };
    }

    const pendingEnds: Date[] = [];
    const maxCatchUp = Math.max(1, Math.min(12, options.maxCatchUpPeriods ?? 8));
    if (!lastFinalizedEnd) {
      pendingEnds.push(duePeriodEnd);
    } else {
      let cursor = new Date(lastFinalizedEnd.getTime() + 7 * 86_400_000);
      while (cursor.getTime() <= duePeriodEnd.getTime() && pendingEnds.length < maxCatchUp) {
        pendingEnds.push(new Date(cursor));
        cursor = new Date(cursor.getTime() + 7 * 86_400_000);
      }
    }

    const results: PayrollFinalizationResult[] = [];
    for (const cutoff of pendingEnds) {
      // Sincronizar con un instante dentro del periodo que cierra (cutoff - 1s)
      const insideCutoff = new Date(cutoff.getTime() - 1000);
      try {
        await syncPenalties(pool, insideCutoff);
      } catch (err) {
        console.warn('[Payroll] syncPenalties falló antes del cierre:', err);
      }
      try {
        await syncCommissionsSinceDate(pool, COMMISSIONS_EFFECTIVE_DATE, cutoff);
      } catch (err) {
        console.warn('[Payroll] syncCommissions falló antes del cierre:', err);
      }
      const result = await finalizePayPeriod(pool, cutoff, { closedBy: options.closedBy ?? null, now });
      results.push(result);
    }

    return { ran: true, periodsFinalized: results.length, results };
  } catch (err) {
    console.warn('[Payroll] Error en tick del scheduler:', err);
    return { ran: false, periodsFinalized: 0, results: [] };
  } finally {
    if (lockAcquired) {
      try {
        await lockConnection.query("SELECT RELEASE_LOCK('radar_payroll_scheduler')");
      } catch { /* ignore */ }
    }
    lockConnection.release();
  }
};

let payrollSchedulerTimer: ReturnType<typeof setInterval> | null = null;

export const startPayrollScheduler = (pool: Pool, intervalMs = 5 * 60_000): void => {
  if (payrollSchedulerTimer) return;
  const tick = () => {
    void runPayrollSchedulerTick(pool).catch((err) => {
      console.warn('[Payroll] Scheduler tick error:', err);
    });
  };
  payrollSchedulerTimer = setInterval(tick, Math.max(30_000, intervalMs));
  if (typeof payrollSchedulerTimer.unref === 'function') payrollSchedulerTimer.unref();
  setTimeout(tick, 15_000);
};

export interface PayrollPreviewRow {
  userId: number;
  name: string;
  role: string;
  periodStart: string;
  periodEnd: string;
  mode: 'official' | 'advance';
  finalized: boolean;
  settlement: EmployeeSettlementSummary;
  payableSalesCount: number;
  payableDeliveryCount: number;
  currentSalesCount: number;
  currentDeliveryCount: number;
  supervisorPaidDeliveryCommissions: number;
}

export const normalizeStoredSettlement = (
  parsed: Record<string, unknown>,
  fallbackNetPayout?: unknown,
): EmployeeSettlementSummary => {
  const netPayout = roundMoney(Number(parsed.netPayout ?? fallbackNetPayout ?? 0));
  const rawRate = Number(parsed.exchangeFeeRate ?? DEFAULT_EXCHANGE_FEE_RATE);
  const exchangeFeeRate = Number.isFinite(rawRate)
    ? Math.min(1, Math.max(0, rawRate))
    : DEFAULT_EXCHANGE_FEE_RATE;
  if (typeof parsed.exchangeFee === 'number'
    && typeof parsed.netAfterExchange === 'number'
    && typeof parsed.finalPayout === 'number') {
    return { ...(parsed as unknown as EmployeeSettlementSummary), netPayout };
  }
  const exchangeFee = roundMoney(netPayout * exchangeFeeRate);
  const netAfterExchange = roundMoney(netPayout - exchangeFee);
  const advancesAvailable = roundMoney(Number(parsed.advancesAvailable ?? parsed.advancesApplied ?? 0));
  const advancesApplied = roundMoney(Number(parsed.advancesApplied ?? 0));
  const pendingCreditsAvailable = roundMoney(Number(parsed.pendingCreditsAvailable ?? parsed.pendingCreditsApplied ?? 0));
  return {
    ...(parsed as unknown as EmployeeSettlementSummary),
    netPayout,
    exchangeFeeRate,
    exchangeFee,
    netAfterExchange,
    advancesAvailable,
    advancesApplied,
    advancesRemaining: roundMoney(Math.max(0, advancesAvailable - advancesApplied)),
    pendingCreditsAvailable,
    pendingCreditsApplied: roundMoney(Number(parsed.pendingCreditsApplied ?? pendingCreditsAvailable)),
    finalPayout: roundMoney(netAfterExchange + pendingCreditsAvailable - advancesApplied),
  };
};

export const getPayrollPreview = async (
  pool: Pool,
  mode: 'official' | 'advance',
  anchor: Date = new Date(),
  now: Date = new Date(),
): Promise<{
  mode: 'official' | 'advance';
  period: { start: string; end: string; label: string };
  rows: PayrollPreviewRow[];
}> => {
  await syncCommissionsSinceDate(pool, COMMISSIONS_EFFECTIVE_DATE, now).catch(() => {});
  await syncPenaltiesThrottled(pool, now);

  const period = payPeriodFor(anchor);
  const periodStart = new Date(period.start);
  const periodEnd = new Date(period.end);
  const prevStart = new Date(periodStart.getTime() - 7 * 86_400_000);
  const prevEnd = periodStart;
  const periodStartSql = toSqlDate(periodStart);
  const periodEndSql = toSqlDate(periodEnd);

  const [userList] = await pool.query<RowDataPacket[]>(
    `SELECT id, name, role, weekly_salary
       FROM users
      WHERE active = 1 AND deleted_at IS NULL AND role != 'vendedor_yarda'
      ORDER BY name`,
  );

  const rows: PayrollPreviewRow[] = [];
  for (const userRow of Array.isArray(userList) ? userList : []) {
    const userId = Number(userRow.id);
    const name = String(userRow.name || '');
    const role = String(userRow.role || '');
    const salary = salaryForRow(userRow);
    const penaltyEligible = isPenaltyEligibleRole(role);

    if (mode === 'official') {
      try {
        const [stored] = await pool.query<RowDataPacket[]>(
          `SELECT breakdown, net_payout, weekly_salary
             FROM payroll_settlements
            WHERE user_id = ? AND period_start = ? AND period_end = ? AND mode = 'official'
            ORDER BY id DESC LIMIT 1`,
          [userId, periodStartSql, periodEndSql],
        );
        if (stored[0]) {
          const raw = stored[0].breakdown;
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (parsed && typeof parsed === 'object') {
            const hasStoredCounts = ['payableSalesCount', 'payableDeliveryCount', 'currentSalesCount', 'currentDeliveryCount']
              .every((key) => typeof (parsed as Record<string, unknown>)[key] === 'number');
            let storedPrevSales = Number((parsed as Record<string, unknown>).payableSalesCount || 0);
            let storedPrevDeliveries = Number((parsed as Record<string, unknown>).payableDeliveryCount || 0);
            let storedCurrSales = Number((parsed as Record<string, unknown>).currentSalesCount || 0);
            let storedCurrDeliveries = Number((parsed as Record<string, unknown>).currentDeliveryCount || 0);
            if (!hasStoredCounts) {
              try {
                const previousCounts = await getUserCommissionsSummary(
                  pool, userId, { start: prevStart.toISOString(), end: prevEnd.toISOString() }, now, { skipSync: true },
                );
                const currentCounts = await getUserCommissionsSummary(
                  pool, userId, { start: period.start, end: period.end }, now, { skipSync: true },
                );
                const settled = (item: EmployeeCommissionsSummary['items'][number]) =>
                  item.status === 'earned' || item.status === 'paid';
                storedPrevSales = previousCounts.items.filter((item) => settled(item) && item.type === 'downpayment_sale').length;
                storedPrevDeliveries = previousCounts.items.filter((item) => settled(item) && item.type === 'delivered_closed').length;
                storedCurrSales = currentCounts.items.filter((item) => settled(item) && item.type === 'downpayment_sale').length;
                storedCurrDeliveries = currentCounts.items.filter((item) => settled(item) && item.type === 'delivered_closed').length;
              } catch {
                // conteos informativos
              }
            }
            rows.push({
              userId,
              name,
              role,
              periodStart: period.start,
              periodEnd: period.end,
              mode,
              finalized: true,
              settlement: normalizeStoredSettlement(parsed, stored[0].net_payout),
              payableSalesCount: storedPrevSales,
              payableDeliveryCount: storedPrevDeliveries,
              currentSalesCount: storedCurrSales,
              currentDeliveryCount: storedCurrDeliveries,
              supervisorPaidDeliveryCommissions: 0,
            });
            continue;
          }
        }
      } catch {
        // Sin cierre todavía o tabla no migrada
      }
    }

    const current = await getUserCommissionsSummary(
      pool,
      userId,
      { start: period.start, end: period.end },
      now,
      { skipSync: true },
    );
    const previous = await getUserCommissionsSummary(
      pool,
      userId,
      { start: prevStart.toISOString(), end: prevEnd.toISOString() },
      now,
      { skipSync: true },
    );

    const earnedItems = (items: EmployeeCommissionsSummary['items'], type: string) =>
      items.filter((item) => item.status === 'earned' && item.type === type);
    const sumEarned = (items: EmployeeCommissionsSummary['items'], type: string) =>
      Math.round(earnedItems(items, type)
        .reduce((total, item) => total + Number(item.amount || 0), 0) * 100) / 100;
    const currentDownpayment = sumEarned(current.items, 'downpayment_sale');
    const previousDownpayment = sumEarned(previous.items, 'downpayment_sale');
    const currentDelivery = sumEarned(current.items, 'delivered_closed');
    const currentSalesCount = earnedItems(current.items, 'downpayment_sale').length;
    const currentDeliveryCount = earnedItems(current.items, 'delivered_closed').length;
    const previousSalesCount = earnedItems(previous.items, 'downpayment_sale').length;
    const previousDeliveryCount = earnedItems(previous.items, 'delivered_closed').length;

    const payable = mode === 'official'
      ? previous.earnedAmount
      : (currentDownpayment > 0 ? currentDownpayment : previousDownpayment);
    const payableSalesCount = mode === 'official'
      ? previousSalesCount
      : (currentDownpayment > 0 ? currentSalesCount : previousSalesCount);
    const payableDeliveryCount = mode === 'official'
      ? previousDeliveryCount
      : (currentDeliveryCount);

    let automaticPenalties = 0;
    if (penaltyEligible) {
      try {
        const [penaltyRows] = await pool.query<RowDataPacket[]>(
          `SELECT COALESCE(SUM(p.amount), 0) AS total
             FROM order_penalties p
            WHERE p.user_id = ? AND p.period_end = ?
              AND p.status IN ('pending', 'verified', 'liquidated')
              AND NOT EXISTS (
                SELECT 1 FROM penalty_appeals pa
                 WHERE pa.penalty_id = p.id AND pa.status = 'pending'
              )`,
          [userId, periodEndSql],
        );
        automaticPenalties = Math.round(Number(penaltyRows[0]?.total || 0) * 100) / 100;
      } catch {
        automaticPenalties = 0;
      }
    }

    const manualFaults = await getUserManualFaultsForPeriod(
      pool,
      userId,
      { start: periodStart, end: periodEnd },
      { includeUnsettledBeforeStart: true },
    );
    const adjustments = await listUserPendingAdjustments(pool, userId, periodEnd);
    const carryover = penaltyEligible
      ? await getUserCarryoverDebt(pool, userId).catch(() => ({ totalDebt: 0, lastPeriodEnd: null }))
      : { totalDebt: 0, lastPeriodEnd: null };
    const pendingManual = mode === 'official'
      ? await loadPendingManualEntries(pool, userId, periodEnd)
      : { entries: [], advancesAvailable: 0, pendingCreditsAvailable: 0 };

    const settlement = settleEmployeeCompensation(
      salary,
      payable,
      automaticPenalties,
      carryover.totalDebt,
      current.earnedAmount,
      {
        mode,
        manualFaults: manualFaults.amount,
        adjustments: adjustments.map((adjustment) => ({
          adjustmentType: adjustment.adjustmentType,
          direction: adjustment.direction,
          amount: adjustment.amount,
          status: adjustment.status,
        })),
        pendingYardCommissions: current.pendingYardAmount,
        supervisorPaidDeliveryCommissions: mode === 'advance' ? currentDelivery : 0,
        advances: pendingManual.advancesAvailable,
        pendingCredits: pendingManual.pendingCreditsAvailable,
      },
    );

    rows.push({
      userId,
      name,
      role,
      periodStart: period.start,
      periodEnd: period.end,
      mode,
      finalized: false,
      settlement,
      payableSalesCount,
      payableDeliveryCount,
      currentSalesCount,
      currentDeliveryCount,
      supervisorPaidDeliveryCommissions: mode === 'advance' ? currentDelivery : 0,
    });
  }

  return {
    mode,
    period: { start: period.start, end: period.end, label: period.label },
    rows,
  };
};
