import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { isoDateInTimeZone, roundMoney, type PayrollSettlementBreakdown } from '../utils/payroll';
import { localDateKey } from '../utils/penalties';

export type PayrollManualEntryType = 'advance' | 'pending_owed' | 'payment';

export interface PayrollManualEntry {
  id: number;
  userId: number;
  externalId: string | null;
  entryType: PayrollManualEntryType;
  amount: number;
  appliedAmount: number;
  remainingAmount: number;
  entryDate: string;
  note: string;
  status: 'pending' | 'partial' | 'applied' | 'cancelled';
  statusLabel: string;
  appliedSettlementId: number | null;
  appliedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

type Executor = Pool | PoolConnection;

const toDateTime = (value: unknown): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const toIsoDate = (value: unknown): string => {
  if (!value) return '';
  if (value instanceof Date) {
    const valid = !Number.isNaN(value.getTime());
    return valid ? value.toISOString().slice(0, 10) : '';
  }
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : '';
};

export const manualEntryStatusLabel = (status: PayrollManualEntry['status']): string => {
  if (status === 'applied') return 'Aplicado';
  if (status === 'partial') return 'Parcial';
  if (status === 'cancelled') return 'Cancelado';
  return 'Pendiente';
};

export const manualEntryTypeLabel = (type: PayrollManualEntryType): string => {
  if (type === 'pending_owed') return 'Pendiente atrasado';
  if (type === 'payment') return 'Pago realizado';
  return 'Adelanto';
};

const normalizeType = (value: unknown): PayrollManualEntryType | null => {
  const raw = String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
  if (raw === 'advance' || raw === 'adelanto') return 'advance';
  if (raw === 'payment' || raw === 'pago' || raw === 'pago realizado' || raw === 'pago parcial') return 'payment';
  if (raw === 'pending owed' || raw === 'pending_owed' || raw === 'pendiente' || raw === 'pendiente atrasado' || raw === 'pendiente por pagar' || raw === 'saldo pendiente') return 'pending_owed';
  return null;
};

const normalizeAmount = (value: unknown): number | null => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return roundMoney(value);
  }
  const text = String(value ?? '').trim().replace(/[^0-9.,-]/g, '');
  if (!text) return null;
  const normalized = text.includes(',') && !text.includes('.')
    ? text.replace(',', '.')
    : text.replace(/,/g, '');
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return roundMoney(parsed);
};

const mapRow = (row: RowDataPacket): PayrollManualEntry => {
  const amount = roundMoney(Number(row.amount || 0));
  const appliedAmount = roundMoney(Math.min(amount, Math.max(0, Number(row.applied_amount || 0))));
  const statusRaw = String(row.status || 'pending');
  const status: PayrollManualEntry['status'] = statusRaw === 'partial' || statusRaw === 'applied' || statusRaw === 'cancelled'
    ? statusRaw
    : 'pending';
  const entryType: PayrollManualEntryType = row.entry_type === 'pending_owed' || row.entry_type === 'payment'
    ? row.entry_type
    : 'advance';
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    externalId: row.external_id ? String(row.external_id) : null,
    entryType,
    amount,
    appliedAmount,
    remainingAmount: roundMoney(Math.max(0, amount - appliedAmount)),
    entryDate: toIsoDate(row.entry_date),
    note: String(row.notes || ''),
    status,
    statusLabel: manualEntryStatusLabel(status),
    appliedSettlementId: row.applied_settlement_id ? Number(row.applied_settlement_id) : null,
    appliedAt: toDateTime(row.applied_at),
    createdAt: toDateTime(row.created_at),
    updatedAt: toDateTime(row.updated_at),
  };
};

const SELECT_COLUMNS = `id, user_id, external_id, entry_type, amount, applied_amount, entry_date,
  notes, status, applied_settlement_id, applied_at, created_at, updated_at`;

export const listManualEntriesForUser = async (
  executor: Executor,
  userId: number,
  options: { limit?: number } = {},
): Promise<PayrollManualEntry[]> => {
  try {
    const limit = Math.max(1, Math.min(500, options.limit ?? 200));
    const [rows] = await executor.query<RowDataPacket[]>(
      `SELECT ${SELECT_COLUMNS}
         FROM payroll_manual_entries
        WHERE user_id = ? AND status <> 'cancelled'
        ORDER BY entry_date ASC, id ASC
        LIMIT ${limit}`,
      [userId],
    );
    return (Array.isArray(rows) ? rows : []).map(mapRow);
  } catch {
    return [];
  }
};

