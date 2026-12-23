import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { buildPayrollSettlement } from '../src/utils/payroll';
import {
  PROTECTED_SPREADSHEET_IDS,
  buildGoogleSheetsSnapshot,
  getGoogleSheetsPublicStatus,
  handleGoogleSheetsSyncRequest,
  isGoogleSheetsSpreadsheetIdValid,
  saveGoogleSheetsSettings,
} from '../src/server/googleSheetsSync';
import { getPayrollPreview } from '../src/server/penalties';

vi.mock('../src/server/penalties', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/server/penalties')>();
  return { ...actual, getPayrollPreview: vi.fn() };
});

const OLD_SHEET_ID = '1xKxluRrjCTlu0jaVl6lHlYnejJpFFRbpJXlPBm6H-tc';
const NEW_SHEET_ID = '1mrYxVKTNHV_irEKJ6r9i_-zHmfP0CYsPnPJncyiOXIg';
const TOKEN = 'a'.repeat(64);

const makePool = (initialSettings: Record<string, string> = {}) => {
  const settings = new Map<string, string>(Object.entries(initialSettings));
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const queried: Array<{ sql: string; params: unknown[] }> = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    queried.push({ sql, params });
    if (sql.includes('FROM app_settings')) {
      const rows = params
        .map((key) => ({ setting_key: String(key), setting_value: settings.get(String(key)) || '' }))
        .filter((row) => settings.has(row.setting_key));
      return [rows, []];
    }
    if (sql.includes('FROM users')) return [[{ id: 7 }], []];
    if (sql.includes('FROM payroll_manual_entries') && sql.includes('WHERE external_id = ?')) return [[], []];
    if (sql.includes('FROM payroll_manual_entries')) return [[], []];
    if (sql.includes('FROM payroll_settlements')) {
      if (sql.includes('WHERE user_id = ? AND mode')) {
        return [[{
          period_start: '2026-11-09',
          period_end: '2026-11-15',
          weekly_salary: '100.00',
          payable_commissions: '25.00',
          total_deductions: '5.00',
          applied_deduction: '5.00',
          net_payout: '120.00',
          status: 'finalized',
          breakdown: JSON.stringify(buildPayrollSettlement({
            weeklySalary: 100,
            payableCommissions: 25,
            automaticPenalties: 10,
            advances: 10,
            pendingCredits: 5,
          })),
          exchange_fee_rate: '0.0500',
          exchange_fee: '6.00',
          net_after_exchange: '114.00',
          advances_applied: '10.00',
          pending_credit_applied: '5.00',
          final_payout: '109.00',
        }], []];
      }
      if (sql.includes("DATE_FORMAT(period_end, '%Y-%m')")) {
        return [[{ month_key: '2026-11', salary: '100.00', commissions: '25.00', weeks: 1 }], []];
      }
      if (sql.includes('GROUP BY period_start')) {
        return [[{
          period_start: '2026-11-09',
          period_end: '2026-11-15',
          salary: '100.00',
          commissions: '25.00',
          employees: 1,
        }], []];
      }
      if (sql.includes('COUNT(DISTINCT')) {
        return [[{ salary: '100.00', commissions: '25.00', weeks: 1 }], []];
      }
    }
    return [[], []];
  });
  const execute = vi.fn(async (sql: string, params: unknown[] = []) => {
    executed.push({ sql, params });
    if (sql.includes('INTO app_settings')) {
      settings.set(String(params[0]), String(params[1] ?? ''));
    }
    return [{ affectedRows: 1, insertId: 1 }, []];
  });
  return {
    pool: { query, execute } as unknown as Pool,
    settings,
    queried,
    executed,
  };
};

const makeResponse = () => {
  let status = 0;
  let body = '';
  const response = {
    req: { headers: {} },
    writeHead(code: number) { status = code; },
    end(chunk?: unknown) {
      if (chunk !== undefined) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    },
  };
  return {
    response: response as unknown as ServerResponse,
    get status() { return status; },
    json: () => JSON.parse(body),
  };
};

const makeRequest = (method: string, body: unknown) => {
  const stream = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(stream, {
    method,
    headers: { 'content-type': 'application/json' },
  });
  return stream as unknown as IncomingMessage;
};

