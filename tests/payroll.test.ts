import { describe, expect, it } from 'vitest';
import {
  addDaysIso,
  buildPayrollSettlement,
  formatLempiras,
  formatUsd,
  isoDateInTimeZone,
  recentWeeks,
  roundMoney,
  summarizeWeek,
  weekFor,
  weekStartForIso,
} from '../src/utils/payroll';

describe('payroll week windows', () => {
  it('resolves the Honduras calendar date across the UTC boundary', () => {
    expect(isoDateInTimeZone(new Date('2026-11-15T03:30:00Z'))).toBe('2026-11-14');
    expect(isoDateInTimeZone(new Date('2026-11-15T06:30:00Z'))).toBe('2026-11-15');
  });

  it('starts weeks on Monday and keeps Sunday in the same week', () => {
    expect(weekStartForIso('2026-11-14')).toBe('2026-11-09');
    expect(weekStartForIso('2026-11-15')).toBe('2026-11-09');
    expect(weekStartForIso('2026-11-16')).toBe('2026-11-16');
    expect(weekStartForIso('2026-11-09')).toBe('2026-11-09');
  });

  it('labels same-month and cross-month weeks in Spanish', () => {
    const sameMonth = weekFor(new Date('2026-11-14T18:00:00Z'));
    expect(sameMonth).toEqual({ start: '2026-11-09', end: '2026-11-15', label: '9 – 15 nov 2026' });
    const crossMonth = weekFor(new Date('2026-12-02T18:00:00Z'));
    expect(crossMonth.start).toBe('2026-11-30');
    expect(crossMonth.end).toBe('2026-12-06');
    expect(crossMonth.label).toBe('30 nov – 6 dic 2026');
  });

  it('lists recent weeks newest first without gaps', () => {
    const weeks = recentWeeks(3, new Date('2026-11-14T18:00:00Z'));
    expect(weeks.map((week) => week.start)).toEqual(['2026-11-09', '2026-11-02', '2026-10-26']);
    expect(weeks[0].end).toBe('2026-11-15');
    expect(addDaysIso('2026-11-15', 1)).toBe('2026-11-16');
  });
});

describe('weekly payroll summary', () => {
  const week = { start: '2026-11-09', end: '2026-11-15', label: '9 – 15 nov 2026' };

  it('deducts only faults inside the week and totals points', () => {
    const summary = summarizeWeek(3500, [
      { faultDate: '2026-11-10', amount: 150, points: 5 },
      { faultDate: '2026-11-15', amount: 300, points: 20 },
      { faultDate: '2026-11-16', amount: 999, points: 99 },
      { faultDate: '2026-11-08', amount: 999, points: 99 },
    ], week);
    expect(summary.gross).toBe(3500);
    expect(summary.deductions).toBe(450);
    expect(summary.points).toBe(25);
    expect(summary.faultCount).toBe(2);
    expect(summary.net).toBe(3050);
  });

  it('handles unset salary and money rounding', () => {
    const summary = summarizeWeek(null, [
      { faultDate: '2026-11-10', amount: 0.1, points: 1 },
      { faultDate: '2026-11-11', amount: 0.2, points: 1 },
    ], week);
    expect(summary.gross).toBe(0);
    expect(summary.deductions).toBe(0.3);
    expect(summary.net).toBe(-0.3);
    expect(roundMoney(1.005)).toBe(1.01);
  });

  it('formats lempiras with two decimals and a sign', () => {
    expect(formatLempiras(1500)).toBe('L 1,500.00');
    expect(formatLempiras(0)).toBe('L 0.00');
    expect(formatLempiras(-250.5)).toBe('-L 250.50');
    expect(formatLempiras(Number.NaN)).toBe('L 0.00');
  });

  it('formats USD salaries and deductions with two decimals and a sign', () => {
    expect(formatUsd(75)).toBe('$ 75.00');
    expect(formatUsd(0)).toBe('$ 0.00');
    expect(formatUsd(-1.5)).toBe('-$ 1.50');
    expect(formatUsd(Number.NaN)).toBe('$ 0.00');
  });
});


