import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { finalizePayPeriod, getPayrollPreview, runPayrollSchedulerTick } from '../src/server/penalties';

type Call = { sql: string; params: unknown[] };

const connFactory = (opts: {
  existingRows?: Record<string, unknown>[];
  penalties?: Record<string, unknown>[];
  adjustments?: Record<string, unknown>[];
  faults?: Record<string, unknown>[];
  carryovers?: Record<string, unknown>[];
}) => {
  const executed: Call[] = [];
  const queried: Call[] = [];
  const connection = {
    beginTransaction: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
    release: vi.fn(() => {}),
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queried.push({ sql, params });
      if (sql.includes('FROM payroll_settlements')) return [opts.existingRows || [], []];
      if (sql.includes('FROM order_penalties')) return [opts.penalties || [], []];
      if (sql.includes('FROM payroll_adjustments')) return [opts.adjustments || [], []];
      if (sql.includes('FROM employee_faults')) return [opts.faults || [], []];
      if (sql.includes('FROM employee_penalty_carryover')) return [opts.carryovers || [], []];
      return [[], []];
    }),
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      executed.push({ sql, params });
      if (sql.includes('INSERT INTO payroll_settlements')) return [{ insertId: 55, affectedRows: 1 }, []];
      return [{ affectedRows: 1 }, []];
    }),
  };
  return { connection, executed, queried };
};

const makePool = (handlers: {
  users: Record<string, unknown>[];
  commissions?: Record<string, unknown>[][];
  stored?: Record<string, unknown>[];
  settings?: Record<string, unknown>[];
  connections: ReturnType<typeof connFactory>['connection'][];
}) => {
  const commissionsQueue = [...(handlers.commissions || [])];
  const queried: Call[] = [];
  const executed: Call[] = [];
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queried.push({ sql, params });
      if (sql.includes('FROM users')) return [handlers.users, []];
      if (sql.includes('FROM app_settings')) return [handlers.settings || [], []];
      if (sql.includes('FROM payroll_settlements')) return [handlers.stored || [], []];
      if (sql.includes('FROM employee_commissions c') && sql.includes('WHERE c.user_id = ?')) {
        return [commissionsQueue.shift() || [], []];
      }
      return [[], []];
    }),
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      executed.push({ sql, params });
      return [{ affectedRows: 1, insertId: 1 }, []];
    }),
    getConnection: vi.fn(async () => {
      const next = handlers.connections.shift();
      if (!next) throw new Error('No hay conexión simulada');
      return next;
    }),
  };
  return { pool: pool as unknown as Pool, queried, executed };
};

const commissionRow = (id: number, type: string, amount: number, earnedAt: string) => ({
  id,
  user_id: 9,
  order_id: 100 + id,
  type,
  amount: String(amount),
  status: 'earned',
  notes: null,
  available_at: earnedAt,
  earned_at: earnedAt,
  voided_at: null,
  created_at: earnedAt,
  order_code: `ORD-${id}`,
  year: 2020,
  brand: 'Toyota',
  make: null,
  model: 'Corolla',
  order_created_at: earnedAt,
  first_name: 'Cliente',
  last_name: null,
});

