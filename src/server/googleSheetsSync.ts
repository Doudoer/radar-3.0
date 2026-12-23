import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { DEFAULT_EXCHANGE_FEE_RATE, roundMoney, weekLabel } from '../utils/payroll';
import { readBody, sendJson } from './http';
import { getPayrollPreview, normalizeStoredSettlement, type PayrollPreviewRow } from './penalties';
import {
  listManualEntriesForUser,
  upsertManualEntriesFromSheet,
  type PayrollManualEntry,
  type SheetManualEntryResult,
} from './payrollManualEntries';

export const PROTECTED_SPREADSHEET_IDS = new Set([
  '1xKxluRrjCTlu0jaVl6lHlYnejJpFFRbpJXlPBm6H-tc',
]);

const SETTING_KEYS = {
  enabled: 'google_sheets.enabled',
  spreadsheetId: 'google_sheets.spreadsheet_id',
  syncToken: 'google_sheets.sync_token',
  lastSyncAt: 'google_sheets.last_sync_at',
  lastSyncStatus: 'google_sheets.last_sync_status',
  lastSyncError: 'google_sheets.last_sync_error',
} as const;

const ALL_SETTING_KEYS = Object.values(SETTING_KEYS);
const SPREADSHEET_ID_PATTERN = /^[A-Za-z0-9_-]{20,120}$/;

export interface GoogleSheetsConfig {
  enabled: boolean;
  spreadsheetId: string;
  syncToken: string;
  source: 'db' | 'env' | 'none';
}

export interface GoogleSheetsPublicStatus {
  enabled: boolean;
  spreadsheetId: string;
  spreadsheetUrl: string | null;
  tokenConfigured: boolean;
  tokenMasked: string | null;
  source: 'db' | 'env' | 'none';
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
}

const readSettingMap = async (pool: Pool): Promise<Map<string, string>> => {
  const map = new Map<string, string>();
  try {
    const placeholders = ALL_SETTING_KEYS.map(() => '?').join(', ');
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN (${placeholders})`,
      [...ALL_SETTING_KEYS],
    );
    for (const row of Array.isArray(rows) ? rows : []) {
      map.set(String(row.setting_key), String(row.setting_value ?? ''));
    }
  } catch {
    // app_settings puede no existir en pruebas mínimas; usa variables de entorno
  }
  return map;
};

const writeSetting = async (pool: Pool, key: string, value: string, updatedBy?: number | null): Promise<void> => {
  await pool.execute(
    `INSERT INTO app_settings (setting_key, setting_value, updated_by)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
    [key, value, updatedBy ?? null],
  );
};

export const isGoogleSheetsSpreadsheetIdValid = (value: string): boolean =>
  SPREADSHEET_ID_PATTERN.test(value) && !PROTECTED_SPREADSHEET_IDS.has(value);

export const spreadsheetUrlFor = (spreadsheetId: string): string | null => {
  if (!SPREADSHEET_ID_PATTERN.test(spreadsheetId) || PROTECTED_SPREADSHEET_IDS.has(spreadsheetId)) return null;
  return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
};

const maskToken = (token: string): string | null => {
  if (!token) return null;
  if (token.length <= 8) return '••••••••';
  return `${token.slice(0, 4)}••••••••${token.slice(-4)}`;
};

export const generateGoogleSheetsSyncToken = (): string => crypto.randomBytes(32).toString('hex');

export const readGoogleSheetsSettings = async (pool: Pool): Promise<GoogleSheetsConfig> => {
  const map = await readSettingMap(pool);
  const envEnabledRaw = String(process.env.GOOGLE_SHEETS_SYNC_ENABLED || '').trim().toLowerCase();
  const envEnabled = envEnabledRaw === '1' || envEnabledRaw === 'true';
  const envSpreadsheetId = String(process.env.GOOGLE_SHEETS_SPREADSHEET_ID || '').trim();
  const envToken = String(process.env.GOOGLE_SHEETS_SYNC_TOKEN || '').trim();

  const dbSpreadsheetId = (map.get(SETTING_KEYS.spreadsheetId) || '').trim();
  const dbToken = (map.get(SETTING_KEYS.syncToken) || '').trim();
  const spreadsheetId = dbSpreadsheetId || envSpreadsheetId;
  const syncToken = dbToken || envToken;
  const enabled = map.has(SETTING_KEYS.enabled)
    ? map.get(SETTING_KEYS.enabled) === '1'
    : envEnabled;
  const source: GoogleSheetsConfig['source'] = dbSpreadsheetId || dbToken || map.has(SETTING_KEYS.enabled)
    ? 'db'
    : envSpreadsheetId || envToken
      ? 'env'
      : 'none';

  return { enabled, spreadsheetId, syncToken, source };
};

