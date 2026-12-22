import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyOrderCancellation,
  getUserCommissionsSummary,
  syncCommissionsSinceDate,
} from '../src/server/commissions';
import { evaluateCancellationDiscount } from '../src/utils/commissions';

const NOW = new Date('2026-11-25T15:00:00.000Z');

const baseOrder = (overrides: Record<string, unknown> = {}) => ({
  id: 77,
  order_code: 'ORD-77',
  user_id: 9,
  status: 'Cancelado',
  is_yard_sale: 0,
  created_at: '2026-11-23T15:00:00.000Z',
  downpayment_verified_at: '2026-11-23T15:00:00.000Z',
  delivered_at: null,
  workflow_data: '{}',
  promised_delivery_date: null,
  updated_at: '2026-11-25T15:00:00.000Z',
  canceled_at: '2026-11-25T15:00:00.000Z',
  user_role: 'operator',
  ...overrides,
});

const commission = (overrides: Record<string, unknown> = {}) => ({
  id: 501,
  type: 'downpayment_sale',
  status: 'pending_yard_check',
  notes: null,
  paid_at: null,
  settlement_id: null,
  earned_at: null,
  ...overrides,
});

const createDb = (opts: {
  order?: Record<string, unknown> | null;
  commissions?: Record<string, unknown>[];
  settings?: Record<string, unknown>[];
  insertAffected?: number;
} = {}) => {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db: any = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('FROM app_settings')) return [opts.settings || [], []];
      if (sql.includes('FROM orders o')) return [opts.order ? [opts.order] : [], []];
      if (sql.includes('FROM employee_commissions')) return [opts.commissions || [], []];
      return [[], []];
    }),
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      executed.push({ sql, params });
      if (sql.includes('INSERT INTO payroll_adjustments')) {
        const affectedRows = opts.insertAffected ?? 1;
        return [{ affectedRows, insertId: affectedRows ? 99 : 0 }, []];
      }
      return [{ affectedRows: 1, insertId: 1 }, []];
    }),
  };
  return { db, executed, queries };
};

describe('regla de cancelación de 10 días (evaluador)', () => {
  const config = { windowDays: 10, discountAmount: 5, anchor: 'sale' as const };

  it('aplica el día 10 y excluye el día 11 antes de la entrega', () => {
    const day10 = evaluateCancellationDiscount({
      anchorAt: '2026-11-01T15:00:00Z',
      cancelledAt: '2026-11-11T15:00:00Z',
      config,
    });
    expect(day10).toMatchObject({ applies: true, amount: 5, daysSinceAnchor: 10, reason: 'applies' });

    const day11 = evaluateCancellationDiscount({
      anchorAt: '2026-11-01T15:00:00Z',
      cancelledAt: '2026-11-12T15:00:00Z',
      config,
    });
    expect(day11).toMatchObject({ applies: false, amount: 0, daysSinceAnchor: 11, reason: 'outside_window' });
  });

  it('no aplica a órdenes entregadas, de yarda, desactivadas o anteriores a la vigencia', () => {
    expect(evaluateCancellationDiscount({
      anchorAt: '2026-11-01T15:00:00Z',
      cancelledAt: '2026-11-05T15:00:00Z',
      deliveredAt: '2026-11-04T15:00:00Z',
      config,
    }).reason).toBe('already_delivered');

    expect(evaluateCancellationDiscount({
      anchorAt: '2026-11-01T15:00:00Z',
      cancelledAt: '2026-11-05T15:00:00Z',
      isYardSale: true,
      config,
    }).reason).toBe('yard_excluded');

    expect(evaluateCancellationDiscount({
      anchorAt: '2026-11-01T15:00:00Z',
      cancelledAt: '2026-11-05T15:00:00Z',
      config: { ...config, enabled: false },
    }).reason).toBe('disabled');

    expect(evaluateCancellationDiscount({
      anchorAt: '2026-11-01T15:00:00Z',
      cancelledAt: '2026-11-05T15:00:00Z',
      config: { ...config, effectiveFrom: '2026-11-06T00:00:00Z' },
    }).reason).toBe('before_effective_from');
  });
});