describe('cierre oficial de nómina', () => {
  it('congela el desglose, aplica deducciones, marca comisiones y actualiza arrastre', async () => {
    const periodEnd = new Date('2026-11-29T00:00:00.000Z');
    const currentItems = [
      commissionRow(1, 'downpayment_sale', 5, '2026-11-24T15:00:00.000Z'),
      commissionRow(2, 'downpayment_sale', 5, '2026-11-25T15:00:00.000Z'),
      commissionRow(3, 'downpayment_sale', 5, '2026-11-26T15:00:00.000Z'),
    ];
    const payableItems = [
      commissionRow(4, 'downpayment_sale', 5, '2026-11-17T15:00:00.000Z'),
      commissionRow(5, 'downpayment_sale', 5, '2026-11-18T15:00:00.000Z'),
      commissionRow(6, 'downpayment_sale', 5, '2026-11-19T15:00:00.000Z'),
      commissionRow(7, 'downpayment_sale', 5, '2026-11-20T15:00:00.000Z'),
      commissionRow(8, 'delivered_closed', 2, '2026-11-21T15:00:00.000Z'),
    ];
    const conn = connFactory({
      penalties: [{ amount: '3.00' }, { amount: '2.00' }],
      adjustments: [
        { id: 10, adjustment_type: 'fault_appeal_credit', direction: 'credit', amount: '4.00', status: 'pending', reason: 'Apelación', period_end: null, order_id: null, created_at: null },
        { id: 11, adjustment_type: 'cancellation_10d', direction: 'debit', amount: '5.00', status: 'pending', reason: 'Cancelación', period_end: null, order_id: 77, created_at: null },
      ],
      faults: [{ id: 20, amount: '3.00' }],
      carryovers: [{ carryover_amount: '2.00', covered_amount: '0.00' }],
    });
    const { pool } = makePool({
      users: [{ id: 9, name: 'Ana', role: 'asesor', weekly_salary: '120.00' }],
      commissions: [currentItems, payableItems],
      connections: [conn.connection],
    });

    const result = await finalizePayPeriod(pool, periodEnd, { closedBy: 4, now: periodEnd });

    expect(result).toMatchObject({
      finalized: 1,
      skippedExisting: 0,
      totalNetPayout: 131,
      periodStart: '2026-11-22T00:00:00.000Z',
      periodEnd: '2026-11-29T00:00:00.000Z',
    });

    const insert = conn.executed.find((call) => call.sql.includes('INSERT INTO payroll_settlements'));
    expect(insert).toBeTruthy();
    expect(insert?.params.slice(0, 19)).toEqual([
      9,
      '2026-11-22 00:00:00',
      '2026-11-29 00:00:00',
      '2026-11-29 00:00:00',
      120,
      22,
      15,
      0,
      5,
      3,
      2,
      4,
      5,
      -1,
      10,
      10,
      11,
      0,
      131,
    ]);
    const breakdown = JSON.parse(String(insert?.params[19]));
    expect(breakdown).toMatchObject({
      mode: 'official',
      automaticPenaltyCount: 2,
      manualFaultCount: 1,
      adjustmentIds: [10, 11],
      faultIds: [20],
      payableSalesCount: 4,
      payableDeliveryCount: 1,
      currentSalesCount: 3,
      currentDeliveryCount: 0,
      baseSalaryProtected: true,
    });

    expect(conn.queried.some((call) => call.sql.includes('UPDATE payroll_adjustments')
      && Array.isArray(call.params[2]) && (call.params[2] as number[]).join(',') === '10,11')).toBe(true);
    expect(conn.queried.some((call) => call.sql.includes('UPDATE employee_faults')
      && Array.isArray(call.params[2]) && (call.params[2] as number[]).join(',') === '20')).toBe(true);
    expect(conn.executed.some((call) => call.sql.includes("SET status = 'paid'")
      && call.params[0] === '2026-11-29 00:00:00'
      && call.params[1] === 55
      && call.params[2] === 9
      && call.params[3] === '2026-11-15 00:00:00'
      && call.params[4] === '2026-11-22 00:00:00')).toBe(true);
    expect(conn.executed.some((call) => call.sql.includes('INSERT INTO employee_penalty_carryover')
      && call.params.join('|') === '9|2026-11-29 00:00:00|0|10|cleared')).toBe(true);
    expect(conn.connection.commit).toHaveBeenCalledTimes(1);
    expect(conn.connection.release).toHaveBeenCalledTimes(1);
  });

  it('ignora amonestaciones automáticas y arrastre para puestos no asesores', async () => {
    const periodEnd = new Date('2026-11-29T00:00:00.000Z');
    const conn = connFactory({
      penalties: [{ amount: '5.00' }],
      faults: [{ id: 30, amount: '2.00' }],
      carryovers: [{ carryover_amount: '7.00', covered_amount: '0.00' }],
    });
    const { pool } = makePool({
      users: [{ id: 1, name: 'Douglas Villalobos', role: 'admin', weekly_salary: 150 }],
      commissions: [[], []],
      connections: [conn.connection],
    });

    await finalizePayPeriod(pool, periodEnd);

    const insert = conn.executed.find((call) => call.sql.includes('INSERT INTO payroll_settlements'));
    expect(insert?.params.slice(4, 19)).toEqual([150, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 2, 150]);
    const breakdown = JSON.parse(String(insert?.params[19]));
    expect(breakdown.automaticPenaltyCount).toBe(0);
  });

  it('omite usuarios con cierre existente sin escribir otra liquidación', async () => {
    const periodEnd = new Date('2026-11-29T00:00:00.000Z');
    const conn = connFactory({ existingRows: [{ id: 88 }] });
    const { pool } = makePool({
      users: [{ id: 9, name: 'Ana', role: 'asesor', weekly_salary: 120 }],
      connections: [conn.connection],
    });

    const result = await finalizePayPeriod(pool, periodEnd);

    expect(result).toMatchObject({ finalized: 0, skippedExisting: 1, totalNetPayout: 0 });
    expect(conn.executed.some((call) => call.sql.includes('INSERT INTO payroll_settlements'))).toBe(false);
    expect(conn.connection.rollback).toHaveBeenCalledTimes(1);
    expect(conn.connection.commit).not.toHaveBeenCalled();
  });

  it('arrastra el déficit y protege el salario cuando no hay comisiones pagables', async () => {
    const periodEnd = new Date('2026-11-29T00:00:00.000Z');
    const conn = connFactory({
      penalties: [{ amount: '4.00' }],
      faults: [{ id: 30, amount: '2.00' }],
      carryovers: [{ carryover_amount: '7.00', covered_amount: '0.00' }],
    });
    const { pool } = makePool({
      users: [{ id: 9, name: 'Ana', role: 'asesor', weekly_salary: 75 }],
      commissions: [[], []],
      connections: [conn.connection],
    });

    const result = await finalizePayPeriod(pool, periodEnd);

    expect(result.totalNetPayout).toBe(75);
    const insert = conn.executed.find((call) => call.sql.includes('INSERT INTO payroll_settlements'));
    expect(insert?.params.slice(4, 19)).toEqual([75, 0, 0, 0, 4, 2, 7, 0, 0, 0, 13, 0, 0, 13, 75]);
    expect(conn.executed.some((call) => call.sql.includes("SET status = 'paid'"))).toBe(false);
    expect(conn.executed.some((call) => call.sql.includes('INSERT INTO employee_penalty_carryover')
      && call.params.join('|') === '9|2026-11-29 00:00:00|13|0|pending')).toBe(true);
  });
});