export const loadPendingManualEntries = async (
  executor: Executor,
  userId: number,
  periodEnd: Date,
  options: { lock?: boolean } = {},
): Promise<{
  entries: PayrollManualEntry[];
  advancesAvailable: number;
  pendingCreditsAvailable: number;
}> => {
  const periodEndIso = localDateKey(periodEnd);
  try {
    const [rows] = await executor.query<RowDataPacket[]>(
      `SELECT ${SELECT_COLUMNS}
         FROM payroll_manual_entries
        WHERE user_id = ?
          AND status IN ('pending', 'partial')
          AND entry_date <= ?
        ORDER BY entry_date ASC, id ASC
        ${options.lock ? 'FOR UPDATE' : ''}`,
      [userId, periodEndIso],
    );
    const entries = (Array.isArray(rows) ? rows : []).map(mapRow);
    let advancesAvailable = 0;
    let pendingCreditsAvailable = 0;
    for (const entry of entries) {
      if (entry.remainingAmount <= 0) continue;
      if (entry.entryType === 'pending_owed') pendingCreditsAvailable += entry.remainingAmount;
      else advancesAvailable += entry.remainingAmount;
    }
    return {
      entries,
      advancesAvailable: roundMoney(advancesAvailable),
      pendingCreditsAvailable: roundMoney(pendingCreditsAvailable),
    };
  } catch {
    return { entries: [], advancesAvailable: 0, pendingCreditsAvailable: 0 };
  }
};

export const consumeManualEntriesForSettlement = async (
  executor: Executor,
  entries: PayrollManualEntry[],
  settlement: PayrollSettlementBreakdown,
  settlementId: number,
  appliedAtSql: string,
): Promise<number> => {
  let consumed = 0;
  for (const entry of entries) {
    if (entry.remainingAmount <= 0) continue;
    if (entry.entryType === 'pending_owed') {
      if (settlement.pendingCreditsApplied <= 0) continue;
      await executor.execute(
        `UPDATE payroll_manual_entries
            SET applied_amount = amount,
                status = 'applied',
                applied_settlement_id = ?,
                applied_at = COALESCE(applied_at, ?),
                updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND status IN ('pending', 'partial')`,
        [settlementId, appliedAtSql, entry.id],
      );
      consumed += 1;
    }
  }

  let advanceBudget = settlement.advancesApplied;
  for (const entry of entries) {
    if (advanceBudget <= 0) break;
    if (entry.entryType === 'pending_owed' || entry.remainingAmount <= 0) continue;
    const take = roundMoney(Math.min(entry.remainingAmount, advanceBudget));
    if (take <= 0) continue;
    const nextApplied = roundMoney(entry.appliedAmount + take);
    const nextStatus = nextApplied >= entry.amount - 0.0001 ? 'applied' : 'partial';
    await executor.execute(
      `UPDATE payroll_manual_entries
          SET applied_amount = ?,
              status = ?,
              applied_settlement_id = ?,
              applied_at = ?,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status IN ('pending', 'partial')`,
      [nextApplied, nextStatus, settlementId, appliedAtSql, entry.id],
    );
    advanceBudget = roundMoney(advanceBudget - take);
    consumed += 1;
  }
  return consumed;
};

export interface SheetManualEntryInput {
  externalId?: unknown;
  employeeId?: unknown;
  date?: unknown;
  type?: unknown;
  amount?: unknown;
  note?: unknown;
  row?: unknown;
}

export interface SheetManualEntryResult {
  externalId: string;
  employeeId: number | null;
  ok: boolean;
  status: 'pending' | 'partial' | 'applied' | 'cancelled' | 'error';
  statusLabel: string;
  appliedAmount: number;
  amount: number;
  message: string;
}