describe('servicio único de cancelación', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('anula la comisión pendiente dentro de los 10 días sin crear ajuste', async () => {
    const { db, executed } = createDb({ order: baseOrder(), commissions: [commission()] });
    const result = await applyOrderCancellation(db, { orderId: 77, source: 'test' });

    expect(result).toMatchObject({ applies: true, amount: 5, commissionAction: 'void_pending', adjustmentCreated: false });
    const voidCall = executed.find((call) => call.params?.includes('voided_cancellation'));
    expect(voidCall).toBeTruthy();
    expect(voidCall?.params).toEqual(['voided_cancellation', 'cancellation_10d', 501, 'pending_yard_check']);
    expect(executed.some((call) => call.sql.includes('INSERT INTO payroll_adjustments'))).toBe(false);
  });

  it('crea un débito idempotente de $5 cuando la comisión ganada ya es pagable en el corte actual', async () => {
    const { db, executed } = createDb({
      order: baseOrder({ created_at: '2026-11-16T15:00:00.000Z' }),
      commissions: [commission({ status: 'earned', earned_at: '2026-11-20T15:00:00.000Z' })],
    });
    const result = await applyOrderCancellation(db, { orderId: 77, actorId: 4, source: 'order_put' });

    expect(result).toMatchObject({ applies: true, amount: 5, commissionAction: 'adjustment', adjustmentCreated: true });
    const insert = executed.find((call) => call.sql.includes('INSERT INTO payroll_adjustments'));
    expect(insert?.sql).toContain("'cancellation_10d'");
    expect(insert?.sql).toContain("'debit'");
    expect(insert?.params[0]).toBe(9);
    expect(insert?.params[1]).toBe(77);
    expect(insert?.params[3]).toBe(5);
    expect(insert?.params[7]).toBe('cancel10d:order:77');
    expect(JSON.parse(String(insert?.params[8]))).toMatchObject({ source: 'order_put', commissionStatus: 'earned' });
    expect(executed.some((call) => call.sql.includes("SET status = 'voided_availability'") && call.sql.includes('employee_commissions'))).toBe(false);
  });

  it('crea débito de $5 cuando la comisión ya fue pagada en un corte cerrado', async () => {
    const { db, executed } = createDb({
      order: baseOrder({ created_at: '2026-11-16T15:00:00.000Z' }),
      commissions: [commission({
        status: 'paid',
        earned_at: '2026-11-16T16:00:00.000Z',
        paid_at: '2026-11-22T00:00:00.000Z',
        settlement_id: 12,
      })],
    });
    const result = await applyOrderCancellation(db, { orderId: 77 });

    expect(result.commissionAction).toBe('adjustment');
    const insert = executed.find((call) => call.sql.includes('INSERT INTO payroll_adjustments'));
    expect(JSON.parse(String(insert?.params[8]))).toMatchObject({ commissionStatus: 'paid' });
  });

  it('anula sin ajuste una comisión ganada dentro del periodo abierto', async () => {
    const { db, executed } = createDb({
      order: baseOrder(),
      commissions: [commission({ status: 'earned', earned_at: '2026-11-24T15:00:00.000Z' })],
    });
    const result = await applyOrderCancellation(db, { orderId: 77 });

    expect(result).toMatchObject({ applies: true, commissionAction: 'void_pending', adjustmentCreated: false });
    const voidCall = executed.find((call) => call.params?.includes('voided_cancellation'));
    expect(voidCall?.params).toEqual(['voided_cancellation', 'cancellation_10d', 501, 'earned']);
    expect(executed.some((call) => call.sql.includes('INSERT INTO payroll_adjustments'))).toBe(false);
  });

  it('después del día 10 conserva la comisión ganada y no genera descuento automático', async () => {
    const { db, executed } = createDb({
      order: baseOrder({
        created_at: '2026-11-10T15:00:00.000Z',
        downpayment_verified_at: '2026-11-10T15:00:00.000Z',
        canceled_at: '2026-11-21T15:00:00.000Z',
      }),
      commissions: [commission({ status: 'earned', earned_at: '2026-11-11T15:00:00.000Z' })],
    });
    const result = await applyOrderCancellation(db, {
      orderId: 77,
      cancelledAt: '2026-11-21T15:00:00.000Z',
    });

    expect(result).toMatchObject({ applies: false, reason: 'outside_window', amount: 0 });
    expect(executed.some((call) => call.sql.includes('INSERT INTO payroll_adjustments'))).toBe(false);
    expect(executed.some((call) => call.sql.includes('employee_commissions'))).toBe(false);
  });

  it('después del día 10 anula una comisión pendiente que nunca entró a nómina', async () => {
    const { db, executed } = createDb({
      order: baseOrder({
        created_at: '2026-11-10T15:00:00.000Z',
        downpayment_verified_at: '2026-11-10T15:00:00.000Z',
        canceled_at: '2026-11-21T15:00:00.000Z',
      }),
      commissions: [commission()],
    });
    const result = await applyOrderCancellation(db, {
      orderId: 77,
      cancelledAt: '2026-11-21T15:00:00.000Z',
    });

    expect(result).toMatchObject({ applies: false, reason: 'outside_window', commissionAction: 'void_pending' });
    expect(executed.some((call) => call.params?.includes('voided_cancellation'))).toBe(true);
    expect(executed.some((call) => call.sql.includes('INSERT INTO payroll_adjustments'))).toBe(false);
  });

  it('aplica la regla de $5 a una orden reembolsada completa antes de entrega', async () => {
    const { db, executed } = createDb({
      order: baseOrder({ status: 'Reembolsado', created_at: '2026-11-16T15:00:00.000Z' }),
      commissions: [commission({ status: 'earned', earned_at: '2026-11-20T15:00:00.000Z' })],
    });
    const result = await applyOrderCancellation(db, {
      orderId: 77,
      actorId: 4,
      source: 'refund_flow',
      reason: 'Reembolso completo antes de entrega',
    });

    expect(result).toMatchObject({ applies: true, amount: 5, commissionAction: 'adjustment', adjustmentCreated: true });
    const insert = executed.find((call) => call.sql.includes('INSERT INTO payroll_adjustments'));
    expect(JSON.parse(String(insert?.params[8]))).toMatchObject({ source: 'refund_flow' });
  });

  it('no aplica a órdenes ya entregadas, de yarda ni empleados de yarda', async () => {
    const delivered = createDb({ order: baseOrder({ delivered_at: '2026-11-24T15:00:00.000Z' }), commissions: [commission()] });
    await expect(applyOrderCancellation(delivered.db, { orderId: 77 })).resolves.toMatchObject({ applies: false, reason: 'already_delivered' });
    expect(delivered.executed).toHaveLength(0);

    const yardSale = createDb({ order: baseOrder({ is_yard_sale: 1 }), commissions: [commission()] });
    await expect(applyOrderCancellation(yardSale.db, { orderId: 77 })).resolves.toMatchObject({ applies: false, reason: 'yard_excluded' });
    expect(yardSale.executed).toHaveLength(0);

    const yardUser = createDb({ order: baseOrder({ user_role: 'vendedor_yarda' }), commissions: [commission()] });
    await expect(applyOrderCancellation(yardUser.db, { orderId: 77 })).resolves.toMatchObject({ applies: false, reason: 'yard_excluded' });
    expect(yardUser.executed).toHaveLength(0);
  });

  it('exonera por pieza no disponible y anula el pendiente sin crear ajuste de $5', async () => {
    const { db, executed } = createDb({
      order: baseOrder({ workflow_data: JSON.stringify({ yardPieceUnavailable: true }) }),
      commissions: [commission()],
    });
    const result = await applyOrderCancellation(db, { orderId: 77 });

    expect(result).toMatchObject({ applies: false, reason: 'yard_unavailable_exempt', commissionAction: 'void_pending' });
    const voidCall = executed.find((call) => call.sql.includes('voided_availability'));
    expect(voidCall?.params).toEqual(['voided_availability', 'yard_unavailable', 501, 'pending_yard_check']);
    expect(executed.some((call) => call.sql.includes('payroll_adjustments'))).toBe(false);
  });

  it('respeta effective_from y no recalcula cancelaciones anteriores', async () => {
    const { db, executed } = createDb({
      order: baseOrder({ created_at: '2026-11-16T15:00:00.000Z' }),
      commissions: [commission({ status: 'earned', earned_at: '2026-11-17T15:00:00.000Z' })],
      settings: [{ setting_key: 'cancellation_discount.effective_from', setting_value: '2026-12-01T00:00:00.000Z' }],
    });
    const result = await applyOrderCancellation(db, { orderId: 77 });

    expect(result).toMatchObject({ applies: false, reason: 'before_effective_from', amount: 0 });
    expect(executed.some((call) => call.sql.includes('payroll_adjustments'))).toBe(false);
    expect(executed.some((call) => call.sql.includes('employee_commissions'))).toBe(false);
  });

  it('anula la comisión de entrega errónea sin duplicar el ajuste de $5', async () => {
    const { db, executed } = createDb({
      order: baseOrder(),
      commissions: [
        commission(),
        commission({ id: 502, type: 'delivered_closed', status: 'earned' }),
      ],
    });
    await applyOrderCancellation(db, { orderId: 77 });

    const deliveryVoid = executed.find((call) => call.sql.includes('employee_commissions') && call.params?.[0] === 502);
    expect(deliveryVoid?.sql).toContain("status IN ('pending_yard_check', 'earned')");
    expect(executed.some((call) => call.sql.includes('INSERT INTO payroll_adjustments'))).toBe(false);
  });

  it('no duplica ajustes ni anulaciones en cancelaciones repetidas', async () => {
    const repeated = createDb({
      order: baseOrder(),
      commissions: [commission({ status: 'voided_availability', notes: 'voided_cancellation' })],
    });
    await expect(applyOrderCancellation(repeated.db, { orderId: 77 }))
      .resolves.toMatchObject({ applies: false, reason: 'commission_already_voided' });
    expect(repeated.executed.some((call) => call.sql.includes('INSERT INTO payroll_adjustments'))).toBe(false);

    const duplicateInsert = createDb({
      order: baseOrder({ created_at: '2026-11-16T15:00:00.000Z' }),
      commissions: [commission({ status: 'earned', earned_at: '2026-11-20T15:00:00.000Z' })],
      insertAffected: 0,
    });
    const duplicate = await applyOrderCancellation(duplicateInsert.db, { orderId: 77 });
    expect(duplicate).toMatchObject({ applies: true, commissionAction: 'adjustment', adjustmentCreated: false });
    expect(duplicateInsert.executed.filter((call) => call.sql.includes('INSERT INTO payroll_adjustments'))).toHaveLength(1);
  });
});

