export const PAYROLL_TIME_ZONE = 'America/Tegucigalpa';

export interface WeekRange {
  start: string;
  end: string;
  label: string;
}

export interface PayrollFault {
  faultDate: string;
  amount: number;
  points: number;
}

export interface WeekPayroll extends WeekRange {
  gross: number;
  deductions: number;
  points: number;
  faultCount: number;
  net: number;
}

export const roundMoney = (value: number) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

export function isoDateInTimeZone(date: Date = new Date(), timeZone = PAYROLL_TIME_ZONE): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const read = (type: string) => parts.find((part) => part.type === type)?.value || '';
  return `${read('year')}-${read('month')}-${read('day')}`;
}

export function addDaysIso(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function weekStartForIso(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`);
  const offset = (date.getUTCDay() + 6) % 7;
  return addDaysIso(iso, -offset);
}

const monthShort = (iso: string) =>
  new Intl.DateTimeFormat('es-HN', { timeZone: 'UTC', month: 'short' })
    .format(new Date(`${iso}T00:00:00Z`))
    .replace('.', '');

const dayNumber = (iso: string) => Number(iso.slice(8, 10));

export function weekLabel(start: string, end: string): string {
  const year = end.slice(0, 4);
  const startMonth = monthShort(start);
  const endMonth = monthShort(end);
  if (start.slice(0, 7) === end.slice(0, 7)) {
    return `${dayNumber(start)} – ${dayNumber(end)} ${endMonth} ${year}`;
  }
  return `${dayNumber(start)} ${startMonth} – ${dayNumber(end)} ${endMonth} ${year}`;
}

export function weekFor(date: Date = new Date(), timeZone = PAYROLL_TIME_ZONE): WeekRange {
  const start = weekStartForIso(isoDateInTimeZone(date, timeZone));
  const end = addDaysIso(start, 6);
  return { start, end, label: weekLabel(start, end) };
}

export function recentWeeks(count: number, date: Date = new Date(), timeZone = PAYROLL_TIME_ZONE): WeekRange[] {
  const current = weekFor(date, timeZone);
  return Array.from({ length: count }, (_, index) => {
    const start = addDaysIso(current.start, -7 * index);
    const end = addDaysIso(start, 6);
    return { start, end, label: weekLabel(start, end) };
  });
}

export function summarizeWeek(
  salary: number | null | undefined,
  faults: PayrollFault[],
  week: WeekRange,
): WeekPayroll {
  const inWeek = faults.filter((fault) => fault.faultDate >= week.start && fault.faultDate <= week.end);
  const gross = roundMoney(Number(salary || 0));
  const deductions = roundMoney(inWeek.reduce((total, fault) => total + Number(fault.amount || 0), 0));
  const points = inWeek.reduce((total, fault) => total + Number(fault.points || 0), 0);
  return {
    ...week,
    gross,
    deductions,
    points,
    faultCount: inWeek.length,
    net: roundMoney(gross - deductions),
  };
}

export type PayrollMode = 'official' | 'advance';
export const DEFAULT_EXCHANGE_FEE_RATE = 0.05;

export interface PayrollAdjustmentInput {
  adjustmentType?: string;
  direction: 'debit' | 'credit';
  amount: number;
  status?: string;
}

export interface PayrollSettlementInput {
  mode?: PayrollMode;
  weeklySalary?: number | null;
  payableCommissions?: number | null;
  currentAccruedCommissions?: number | null;
  pendingYardCommissions?: number | null;
  automaticPenalties?: number | null;
  manualFaults?: number | null;
  priorCarryover?: number | null;
  adjustments?: PayrollAdjustmentInput[];
  supervisorPaidDeliveryCommissions?: number | null;
  exchangeFeeRate?: number | null;
  advances?: number | null;
  pendingCredits?: number | null;
}

export interface PayrollSettlementBreakdown {
  mode: PayrollMode;
  weeklySalary: number;
  earnedCommissions: number;
  grossPayableCommissions: number;
  payableCommissions: number;
  adjustmentsCredit: number;
  adjustmentsDebit: number;
  adjustmentsNet: number;
  netPayableCommissions: number;
  currentAccruedCommissions: number;
  pendingYardCommissions: number;
  automaticPenalties: number;
  manualFaults: number;
  totalPenalties: number;
  previousCarryoverDebt: number;
  grossDeduction: number;
  appliedDeduction: number;
  netCommissions: number;
  nextCarryoverDebt: number;
  netPayout: number;
  supervisorPaidDeliveryCommissions: number;
  baseSalaryProtected: boolean;
  exchangeFeeRate: number;
  exchangeFee: number;
  netAfterExchange: number;
  advancesAvailable: number;
  advancesApplied: number;
  advancesRemaining: number;
  pendingCreditsAvailable: number;
  pendingCreditsApplied: number;
  finalPayout: number;
}

const nonNegativeMoney = (value: number | null | undefined): number =>
  Math.max(0, roundMoney(Number(value || 0)));

/**
 * Fórmula única de nómina (oficial y adelanto):
 * 1. comisiones disponibles = max(0, comisiones pagables + créditos - débitos)
 * 2. deducciones totales = automáticas + faltas manuales + arrastre anterior (+ déficit de ajustes)
 * 3. aplicado = min(comisiones disponibles, deducciones totales)
 * 4. comisiones netas = comisiones disponibles - aplicado
 * 5. arrastre siguiente = deducciones totales - aplicado
 * 6. pago neto = salario base + comisiones netas (el salario base nunca se descuenta)
 * 7. comisión de cambio = % sobre el pago neto total; la asume el empleado
 * 8. adelantos/pagos (netos USDT) se restan después de la comisión; pendientes atrasados se suman netos
 */
export function buildPayrollSettlement(input: PayrollSettlementInput = {}): PayrollSettlementBreakdown {
  const mode: PayrollMode = input.mode === 'advance' ? 'advance' : 'official';
  const baseSalary = nonNegativeMoney(input.weeklySalary);
  const payableCommissions = nonNegativeMoney(input.payableCommissions);
  const currentAccrued = nonNegativeMoney(input.currentAccruedCommissions);
  const pendingYard = nonNegativeMoney(input.pendingYardCommissions);
  const automaticPenalties = nonNegativeMoney(input.automaticPenalties);
  const manualFaults = nonNegativeMoney(input.manualFaults);
  const previousCarryover = nonNegativeMoney(input.priorCarryover);
  const supervisorPaidDelivery = nonNegativeMoney(input.supervisorPaidDeliveryCommissions);

  const activeAdjustments = (input.adjustments || []).filter((adjustment) => adjustment.status !== 'void');
  const adjustmentsCredit = roundMoney(activeAdjustments
    .filter((adjustment) => adjustment.direction === 'credit')
    .reduce((total, adjustment) => total + nonNegativeMoney(adjustment.amount), 0));
  const adjustmentsDebit = roundMoney(activeAdjustments
    .filter((adjustment) => adjustment.direction === 'debit')
    .reduce((total, adjustment) => total + nonNegativeMoney(adjustment.amount), 0));
  const adjustmentsNet = roundMoney(adjustmentsCredit - adjustmentsDebit);

  const rawNetPayable = roundMoney(payableCommissions + adjustmentsNet);
  const netPayableCommissions = Math.max(0, rawNetPayable);
  const adjustmentDeficit = roundMoney(Math.max(0, -rawNetPayable));

  const totalDeductions = roundMoney(automaticPenalties + manualFaults + previousCarryover + adjustmentDeficit);
  const appliedDeduction = roundMoney(Math.min(netPayableCommissions, totalDeductions));
  const netCommissions = roundMoney(netPayableCommissions - appliedDeduction);
  const nextCarryoverDebt = roundMoney(totalDeductions - appliedDeduction);
  const netPayout = roundMoney(baseSalary + netCommissions);
  const rawFeeRate = input.exchangeFeeRate === undefined || input.exchangeFeeRate === null
    ? DEFAULT_EXCHANGE_FEE_RATE
    : Number(input.exchangeFeeRate);
  const exchangeFeeRate = Number.isFinite(rawFeeRate) ? Math.min(1, Math.max(0, rawFeeRate)) : DEFAULT_EXCHANGE_FEE_RATE;
  const exchangeFee = roundMoney(netPayout * exchangeFeeRate);
  const netAfterExchange = roundMoney(netPayout - exchangeFee);
  const pendingCreditsAvailable = nonNegativeMoney(input.pendingCredits);
  const advancesAvailable = nonNegativeMoney(input.advances);
  const availableForPrepayments = roundMoney(netAfterExchange + pendingCreditsAvailable);
  const advancesApplied = roundMoney(Math.min(availableForPrepayments, advancesAvailable));
  const advancesRemaining = roundMoney(advancesAvailable - advancesApplied);
  const pendingCreditsApplied = pendingCreditsAvailable;
  const finalPayout = roundMoney(availableForPrepayments - advancesApplied);

  return {
    mode,
    weeklySalary: baseSalary,
    earnedCommissions: payableCommissions,
    grossPayableCommissions: payableCommissions,
    payableCommissions,
    adjustmentsCredit,
    adjustmentsDebit,
    adjustmentsNet,
    netPayableCommissions,
    currentAccruedCommissions: currentAccrued,
    pendingYardCommissions: pendingYard,
    automaticPenalties,
    manualFaults,
    totalPenalties: roundMoney(automaticPenalties + manualFaults),
    previousCarryoverDebt: previousCarryover,
    grossDeduction: totalDeductions,
    appliedDeduction,
    netCommissions,
    nextCarryoverDebt,
    netPayout,
    supervisorPaidDeliveryCommissions: supervisorPaidDelivery,
    baseSalaryProtected: true,
    exchangeFeeRate,
    exchangeFee,
    netAfterExchange,
    advancesAvailable,
    advancesApplied,
    advancesRemaining,
    pendingCreditsAvailable,
    pendingCreditsApplied,
    finalPayout,
  };
}

export function formatLempiras(amount: number): string {
  const value = Number.isFinite(amount) ? roundMoney(amount) : 0;
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(value));
  return value < 0 ? `-L ${formatted}` : `L ${formatted}`;
}

export function formatUsd(amount: number): string {
  const value = Number.isFinite(amount) ? roundMoney(amount) : 0;
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(value));
  return value < 0 ? `-$ ${formatted}` : `$ ${formatted}`;
}