export const getGoogleSheetsPublicStatus = async (pool: Pool): Promise<GoogleSheetsPublicStatus> => {
  const map = await readSettingMap(pool);
  const config = await readGoogleSheetsSettings(pool);
  return {
    enabled: config.enabled,
    spreadsheetId: config.spreadsheetId,
    spreadsheetUrl: spreadsheetUrlFor(config.spreadsheetId),
    tokenConfigured: Boolean(config.syncToken),
    tokenMasked: maskToken(config.syncToken),
    source: config.source,
    lastSyncAt: map.get(SETTING_KEYS.lastSyncAt) || null,
    lastSyncStatus: map.get(SETTING_KEYS.lastSyncStatus) || null,
    lastSyncError: map.get(SETTING_KEYS.lastSyncError) || null,
  };
};

export const saveGoogleSheetsSettings = async (
  pool: Pool,
  input: {
    enabled?: boolean;
    spreadsheetId?: string;
    rotateToken?: boolean;
  },
  updatedBy?: number | null,
): Promise<{ config: GoogleSheetsConfig; generatedToken: string | null }> => {
  const current = await readGoogleSheetsSettings(pool);
  const rawSpreadsheetInput = input.spreadsheetId !== undefined ? input.spreadsheetId.trim() : '';
  const extractedSpreadsheetId = rawSpreadsheetInput.match(/\/d\/([A-Za-z0-9_-]+)/)?.[1] || rawSpreadsheetInput;
  const nextSpreadsheetId = input.spreadsheetId !== undefined
    ? extractedSpreadsheetId
    : current.spreadsheetId;
  if (nextSpreadsheetId && PROTECTED_SPREADSHEET_IDS.has(nextSpreadsheetId)) {
    throw Object.assign(
      new Error('Ese archivo de Google Sheets está protegido y no puede usarse para la sincronización. Crea un archivo nuevo.'),
      { statusCode: 400 },
    );
  }
  if (nextSpreadsheetId && !SPREADSHEET_ID_PATTERN.test(nextSpreadsheetId)) {
    throw Object.assign(
      new Error('El ID del archivo de Google Sheets no es válido.'),
      { statusCode: 400 },
    );
  }

  const generatedToken = input.rotateToken ? generateGoogleSheetsSyncToken() : null;
  const nextToken = generatedToken || current.syncToken;
  const nextEnabled = input.enabled !== undefined ? Boolean(input.enabled) : current.enabled;

  if (nextEnabled && (!nextSpreadsheetId || !nextToken)) {
    throw Object.assign(
      new Error('Indica el ID del archivo de Google Sheets y genera un token antes de activar la sincronización.'),
      { statusCode: 400 },
    );
  }

  if (input.rotateToken) {
    await writeSetting(pool, SETTING_KEYS.syncToken, nextToken, updatedBy);
  }
  if (input.spreadsheetId !== undefined) {
    await writeSetting(pool, SETTING_KEYS.spreadsheetId, nextSpreadsheetId, updatedBy);
  }
  if (input.enabled !== undefined || input.rotateToken || input.spreadsheetId !== undefined) {
    await writeSetting(pool, SETTING_KEYS.enabled, nextEnabled ? '1' : '0', updatedBy);
  }

  return {
    config: await readGoogleSheetsSettings(pool),
    generatedToken,
  };
};

export const recordGoogleSheetsSyncResult = async (
  pool: Pool,
  status: 'ok' | 'error',
  errorMessage: string | null = null,
): Promise<void> => {
  try {
    await writeSetting(pool, SETTING_KEYS.lastSyncAt, new Date().toISOString());
    await writeSetting(pool, SETTING_KEYS.lastSyncStatus, status);
    await writeSetting(pool, SETTING_KEYS.lastSyncError, errorMessage ? errorMessage.slice(0, 500) : '');
  } catch {
    // El estado de sincronización es informativo
  }
};

const toDateOnly = (value: unknown): string => {
  if (!value) return '';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : '';
};

const parseJsonObject = (value: unknown): Record<string, unknown> | null => {
  if (!value) return null;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
};