describe('resumen de comisiones y sincronización', () => {
  it('incluye comisiones pagas en el detalle sin contarlas como ganadas del periodo', async () => {
    const now = new Date('2026-11-25T15:00:00.000Z');
    const db: any = {
      query: vi.fn(async () => [[
        {
          id: 1,
          user_id: 9,
          order_id: 10,
          type: 'downpayment_sale',
          amount: '5.00',
          status: 'paid',
          notes: null,
          available_at: now.toISOString(),
          earned_at: '2026-11-18T15:00:00.000Z',
          voided_at: null,
          created_at: now.toISOString(),
          order_code: 'ORD-10',
          first_name: 'Ana',
          last_name: 'Pérez',
        },
        {
          id: 2,
          user_id: 9,
          order_id: 11,
          type: 'delivered_closed',
          amount: '2.00',
          status: 'earned',
          notes: null,
          available_at: now.toISOString(),
          earned_at: '2026-11-24T15:00:00.000Z',
          voided_at: null,
          created_at: now.toISOString(),
          order_code: 'ORD-11',
          first_name: 'Luis',
          last_name: null,
        },
      ], []]),
      execute: vi.fn(async () => [{ affectedRows: 0 }, []]),
    };

    const summary = await getUserCommissionsSummary(db, 9, {
      start: '2026-11-22T00:00:00.000Z',
      end: '2026-11-29T00:00:00.000Z',
    }, now, { skipSync: true });

    const sql = String(db.query.mock.calls[0][0]);
    expect(sql).toContain("c.status = 'paid'");
    expect(summary.items.map((item) => item.status)).toEqual(['paid', 'earned']);
    expect(summary.earnedAmount).toBe(2);
    expect(summary.earnedCount).toBe(1);
  });

  it('la sincronización general no anula comisiones de órdenes canceladas', async () => {
    const executed: string[] = [];
    const db: any = {
      query: vi.fn(async () => [[], []]),
      execute: vi.fn(async (sql: string) => {
        executed.push(sql);
        return [{ affectedRows: 0 }, []];
      }),
    };
    await syncCommissionsSinceDate(db, '2026-11-23 00:00:00', NOW);
    const programVoid = executed.find((sql) => sql.includes('outside_program_period') && sql.includes('employee_commissions'));
    expect(programVoid).toBeTruthy();
    expect(programVoid).not.toContain('cancelado');
    expect(programVoid).not.toContain('voided_cancellation');
  });
});