describe('vista previa de nómina', () => {
  const anchor = new Date('2026-11-25T15:00:00.000Z');

  it('usa los conteos guardados en el cierre oficial sin recalcular comisiones', async () => {
    const storedBreakdown = {
      mode: 'official',
      weeklySalary: 120,
      payableCommissions: 22,
      automaticPenalties: 5,
      manualFaults: 3,
      previousCarryoverDebt: 2,
      adjustmentsCredit: 4,
      adjustmentsDebit: 5,
      adjustmentsNet: -1,
      netPayableCommissions: 21,
      totalDeductions: 10,
      appliedDeduction: 10,
      netCommissions: 11,
      nextCarryoverDebt: 0,
      netPayout: 131,
      baseSalaryProtected: true,
      payableSalesCount: 4,
      payableDeliveryCount: 1,
      currentSalesCount: 3,
      currentDeliveryCount: 0,
    };
    const { pool } = makePool({
      users: [{ id: 9, name: 'Ana', role: 'asesor', weekly_salary: 120 }],
      stored: [{ breakdown: JSON.stringify(storedBreakdown), net_payout: '131.00', weekly_salary: '120.00' }],
      settings: [
        { setting_key: 'penalties.enabled', setting_value: '0' },
        { setting_key: 'penalties.accrual_since', setting_value: '2026-11-01 00:00:00' },
      ],
      connections: [],
    });

    const preview = await getPayrollPreview(pool, 'official', anchor, anchor);

    expect(preview.mode).toBe('official');
    expect(preview.period.end).toBe('2026-11-29T00:00:00.000Z');
    expect(preview.rows).toHaveLength(1);
    expect(preview.rows[0]).toMatchObject({
      userId: 9,
      finalized: true,
      payableSalesCount: 4,
      payableDeliveryCount: 1,
      currentSalesCount: 3,
      currentDeliveryCount: 0,
      settlement: { netPayout: 131, netCommissions: 11 },
    });
  });

  it('deja en cero amonestaciones automáticas y arrastre para un gerente en la vista previa', async () => {
    const { pool, queried } = makePool({
      users: [{ id: 1, name: 'Douglas Villalobos', role: 'admin', weekly_salary: 150 }],
      commissions: [[], []],
      stored: [],
      settings: [
        { setting_key: 'penalties.enabled', setting_value: '0' },
        { setting_key: 'penalties.accrual_since', setting_value: '2026-11-01 00:00:00' },
      ],
      connections: [],
    });
    const preview = await getPayrollPreview(pool, 'official', anchor, anchor);

    expect(preview.rows[0].settlement).toMatchObject({
      automaticPenalties: 0,
      previousCarryoverDebt: 0,
      netPayout: 150,
    });
    expect(queried.some((call) => call.sql.includes('FROM order_penalties'))).toBe(false);
    expect(queried.some((call) => call.sql.includes('FROM employee_penalty_carryover'))).toBe(false);
  });

  it('en modo adelanto excluye la entrega y la muestra como pagada por supervisor', async () => {
    const currentItems = [
      commissionRow(1, 'downpayment_sale', 5, '2026-11-24T15:00:00.000Z'),
      commissionRow(2, 'downpayment_sale', 5, '2026-11-25T15:00:00.000Z'),
      commissionRow(3, 'delivered_closed', 2, '2026-11-24T15:00:00.000Z'),
    ];
    const previousItems = [
      commissionRow(4, 'downpayment_sale', 5, '2026-11-18T15:00:00.000Z'),
    ];
    const { pool, queried } = makePool({
      users: [{ id: 9, name: 'Ana', role: 'asesor', weekly_salary: 120 }],
      commissions: [currentItems, previousItems],
      settings: [
        { setting_key: 'penalties.enabled', setting_value: '0' },
        { setting_key: 'penalties.accrual_since', setting_value: '2026-11-01 00:00:00' },
      ],
      connections: [],
    });

    const preview = await getPayrollPreview(pool, 'advance', anchor, anchor);

    expect(preview.mode).toBe('advance');
    expect(preview.rows[0]).toMatchObject({
      finalized: false,
      mode: 'advance',
      payableSalesCount: 2,
      payableDeliveryCount: 1,
      currentSalesCount: 2,
      currentDeliveryCount: 1,
      supervisorPaidDeliveryCommissions: 2,
    });
    expect(preview.rows[0].settlement).toMatchObject({
      mode: 'advance',
      payableCommissions: 10,
      netCommissions: 10,
      netPayout: 130,
      supervisorPaidDeliveryCommissions: 2,
    });
    expect(queried.some((call) => call.sql.includes('FROM payroll_settlements'))).toBe(false);
  });
});