export const upsertManualEntriesFromSheet = async (
  pool: Pool,
  rawEntries: SheetManualEntryInput[],
): Promise<SheetManualEntryResult[]> => {
  const entries = Array.isArray(rawEntries) ? rawEntries.slice(0, 1000) : [];
  const results: SheetManualEntryResult[] = [];
  if (entries.length === 0) return results;

  const activeUsers = new Set<number>();
  try {
    const [userRows] = await pool.query<RowDataPacket[]>(
      "SELECT id FROM users WHERE active = 1 AND deleted_at IS NULL AND role != 'vendedor_yarda'",
    );
    for (const row of Array.isArray(userRows) ? userRows : []) activeUsers.add(Number(row.id));
  } catch {
    // Si la tabla no está disponible, cada entrada fallará con mensaje claro.
  }

  const todayIso = isoDateInTimeZone(new Date());

  for (const raw of entries) {
    const externalId = String(raw.externalId ?? '').trim().slice(0, 120);
    const employeeId = Number(raw.employeeId);
    const amount = normalizeAmount(raw.amount);
    const entryType = normalizeType(raw.type);
    const rawDate = String(raw.date ?? '').trim();
    const date = rawDate ? rawDate.slice(0, 10) : todayIso;
    const note = String(raw.note ?? '').trim().slice(0, 500);
    const failResult = (message: string): SheetManualEntryResult => ({
      externalId,
      employeeId: Number.isFinite(employeeId) && employeeId > 0 ? employeeId : null,
      ok: false,
      status: 'error',
      statusLabel: `Error: ${message}`,
      appliedAmount: 0,
      amount: amount ?? 0,
      message,
    });

    if (!externalId) {
      results.push(failResult('Falta ID de fila'));
      continue;
    }
    if (!Number.isInteger(employeeId) || employeeId <= 0) {
      results.push(failResult('Empleado inválido'));
      continue;
    }
    if (activeUsers.size > 0 && !activeUsers.has(employeeId)) {
      results.push(failResult('Empleado no activo en Radar'));
      continue;
    }
    if (!entryType) {
      results.push(failResult('Tipo inválido (usa Adelanto, Pendiente atrasado o Pago realizado)'));
      continue;
    }
    if (amount === null || amount <= 0 || amount > 1_000_000) {
      results.push(failResult('Monto inválido en USDT'));
      continue;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime())) {
      results.push(failResult('Fecha inválida (usa AAAA-MM-DD)'));
      continue;
    }

    try {
      const [existingRows] = await pool.query<RowDataPacket[]>(
        `SELECT ${SELECT_COLUMNS} FROM payroll_manual_entries WHERE external_id = ? LIMIT 1`,
        [externalId],
      );
      const existing = existingRows[0] ? mapRow(existingRows[0]) : null;
      if (existing) {
        if (existing.userId !== employeeId) {
          results.push(failResult('El ID ya pertenece a otro empleado'));
          continue;
        }
        if (existing.status === 'applied' || existing.appliedAmount > 0) {
          results.push({
            externalId,
            employeeId,
            ok: true,
            status: existing.status,
            statusLabel: existing.statusLabel,
            appliedAmount: existing.appliedAmount,
            amount: existing.amount,
            message: 'La entrada ya fue aplicada en una liquidación; no se modificó.',
          });
          continue;
        }
        await pool.execute(
          `UPDATE payroll_manual_entries
              SET entry_type = ?, amount = ?, entry_date = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'pending'`,
          [entryType, amount, date, note || null, existing.id],
        );
        results.push({
          externalId,
          employeeId,
          ok: true,
          status: 'pending',
          statusLabel: manualEntryStatusLabel('pending'),
          appliedAmount: existing.appliedAmount,
          amount,
          message: 'Actualizado',
        });
        continue;
      }

      await pool.execute<ResultSetHeader>(
        `INSERT INTO payroll_manual_entries
           (user_id, external_id, entry_type, amount, entry_date, notes, source, status)
         VALUES (?, ?, ?, ?, ?, ?, 'google_sheets', 'pending')`,
        [employeeId, externalId, entryType, amount, date, note || null],
      );
      results.push({
        externalId,
        employeeId,
        ok: true,
        status: 'pending',
        statusLabel: manualEntryStatusLabel('pending'),
        appliedAmount: 0,
        amount,
        message: 'Registrado en Radar',
      });
    } catch (err) {
      results.push(failResult(err instanceof Error ? err.message.slice(0, 160) : 'No se pudo guardar en Radar'));
    }
  }

  return results;
};