const monthLabelFor = (monthKey: string): string => {
  const [year, month] = monthKey.split('-').map(Number);
  if (!year || !month) return monthKey;
  try {
    return new Intl.DateTimeFormat('es-HN', {
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(Date.UTC(year, month - 1, 1)));
  } catch {
    return monthKey;
  }
};

const sanitizeSheetName = (raw: string, userId: number, used: Set<string>): string => {
  const base = raw
    .replace(/[\\/?*\[\]:]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^'+|'+$/g, '')
    .trim();
  const normalizedBase = base || `Empleado ${userId}`;
  const reserved = new Set(['principal', 'historico', 'histórico']);
  const isReserved = (value: string) => reserved.has(value.trim().toLowerCase());
  const make = (value: string) => value.slice(0, 31).trim();
  let candidate = make(normalizedBase);
  if (!candidate || isReserved(candidate)) candidate = make(`Empleado ${userId}`);
  if (used.has(candidate.toLowerCase())) {
    const suffix = ` (${userId})`;
    candidate = `${normalizedBase.slice(0, Math.max(1, 31 - suffix.length)).trim()}${suffix}`;
  }
  let index = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${userId}-${index})`;
    candidate = `${normalizedBase.slice(0, Math.max(1, 31 - suffix.length)).trim()}${suffix}`;
    index += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
};

export interface PayrollHistoryEntry {
  periodStart: string;
  periodEnd: string;
  weekLabel: string;
  monthKey: string;
  monthLabel: string;
  status: string;
  salary: number;
  commissions: number;
  totalExpense: number;
  deductions: number;
  netPayout: number;
  exchangeFee: number;
  netAfterExchange: number;
  advancesApplied: number;
  pendingCreditsApplied: number;
  finalPayout: number;
}

const loadSettlementHistory = async (pool: Pool, userId: number, limit = 60): Promise<PayrollHistoryEntry[]> => {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const baseSelect = `SELECT period_start, period_end, weekly_salary, payable_commissions,
    total_deductions, applied_deduction, net_payout, status, breakdown`;
  const extendedSelect = `${baseSelect},
    exchange_fee_rate, exchange_fee, net_after_exchange,
    advances_applied, pending_credit_applied, final_payout`;
  let rows: RowDataPacket[] = [];
  try {
    const [result] = await pool.query<RowDataPacket[]>(
      `${extendedSelect}
         FROM payroll_settlements
        WHERE user_id = ? AND mode = 'official' AND status IN ('finalized', 'paid')
        ORDER BY period_end DESC
        LIMIT ${safeLimit}`,
      [userId],
    );
    rows = Array.isArray(result) ? result : [];
  } catch {
    try {
      const [result] = await pool.query<RowDataPacket[]>(
        `${baseSelect}
           FROM payroll_settlements
          WHERE user_id = ? AND mode = 'official' AND status IN ('finalized', 'paid')
          ORDER BY period_end DESC
          LIMIT ${safeLimit}`,
        [userId],
      );
      rows = Array.isArray(result) ? result : [];
    } catch {
      rows = [];
    }
  }

  return rows.map((row) => {
    const start = toDateOnly(row.period_start);
    const end = toDateOnly(row.period_end);
    const salary = roundMoney(Number(row.weekly_salary || 0));
    const commissions = roundMoney(Number(row.payable_commissions || 0));
    const netPayout = roundMoney(Number(row.net_payout || 0));
    const parsed = parseJsonObject(row.breakdown);
    const normalized = parsed ? normalizeStoredSettlement(parsed, row.net_payout) : null;
    const fallbackRateRaw = Number(row.exchange_fee_rate ?? DEFAULT_EXCHANGE_FEE_RATE);
    const fallbackRate = Number.isFinite(fallbackRateRaw)
      ? Math.min(1, Math.max(0, fallbackRateRaw))
      : DEFAULT_EXCHANGE_FEE_RATE;
    const exchangeFee = row.exchange_fee !== undefined && row.exchange_fee !== null
      ? roundMoney(Number(row.exchange_fee || 0))
      : normalized
        ? normalized.exchangeFee
        : roundMoney(netPayout * fallbackRate);
    const netAfterExchange = row.net_after_exchange !== undefined && row.net_after_exchange !== null
      ? roundMoney(Number(row.net_after_exchange || 0))
      : normalized
        ? normalized.netAfterExchange
        : roundMoney(netPayout - exchangeFee);
    const advancesApplied = row.advances_applied !== undefined && row.advances_applied !== null
      ? roundMoney(Number(row.advances_applied || 0))
      : normalized?.advancesApplied ?? 0;
    const pendingCreditsApplied = row.pending_credit_applied !== undefined && row.pending_credit_applied !== null
      ? roundMoney(Number(row.pending_credit_applied || 0))
      : normalized?.pendingCreditsApplied ?? 0;
    const finalPayout = row.final_payout !== undefined && row.final_payout !== null
      ? roundMoney(Number(row.final_payout || 0))
      : normalized
        ? normalized.finalPayout
        : roundMoney(netAfterExchange + pendingCreditsApplied - advancesApplied);
    const monthKey = end.slice(0, 7);
    return {
      periodStart: start,
      periodEnd: end,
      weekLabel: start && end ? weekLabel(start, end) : end,
      monthKey,
      monthLabel: monthKey ? monthLabelFor(monthKey) : '',
      status: String(row.status || 'finalized'),
      salary,
      commissions,
      totalExpense: roundMoney(salary + commissions),
      deductions: roundMoney(Number(row.total_deductions || 0)),
      netPayout,
      exchangeFee,
      netAfterExchange,
      advancesApplied,
      pendingCreditsApplied,
      finalPayout,
    };
  });
};

const loadGlobalHistory = async (pool: Pool): Promise<{
  weeks: Array<{ periodStart: string; periodEnd: string; weekLabel: string; salary: number; commissions: number; totalExpense: number; employees: number }>;
  months: Array<{ monthKey: string; monthLabel: string; salary: number; commissions: number; totalExpense: number; weeks: number }>;
  total: { salary: number; commissions: number; totalExpense: number; weeks: number };
}> => {
  const weeks: Array<{ periodStart: string; periodEnd: string; weekLabel: string; salary: number; commissions: number; totalExpense: number; employees: number }> = [];
  const months: Array<{ monthKey: string; monthLabel: string; salary: number; commissions: number; totalExpense: number; weeks: number }> = [];
  let total = { salary: 0, commissions: 0, totalExpense: 0, weeks: 0 };

  try {
    const [weekRows] = await pool.query<RowDataPacket[]>(
      `SELECT period_start, period_end,
              COALESCE(SUM(weekly_salary), 0) AS salary,
              COALESCE(SUM(payable_commissions), 0) AS commissions,
              COUNT(*) AS employees
         FROM payroll_settlements
        WHERE mode = 'official' AND status IN ('finalized', 'paid')
        GROUP BY period_start, period_end
        ORDER BY period_end DESC
        LIMIT 104`,
    );
    for (const row of Array.isArray(weekRows) ? weekRows : []) {
      const start = toDateOnly(row.period_start);
      const end = toDateOnly(row.period_end);
      const salary = roundMoney(Number(row.salary || 0));
      const commissions = roundMoney(Number(row.commissions || 0));
      weeks.push({
        periodStart: start,
        periodEnd: end,
        weekLabel: start && end ? weekLabel(start, end) : end,
        salary,
        commissions,
        totalExpense: roundMoney(salary + commissions),
        employees: Number(row.employees || 0),
      });
    }
  } catch {
    // tabla aún no disponible
  }

  try {
    const [monthRows] = await pool.query<RowDataPacket[]>(
      `SELECT DATE_FORMAT(period_end, '%Y-%m') AS month_key,
              COALESCE(SUM(weekly_salary), 0) AS salary,
              COALESCE(SUM(payable_commissions), 0) AS commissions,
              COUNT(DISTINCT CONCAT(DATE(period_start), '|', DATE(period_end))) AS weeks
         FROM payroll_settlements
        WHERE mode = 'official' AND status IN ('finalized', 'paid')
        GROUP BY month_key
        ORDER BY month_key DESC
        LIMIT 36`,
    );
    for (const row of Array.isArray(monthRows) ? monthRows : []) {
      const monthKey = String(row.month_key || '');
      const salary = roundMoney(Number(row.salary || 0));
      const commissions = roundMoney(Number(row.commissions || 0));
      months.push({
        monthKey,
        monthLabel: monthLabelFor(monthKey),
        salary,
        commissions,
        totalExpense: roundMoney(salary + commissions),
        weeks: Number(row.weeks || 0),
      });
    }
  } catch {
    // tabla aún no disponible
  }

  try {
    const [totalRows] = await pool.query<RowDataPacket[]>(
      `SELECT COALESCE(SUM(weekly_salary), 0) AS salary,
              COALESCE(SUM(payable_commissions), 0) AS commissions,
              COUNT(DISTINCT CONCAT(DATE(period_start), '|', DATE(period_end))) AS weeks
         FROM payroll_settlements
        WHERE mode = 'official' AND status IN ('finalized', 'paid')`,
    );
    const row = Array.isArray(totalRows) ? totalRows[0] : null;
    if (row) {
      const salary = roundMoney(Number(row.salary || 0));
      const commissions = roundMoney(Number(row.commissions || 0));
      total = {
        salary,
        commissions,
        totalExpense: roundMoney(salary + commissions),
        weeks: Number(row.weeks || 0),
      };
    }
  } catch {
    // tabla aún no disponible
  }

  return { weeks, months, total };
};

export interface GoogleSheetsSnapshot {
  generatedAt: string;
  spreadsheetId: string;
  exchangeFeeRate: number;
  period: { start: string; end: string; label: string; weekLabel: string };
  employees: Array<{
    userId: number;
    name: string;
    role: string;
    sheetName: string;
    current: PayrollPreviewRow['settlement'] & {
      finalized: boolean;
      statusLabel: string;
      periodStart: string;
      periodEnd: string;
      weekLabel: string;
    };
    history: PayrollHistoryEntry[];
    manualEntries: PayrollManualEntry[];
  }>;
  summary: {
    currentTotals: {
      salary: number;
      commissions: number;
      totalExpense: number;
      deductions: number;
      netPayout: number;
      exchangeFee: number;
      netAfterExchange: number;
      advancesApplied: number;
      pendingCreditsApplied: number;
      finalPayout: number;
    };
    historyWeeks: Array<{ periodStart: string; periodEnd: string; weekLabel: string; salary: number; commissions: number; totalExpense: number; employees: number }>;
    historyMonths: Array<{ monthKey: string; monthLabel: string; salary: number; commissions: number; totalExpense: number; weeks: number }>;
    historyTotal: { salary: number; commissions: number; totalExpense: number; weeks: number };
  };
}

export const buildGoogleSheetsSnapshot = async (
  pool: Pool,
  now: Date = new Date(),
): Promise<GoogleSheetsSnapshot> => {
  const preview = await getPayrollPreview(pool, 'official', now, now);
  const periodStart = toDateOnly(preview.period.start);
  const periodEnd = toDateOnly(preview.period.end);
  const periodLabel = periodStart && periodEnd ? weekLabel(periodStart, periodEnd) : preview.period.label;
  const usedSheetNames = new Set<string>(['principal', 'historico', 'histórico']);

  const employees: GoogleSheetsSnapshot['employees'] = [];
  for (const row of preview.rows) {
    const periodStartDate = toDateOnly(row.periodStart) || periodStart;
    const periodEndDate = toDateOnly(row.periodEnd) || periodEnd;
    const sheetName = sanitizeSheetName(row.name || `Empleado ${row.userId}`, row.userId, usedSheetNames);
    const history = await loadSettlementHistory(pool, row.userId);
    const manualEntries = await listManualEntriesForUser(pool, row.userId, { limit: 200 });
    employees.push({
      userId: row.userId,
      name: row.name,
      role: row.role,
      sheetName,
      current: {
        ...row.settlement,
        finalized: row.finalized,
        statusLabel: row.finalized ? 'Cerrada' : 'En curso',
        periodStart: periodStartDate,
        periodEnd: periodEndDate,
        weekLabel: periodStartDate && periodEndDate ? weekLabel(periodStartDate, periodEndDate) : periodLabel,
      },
      history,
      manualEntries,
    });
  }

  const currentTotals = employees.reduce((acc, employee) => {
    const current = employee.current;
    return {
      salary: roundMoney(acc.salary + Number(current.weeklySalary || 0)),
      commissions: roundMoney(acc.commissions + Number(current.payableCommissions || 0)),
      totalExpense: roundMoney(acc.totalExpense + Number(current.weeklySalary || 0) + Number(current.payableCommissions || 0)),
      deductions: roundMoney(acc.deductions + Number(current.grossDeduction || 0)),
      netPayout: roundMoney(acc.netPayout + Number(current.netPayout || 0)),
      exchangeFee: roundMoney(acc.exchangeFee + Number(current.exchangeFee || 0)),
      netAfterExchange: roundMoney(acc.netAfterExchange + Number(current.netAfterExchange || 0)),
      advancesApplied: roundMoney(acc.advancesApplied + Number(current.advancesApplied || 0)),
      pendingCreditsApplied: roundMoney(acc.pendingCreditsApplied + Number(current.pendingCreditsApplied || 0)),
      finalPayout: roundMoney(acc.finalPayout + Number(current.finalPayout || 0)),
    };
  }, {
    salary: 0,
    commissions: 0,
    totalExpense: 0,
    deductions: 0,
    netPayout: 0,
    exchangeFee: 0,
    netAfterExchange: 0,
    advancesApplied: 0,
    pendingCreditsApplied: 0,
    finalPayout: 0,
  });

  const globalHistory = await loadGlobalHistory(pool);

  return {
    generatedAt: now.toISOString(),
    spreadsheetId: '',
    exchangeFeeRate: DEFAULT_EXCHANGE_FEE_RATE,
    period: {
      start: preview.period.start,
      end: preview.period.end,
      label: preview.period.label,
      weekLabel: periodLabel,
    },
    employees,
    summary: {
      currentTotals,
      historyWeeks: globalHistory.weeks,
      historyMonths: globalHistory.months,
      historyTotal: globalHistory.total,
    },
  };
};

const syncRequestSchema = z.object({
  token: z.string().min(16).max(200),
  spreadsheetId: z.string().min(10).max(120),
  entries: z.array(z.object({
    externalId: z.string().min(1).max(120),
    employeeId: z.union([z.number(), z.string()]).optional(),
    date: z.string().max(40).optional(),
    type: z.string().max(60).optional(),
    amount: z.union([z.number(), z.string()]).optional(),
    note: z.string().max(500).optional(),
    row: z.number().optional(),
  })).max(1000).optional(),
});

const timingSafeEqualText = (left: string, right: string): boolean => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};

export const handleGoogleSheetsSyncRequest = async (
  pool: Pool,
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
): Promise<boolean> => {
  if (pathname !== '/api/integrations/google-sheets/sync') return false;
  if (request.method !== 'POST') {
    sendJson(response, 405, { ok: false, message: 'Método no permitido' });
    return true;
  }

  let parsedBody: z.infer<typeof syncRequestSchema>;
  try {
    parsedBody = syncRequestSchema.parse(await readBody(request, 4 * 1024 * 1024));
  } catch {
    sendJson(response, 400, { ok: false, message: 'Solicitud de sincronización inválida' });
    return true;
  }

  const config = await readGoogleSheetsSettings(pool);
  if (!config.enabled || !config.spreadsheetId || !config.syncToken) {
    sendJson(response, 503, { ok: false, message: 'La sincronización con Google Sheets no está activada en Radar' });
    return true;
  }
  if (PROTECTED_SPREADSHEET_IDS.has(parsedBody.spreadsheetId)) {
    sendJson(response, 403, { ok: false, message: 'Archivo de Google Sheets protegido' });
    return true;
  }
  if (parsedBody.spreadsheetId !== config.spreadsheetId) {
    sendJson(response, 403, { ok: false, message: 'El archivo de Google Sheets no coincide con el configurado en Radar' });
    return true;
  }
  if (!timingSafeEqualText(parsedBody.token, config.syncToken)) {
    await recordGoogleSheetsSyncResult(pool, 'error', 'Token de sincronización inválido').catch(() => {});
    sendJson(response, 401, { ok: false, message: 'Token de sincronización inválido' });
    return true;
  }

  try {
    const syncResults: SheetManualEntryResult[] = parsedBody.entries && parsedBody.entries.length > 0
      ? await upsertManualEntriesFromSheet(pool, parsedBody.entries)
      : [];
    const snapshot = await buildGoogleSheetsSnapshot(pool, new Date());
    snapshot.spreadsheetId = parsedBody.spreadsheetId;
    await recordGoogleSheetsSyncResult(pool, 'ok', null);
    sendJson(response, 200, {
      ok: true,
      syncResults,
      ...snapshot,
    });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Error al sincronizar';
    await recordGoogleSheetsSyncResult(pool, 'error', message).catch(() => {});
    sendJson(response, 500, { ok: false, message: 'No se pudo sincronizar con Radar. Intenta nuevamente.' });
    return true;
  }
};