describe('scheduler de nómina', () => {
  it('no ejecuta cierres cuando otro proceso tiene el candado', async () => {
    const lockConn = {
      query: vi.fn(async (sql: string) => sql.includes('GET_LOCK') ? [[{ acquired: 0 }], []] : [[], []]),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn(async () => [[], []]),
      getConnection: vi.fn(async () => lockConn),
    } as unknown as Pool;

    const result = await runPayrollSchedulerTick(pool, new Date('2026-11-29T00:05:00.000Z'));

    expect(result).toEqual({ ran: false, periodsFinalized: 0, results: [] });
    expect(lockConn.query).toHaveBeenCalledWith(expect.stringContaining("GET_LOCK('radar_payroll_scheduler', 5)"));
    expect(lockConn.query.mock.calls.some(([sql]) => String(sql).includes('RELEASE_LOCK'))).toBe(false);
    expect(lockConn.release).toHaveBeenCalledTimes(1);
  });

  it('cierra como máximo los periodos vencidos hasta el sábado 18:00 y reutiliza el candado', async () => {
    // No hay cierres: el único periodo vencido es el sábado 28 de noviembre 18:00 Honduras.
    const lockConn = {
      query: vi.fn(async (sql: string) => sql.includes('GET_LOCK') ? [[{ acquired: 1 }], []] : [[], []]),
      release: vi.fn(),
    };
    const userConn = connFactory({});
    const connections: Array<typeof lockConn | typeof userConn.connection> = [lockConn, userConn.connection];
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM users')) return [[], []];
        if (sql.includes("MAX(period_end)")) return [[{ last_period_end: null }], []];
        return [[], []];
      }),
      execute: vi.fn(async () => [{ affectedRows: 1 }, []]),
      getConnection: vi.fn(async () => {
        const next = connections.shift();
        if (!next) throw new Error('Sin conexión simulada');
        return next;
      }),
    } as unknown as Pool;

    const result = await runPayrollSchedulerTick(pool, new Date('2026-11-29T00:05:00.000Z'));
    expect(result.ran).toBe(true);
    expect(result.periodsFinalized).toBe(1);
    expect(result.results[0].periodEnd).toBe('2026-11-29T00:00:00.000Z');
  });
});