describe('configuración Google Sheets', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.GOOGLE_SHEETS_SYNC_ENABLED;
    delete process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
    delete process.env.GOOGLE_SHEETS_SYNC_TOKEN;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('protege la hoja antigua y acepta solo IDs válidos', () => {
    expect(PROTECTED_SPREADSHEET_IDS.has(OLD_SHEET_ID)).toBe(true);
    expect(isGoogleSheetsSpreadsheetIdValid(OLD_SHEET_ID)).toBe(false);
    expect(isGoogleSheetsSpreadsheetIdValid(NEW_SHEET_ID)).toBe(true);
    expect(isGoogleSheetsSpreadsheetIdValid('corto')).toBe(false);
  });

  it('rechaza guardar la hoja protegida y exige ID y token para activar', async () => {
    const { pool, settings } = makePool();
    await expect(saveGoogleSheetsSettings(pool, { spreadsheetId: OLD_SHEET_ID })).rejects.toThrow(/protegido/);
    await expect(saveGoogleSheetsSettings(pool, { spreadsheetId: NEW_SHEET_ID, enabled: true })).rejects.toThrow(/token/i);
    expect(settings.has('google_sheets.spreadsheet_id')).toBe(false);
  });

  it('guarda URL, rota el token y lo devuelve una sola vez enmascarado en el estado público', async () => {
    const { pool } = makePool();
    const saved = await saveGoogleSheetsSettings(
      pool,
      { spreadsheetId: `https://docs.google.com/spreadsheets/d/${NEW_SHEET_ID}/edit#gid=0`, rotateToken: true, enabled: true },
      4,
    );
    expect(saved.config).toMatchObject({ enabled: true, spreadsheetId: NEW_SHEET_ID });
    expect(saved.generatedToken).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.config.syncToken).toBe(saved.generatedToken);

    const status = await getGoogleSheetsPublicStatus(pool);
    expect(status).toMatchObject({ enabled: true, spreadsheetId: NEW_SHEET_ID, tokenConfigured: true });
    expect(status.tokenMasked).toContain('••••');
    expect(JSON.stringify(status)).not.toContain(saved.generatedToken);
  });
});

describe('endpoint de sincronización Google Sheets', () => {
  it('rechaza métodos, token y archivo incorrectos antes de armar el snapshot', async () => {
    const { pool } = makePool({
      'google_sheets.enabled': '1',
      'google_sheets.spreadsheet_id': NEW_SHEET_ID,
      'google_sheets.sync_token': TOKEN,
    });
    vi.mocked(getPayrollPreview).mockClear();

    const methodRes = makeResponse();
    expect(await handleGoogleSheetsSyncRequest(pool, makeRequest('GET', {}), methodRes.response, '/api/integrations/google-sheets/sync')).toBe(true);
    expect(methodRes.status).toBe(405);

    const protectedRes = makeResponse();
    await handleGoogleSheetsSyncRequest(pool, makeRequest('POST', { token: TOKEN, spreadsheetId: OLD_SHEET_ID }), protectedRes.response, '/api/integrations/google-sheets/sync');
    expect(protectedRes.status).toBe(403);

    const mismatchRes = makeResponse();
    await handleGoogleSheetsSyncRequest(pool, makeRequest('POST', { token: TOKEN, spreadsheetId: '1aaaaaaaaaaaaaaaaaaaaaaaaaaa' }), mismatchRes.response, '/api/integrations/google-sheets/sync');
    expect(mismatchRes.status).toBe(403);

    const tokenRes = makeResponse();
    await handleGoogleSheetsSyncRequest(pool, makeRequest('POST', { token: 'b'.repeat(64), spreadsheetId: NEW_SHEET_ID }), tokenRes.response, '/api/integrations/google-sheets/sync');
    expect(tokenRes.status).toBe(401);
    expect(getPayrollPreview).not.toHaveBeenCalled();

    expect(await handleGoogleSheetsSyncRequest(pool, makeRequest('POST', {}), makeResponse().response, '/api/other')).toBe(false);
  });

  it('devuelve 503 cuando la sincronización no está activada', async () => {
    const { pool } = makePool();
    const res = makeResponse();
    await handleGoogleSheetsSyncRequest(pool, makeRequest('POST', { token: TOKEN, spreadsheetId: NEW_SHEET_ID }), res.response, '/api/integrations/google-sheets/sync');
    expect(res.status).toBe(503);
    expect(res.json().ok).toBe(false);
  });

  it('procesa entradas manuales y devuelve snapshot con comisión, adelantos e histórico de gastos', async () => {
    const { pool, queried, executed } = makePool({
      'google_sheets.enabled': '1',
      'google_sheets.spreadsheet_id': NEW_SHEET_ID,
      'google_sheets.sync_token': TOKEN,
    });
    vi.mocked(getPayrollPreview).mockResolvedValue({
      mode: 'official',
      period: { start: '2026-11-16', end: '2026-11-22', label: '16 – 22 nov 2026' },
      rows: [{
        userId: 7,
        name: 'Ana López',
        role: 'asesor',
        periodStart: '2026-11-16',
        periodEnd: '2026-11-22',
        mode: 'official',
        finalized: false,
        settlement: buildPayrollSettlement({
          weeklySalary: 120,
          payableCommissions: 30,
          advances: 10,
        }),
        payableSalesCount: 0,
        payableDeliveryCount: 0,
        currentSalesCount: 0,
        currentDeliveryCount: 0,
        supervisorPaidDeliveryCommissions: 0,
      }],
    });

    const res = makeResponse();
    await handleGoogleSheetsSyncRequest(
      pool,
      makeRequest('POST', {
        token: TOKEN,
        spreadsheetId: NEW_SHEET_ID,
        entries: [{
          externalId: 'SHEET-1',
          employeeId: 7,
          date: '2026-11-18',
          type: 'Adelanto',
          amount: 10,
          note: 'Efectivo',
        }],
      }),
      res.response,
      '/api/integrations/google-sheets/sync',
    );

    expect(res.status).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.spreadsheetId).toBe(NEW_SHEET_ID);
    expect(body.syncResults[0]).toMatchObject({ externalId: 'SHEET-1', ok: true, status: 'pending' });
    expect(body.employees[0]).toMatchObject({
      userId: 7,
      name: 'Ana López',
      sheetName: 'Ana López',
      current: {
        weekLabel: '16 – 22 nov 2026',
        netPayout: 150,
        exchangeFee: 7.5,
        netAfterExchange: 142.5,
        advancesApplied: 10,
        finalPayout: 132.5,
        statusLabel: 'En curso',
      },
    });
    expect(body.employees[0].history[0]).toMatchObject({
      salary: 100,
      commissions: 25,
      totalExpense: 125,
      exchangeFee: 6,
      advancesApplied: 10,
      pendingCreditsApplied: 5,
      finalPayout: 109,
    });
    expect(body.summary.currentTotals).toMatchObject({
      salary: 120,
      commissions: 30,
      totalExpense: 150,
      netPayout: 150,
      exchangeFee: 7.5,
      advancesApplied: 10,
      finalPayout: 132.5,
    });
    expect(body.summary.historyWeeks[0]).toMatchObject({ salary: 100, commissions: 25, totalExpense: 125 });
    expect(body.summary.historyMonths[0]).toMatchObject({ salary: 100, commissions: 25, totalExpense: 125 });
    expect(body.summary.historyTotal).toMatchObject({ salary: 100, commissions: 25, totalExpense: 125 });

    expect(executed.some((call) => call.sql.includes('INSERT INTO payroll_manual_entries'))).toBe(true);
    expect(queried.some((call) => call.sql.includes('FROM payroll_manual_entries'))).toBe(true);
  });
});