describe('liquidación única de nómina', () => {
  it('reproduce el ejemplo numérico del plan con ajuste de cancelación', () => {
    const settlement = buildPayrollSettlement({
      mode: 'official',
      weeklySalary: 120,
      payableCommissions: 22,
      currentAccruedCommissions: 15,
      automaticPenalties: 5,
      manualFaults: 3,
      priorCarryover: 2,
      adjustments: [
        { adjustmentType: 'cancellation_10d', direction: 'debit', amount: 5, status: 'pending' },
      ],
    });
    expect(settlement).toMatchObject({
      adjustmentsDebit: 5,
      adjustmentsNet: -5,
      netPayableCommissions: 17,
      totalPenalties: 8,
      grossDeduction: 10,
      appliedDeduction: 10,
      netCommissions: 7,
      nextCarryoverDebt: 0,
      netPayout: 127,
      baseSalaryProtected: true,
    });
  });

  it('protege el salario base y arrastra el excedente cuando no alcanzan las comisiones', () => {
    const settlement = buildPayrollSettlement({
      weeklySalary: 120,
      payableCommissions: 10,
      automaticPenalties: 5,
      manualFaults: 3,
      priorCarryover: 10,
    });
    expect(settlement.appliedDeduction).toBe(10);
    expect(settlement.netCommissions).toBe(0);
    expect(settlement.nextCarryoverDebt).toBe(8);
    expect(settlement.netPayout).toBe(120);

    const noCommissions = buildPayrollSettlement({
      weeklySalary: 75,
      payableCommissions: 0,
      automaticPenalties: 12,
      manualFaults: 3,
    });
    expect(noCommissions.appliedDeduction).toBe(0);
    expect(noCommissions.netCommissions).toBe(0);
    expect(noCommissions.nextCarryoverDebt).toBe(15);
    expect(noCommissions.netPayout).toBe(75);
  });

  it('suma créditos, débitos, ignora ajustes anulados y excluye débitos sin comisiones al arrastre', () => {
    const settlement = buildPayrollSettlement({
      weeklySalary: 100,
      payableCommissions: 5,
      adjustments: [
        { adjustmentType: 'fault_appeal_credit', direction: 'credit', amount: 4, status: 'pending' },
        { adjustmentType: 'cancellation_10d', direction: 'debit', amount: 5, status: 'pending' },
        { adjustmentType: 'old_debit', direction: 'debit', amount: 99, status: 'void' },
      ],
    });
    expect(settlement).toMatchObject({
      adjustmentsCredit: 4,
      adjustmentsDebit: 5,
      adjustmentsNet: -1,
      netPayableCommissions: 4,
      netCommissions: 4,
      netPayout: 104,
      nextCarryoverDebt: 0,
    });

    const debitOnly = buildPayrollSettlement({
      weeklySalary: 100,
      payableCommissions: 2,
      adjustments: [{ adjustmentType: 'cancellation_10d', direction: 'debit', amount: 7 }],
    });
    expect(debitOnly.netPayableCommissions).toBe(0);
    expect(debitOnly.nextCarryoverDebt).toBe(5);
    expect(debitOnly.netPayout).toBe(100);
  });

  it('mantiene separadas las comisiones de entrega pagadas por el supervisor en modo adelanto', () => {
    const settlement = buildPayrollSettlement({
      mode: 'advance',
      weeklySalary: 120,
      payableCommissions: 15,
      currentAccruedCommissions: 17,
      pendingYardCommissions: 5,
      automaticPenalties: 2,
      supervisorPaidDeliveryCommissions: 4,
    });
    expect(settlement).toMatchObject({
      mode: 'advance',
      payableCommissions: 15,
      netCommissions: 13,
      netPayout: 133,
      supervisorPaidDeliveryCommissions: 4,
      currentAccruedCommissions: 17,
      pendingYardCommissions: 5,
      exchangeFee: 6.65,
      netAfterExchange: 126.35,
      finalPayout: 126.35,
    });
  });

  it('aplica 5% al total y luego resta adelantos netos en USDT', () => {
    const settlement = buildPayrollSettlement({
      weeklySalary: 120,
      payableCommissions: 30,
      advances: 10,
    });
    expect(settlement).toMatchObject({
      netPayout: 150,
      exchangeFeeRate: 0.05,
      exchangeFee: 7.5,
      netAfterExchange: 142.5,
      advancesAvailable: 10,
      advancesApplied: 10,
      advancesRemaining: 0,
      finalPayout: 132.5,
    });
  });

  it('suma pendientes atrasados, limita adversos al disponible y arrastra el excedente', () => {
    const settlement = buildPayrollSettlement({
      weeklySalary: 100,
      payableCommissions: 0,
      pendingCredits: 20,
      advances: 130,
    });
    expect(settlement).toMatchObject({
      netPayout: 100,
      exchangeFee: 5,
      netAfterExchange: 95,
      pendingCreditsAvailable: 20,
      pendingCreditsApplied: 20,
      advancesAvailable: 130,
      advancesApplied: 115,
      advancesRemaining: 15,
      finalPayout: 0,
    });

    const round = buildPayrollSettlement({
      weeklySalary: 100,
      payableCommissions: 0,
      pendingCredits: 20,
      advances: 80,
    });
    expect(round.finalPayout).toBe(35);
    expect(round.advancesRemaining).toBe(0);
  });
});
