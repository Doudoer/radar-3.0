import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { buildPayrollSettlement } from '../src/utils/payroll';
import {
  consumeManualEntriesForSettlement,
  loadPendingManualEntries,
  upsertManualEntriesFromSheet,
  type PayrollManualEntry,
} from '../src/server/payrollManualEntries';

const rawEntry = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  user_id: 7,
  external_id: 'SHEET-1',
  entry_type: 'advance',
  amount: '25.00',
  applied_amount: '5.00',
  entry_date: '2026-11-10',
  notes: null,
  status: 'partial',
  applied_settlement_id: null,
  applied_at: null,
  created_at: null,
  updated_at: null,
  ...overrides,
});

describe('entradas manuales de nómina', () => {
  it('carga pendientes por fecha de corte y separa adelantos de pendientes atrasados', async () => {
    const rows = [
      rawEntry(),
      rawEntry({ id: 2, external_id: 'SHEET-2', entry_type: 'payment', amount: '10.00', applied_amount: '0.00', entry_date: '2026-11-11', status: 'pending' }),
      rawEntry({ id: 3, external_id: 'SHEET-3', entry_type: 'pending_owed', amount: '15.00', applied_amount: '0.00', entry_date: '2026-11-12', status: 'pending' }),
      rawEntry({ id: 4, external_id: 'SHEET-4', amount: '99.00', applied_amount: '0.00', entry_date: '2026-12-01', status: 'pending' }),
    ];
    const query = vi.fn(async (_sql: string, params: unknown[] = []) => {
      const periodEnd = String(params[1] || '');
      return [rows.filter((row) => String(row.entry_date) <= periodEnd), []];
    });
    const executor = { query } as unknown as Pick<Pool, 'query'>;

    const result = await loadPendingManualEntries(executor as Pool, 7, new Date('2026-11-15T00:00:00.000Z'));

    expect(result.entries).toHaveLength(3);
    expect(result.advancesAvailable).toBe(30);
    expect(result.pendingCreditsAvailable).toBe(15);
    expect(query.mock.calls[0][1]).toEqual([7, '2026-11-14']);
    expect(String(query.mock.calls[0][0])).toContain("status IN ('pending', 'partial')");
  });

  it('consume pendientes completos y reparte adelantos FIFO con estado parcial', async () => {
    const entries: PayrollManualEntry[] = [
      {
        id: 1, userId: 7, externalId: 'SHEET-1', entryType: 'advance', amount: 25, appliedAmount: 5,
        remainingAmount: 20, entryDate: '2026-11-10', note: '', status: 'partial', statusLabel: 'Parcial',
        appliedSettlementId: null, appliedAt: null, createdAt: null, updatedAt: null,
      },
      {
        id: 2, userId: 7, externalId: 'SHEET-2', entryType: 'payment', amount: 10, appliedAmount: 0,
        remainingAmount: 10, entryDate: '2026-11-11', note: '', status: 'pending', statusLabel: 'Pendiente',
        appliedSettlementId: null, appliedAt: null, createdAt: null, updatedAt: null,
      },
      {
        id: 3, userId: 7, externalId: 'SHEET-3', entryType: 'pending_owed', amount: 15, appliedAmount: 0,
        remainingAmount: 15, entryDate: '2026-11-12', note: '', status: 'pending', statusLabel: 'Pendiente',
        appliedSettlementId: null, appliedAt: null, createdAt: null, updatedAt: null,
      },
    ];
    const execute = vi.fn(async () => [{ affectedRows: 1 }, []]);
    const settlement = buildPayrollSettlement({
      weeklySalary: 100,
      pendingCredits: 15,
      advances: 24,
    });
    expect(settlement).toMatchObject({
      netPayout: 100,
      exchangeFee: 5,
      netAfterExchange: 95,
      pendingCreditsApplied: 15,
      advancesApplied: 24,
      finalPayout: 86,
    });

    const consumed = await consumeManualEntriesForSettlement(
      { execute } as unknown as Pool,
      entries,
      settlement,
      88,
      '2026-11-15 00:00:00',
    );

    expect(consumed).toBe(3);
    expect(execute).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("SET applied_amount = amount"),
      [88, '2026-11-15 00:00:00', 3],
    );
    expect(execute).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('SET applied_amount = ?'),
      [25, 'applied', 88, '2026-11-15 00:00:00', 1],
    );
    expect(execute).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('SET applied_amount = ?'),
      [4, 'partial', 88, '2026-11-15 00:00:00', 2],
    );
  });

  it('registra, actualiza y protege entradas ya aplicadas desde Google Sheets', async () => {
    type StoredRow = {
      id: number;
      user_id: number;
      external_id: string;
      entry_type: string;
      amount: number;
      applied_amount: number;
      entry_date: string;
      notes: string | null;
      source: string;
      status: string;
      applied_settlement_id: null;
      applied_at: null;
      created_at: null;
      updated_at: null;
    };
    const stored = new Map<string, StoredRow>();
    let nextId = 1;
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM users')) return [[{ id: 7 }], []];
      if (sql.includes('FROM payroll_manual_entries WHERE external_id = ?')) {
        const row = stored.get(String(params[0]));
        return [row ? [{ ...row }] : [], []];
      }
      return [[], []];
    });
    const execute = vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('INSERT INTO payroll_manual_entries')) {
        const [userId, externalId, entryType, amount, date, notes] = params;
        stored.set(String(externalId), {
          ...rawEntry(),
          id: nextId,
          user_id: Number(userId),
          external_id: String(externalId),
          entry_type: String(entryType),
          amount: Number(amount),
          applied_amount: 0,
          entry_date: String(date),
          notes: notes ? String(notes) : null,
          status: 'pending',
          source: 'google_sheets',
        });
        nextId += 1;
        return [{ insertId: nextId - 1, affectedRows: 1 }, []];
      }
      if (sql.includes('UPDATE payroll_manual_entries')) {
        const [entryType, amount, date, notes, id] = params;
        for (const row of stored.values()) {
          if (row.id === Number(id)) {
            row.entry_type = String(entryType);
            row.amount = Number(amount);
            row.entry_date = String(date);
            row.notes = notes ? String(notes) : null;
          }
        }
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 1 }, []];
    });
    const pool = { query, execute } as unknown as Pool;

    const first = await upsertManualEntriesFromSheet(pool, [
      { externalId: 'SHEET-1', employeeId: 7, date: '2026-11-20', type: 'adelanto', amount: '10,50', note: 'Semana' },
      { externalId: 'SHEET-2', employeeId: 7, date: '2026-11-20', type: 'otro', amount: 5 },
      { externalId: 'SHEET-3', employeeId: 99, date: '2026-11-20', type: 'adelanto', amount: 5 },
    ]);
    expect(first[0]).toMatchObject({ ok: true, status: 'pending', amount: 10.5, message: 'Registrado en Radar' });
    expect(first[1]).toMatchObject({ ok: false, status: 'error' });
    expect(first[2]).toMatchObject({ ok: false, status: 'error', message: 'Empleado no activo en Radar' });

    const updated = await upsertManualEntriesFromSheet(pool, [
      { externalId: 'SHEET-1', employeeId: 7, date: '2026-11-21', type: 'Pago realizado', amount: 12 },
    ]);
    expect(updated[0]).toMatchObject({ ok: true, message: 'Actualizado', amount: 12 });
    expect(stored.get('SHEET-1')).toMatchObject({ entry_type: 'payment', amount: 12, entry_date: '2026-11-21' });

    const current = stored.get('SHEET-1')!;
    current.status = 'applied';
    current.applied_amount = 12;
    const executeCallsBefore = execute.mock.calls.length;
    const applied = await upsertManualEntriesFromSheet(pool, [
      { externalId: 'SHEET-1', employeeId: 7, date: '2026-11-22', type: 'adelanto', amount: 99 },
    ]);
    expect(applied[0]).toMatchObject({
      ok: true,
      status: 'applied',
      appliedAmount: 12,
      amount: 12,
      message: 'La entrada ya fue aplicada en una liquidación; no se modificó.',
    });
    expect(execute.mock.calls.length).toBe(executeCallsBefore);
  });
});