describe('snapshot de Google Sheets', () => {
  it('genera nombres de pestaña únicos y saneados sin tocar Principal ni Histórico', async () => {
    const { pool } = makePool();
    vi.mocked(getPayrollPreview).mockResolvedValue({
      mode: 'official',
      period: { start: '2026-11-16', end: '2026-11-22', label: '16 – 22 nov 2026' },
      rows: [
        {
          userId: 1, name: 'Principal', role: 'asesor', periodStart: '2026-11-16', periodEnd: '2026-11-22',
          mode: 'official', finalized: false,
          settlement: buildPayrollSettlement({ weeklySalary: 100 }),
          payableSalesCount: 0, payableDeliveryCount: 0, currentSalesCount: 0, currentDeliveryCount: 0, supervisorPaidDeliveryCommissions: 0,
        },
        {
          userId: 2, name: 'Ana/Test: Largo', role: 'asesor', periodStart: '2026-11-16', periodEnd: '2026-11-22',
          mode: 'official', finalized: false,
          settlement: buildPayrollSettlement({ weeklySalary: 100 }),
          payableSalesCount: 0, payableDeliveryCount: 0, currentSalesCount: 0, currentDeliveryCount: 0, supervisorPaidDeliveryCommissions: 0,
        },
        {
          userId: 3, name: 'Ana/Test: Largo', role: 'asesor', periodStart: '2026-11-16', periodEnd: '2026-11-22',
          mode: 'official', finalized: false,
          settlement: buildPayrollSettlement({ weeklySalary: 100 }),
          payableSalesCount: 0, payableDeliveryCount: 0, currentSalesCount: 0, currentDeliveryCount: 0, supervisorPaidDeliveryCommissions: 0,
        },
      ],
    });

    const snapshot = await buildGoogleSheetsSnapshot(pool, new Date('2026-11-18T15:00:00.000Z'));
    const names = snapshot.employees.map((employee) => employee.sheetName);
    expect(names[0]).toBe('Empleado 1');
    expect(names[1]).not.toMatch(/[\\/?*\[\]:]/);
    expect(names[1].length).toBeLessThanOrEqual(31);
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(names.length);
    expect(names.map((name) => name.toLowerCase())).not.toContain('principal');
    expect(names.map((name) => name.toLowerCase())).not.toContain('histórico');
  });
});
