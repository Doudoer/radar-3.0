import type { Order } from '../types';
import type { FinanceMovement } from './finance';
import { isInFinancePeriod } from './finance';
import { parseOrderDate } from './orderAnalytics';
import {
  buildPayrollSettlement,
  type PayrollAdjustmentInput,
  type PayrollMode,
  type PayrollSettlementBreakdown,
} from './payroll';

export const DOWNPAYMENT_COMMISSION_AMOUNT = 5.0;
export const DELIVERY_CLOSED_COMMISSION_AMOUNT = 2.0;
export const YARD_VERIFICATION_HOURS = 12;

export const CANCELLATION_DISCOUNT_AMOUNT = 5.0;
export const CANCELLATION_WINDOW_DAYS = 10;
export const CANCELLATION_ANCHOR_DEFAULT: CancellationAnchor = 'sale';

export type CancellationAnchor = 'sale' | 'downpayment_verified' | 'scheduled_delivery';

export interface CancellationRuleConfig {
  enabled: boolean;
  windowDays: number;
  discountAmount: number;
  anchor: CancellationAnchor;
  effectiveFrom: string | null;
}

export const DEFAULT_CANCELLATION_RULE: CancellationRuleConfig = {
  enabled: true,
  windowDays: CANCELLATION_WINDOW_DAYS,
  discountAmount: CANCELLATION_DISCOUNT_AMOUNT,
  anchor: CANCELLATION_ANCHOR_DEFAULT,
  effectiveFrom: null,
};

const HONDURAS_OFFSET_MS = -6 * 60 * 60 * 1000;

const calendarDayNumber = (value: Date): number => {
  const shifted = new Date(value.getTime() + HONDURAS_OFFSET_MS);
  return Math.floor(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) / 86_400_000);
};

const parseDateOrNull = (value?: string | Date | null): Date | null => {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

export interface CancellationEvaluationInput {
  cancelledAt: Date | string;
  anchorAt?: Date | string | null;
  deliveredAt?: Date | string | null;
  isYardSale?: boolean;
  config?: Partial<CancellationRuleConfig>;
}

export interface CancellationEvaluation {
  applies: boolean;
  amount: number;
  daysSinceAnchor: number | null;
  reason: 'applies' | 'disabled' | 'yard_excluded' | 'already_delivered' | 'missing_anchor' | 'before_effective_from' | 'outside_window';
}

/**
 * Regla D1/D8: si una orden se cancela antes de la entrega dentro de los 10 días
 * calendario desde la venta (o verificación de abono, configurable), se descuenta $5.
 * Es prospectiva: solo aplica a cancelaciones desde `effectiveFrom` si está configurado.
 */
export function evaluateCancellationDiscount(input: CancellationEvaluationInput): CancellationEvaluation {
  const config: CancellationRuleConfig = { ...DEFAULT_CANCELLATION_RULE, ...(input.config || {}) };
  const cancelled = parseDateOrNull(input.cancelledAt);
  const base = {
    applies: false,
    amount: 0,
    daysSinceAnchor: null as number | null,
  };
  if (!config.enabled) return { ...base, reason: 'disabled' };
  if (input.isYardSale) return { ...base, reason: 'yard_excluded' };
  if (parseDateOrNull(input.deliveredAt)) return { ...base, reason: 'already_delivered' };
  if (!cancelled) return { ...base, reason: 'missing_anchor' };
  const effectiveFrom = parseDateOrNull(config.effectiveFrom);
  if (effectiveFrom && cancelled.getTime() < effectiveFrom.getTime()) {
    return { ...base, reason: 'before_effective_from' };
  }
  const anchor = parseDateOrNull(input.anchorAt);
  if (!anchor) return { ...base, reason: 'missing_anchor' };
  const daysSinceAnchor = calendarDayNumber(cancelled) - calendarDayNumber(anchor);
  if (daysSinceAnchor < 0 || daysSinceAnchor > Math.max(0, Math.floor(config.windowDays))) {
    return { ...base, daysSinceAnchor, reason: 'outside_window' };
  }
  const amount = Math.max(0, Math.round((Number(config.discountAmount) || 0) * 100) / 100);
  if (amount <= 0) return { ...base, daysSinceAnchor, reason: 'disabled' };
  return { applies: true, amount, daysSinceAnchor, reason: 'applies' };
}

/**
 * Fecha oficial de inicio del programa de comisiones (Semana del lunes 23 de noviembre de 2026).
 * Las órdenes y entregas anteriores a esta fecha jamás generan comisiones,
 * y en la nómina de esta semana no se pagan comisiones de semanas anteriores.
 */
export const COMMISSIONS_PROGRAM_START_DATE = '2026-11-23T00:00:00';
export const COMMISSIONS_PROGRAM_START_TIMESTAMP = new Date(COMMISSIONS_PROGRAM_START_DATE).getTime();

export interface WorkingWeekPeriod {
  start: Date;
  end: Date;
}

/**
 * Returns the exact Monday 00:00:00 to Saturday 23:59:59.999 work period for a given week range.
 */
export const getWorkingWeekRange = (weekRange: { start: Date; end: Date }): WorkingWeekPeriod => {
  const start = new Date(weekRange.start.getTime());
  // 6 full days: Monday 00:00:00 + 6 days - 1ms = Saturday 23:59:59.999
  const end = new Date(start.getTime() + 6 * 86_400_000 - 1);
  return { start, end };
};

/**
 * Returns the exact previous Monday 00:00:00 to Saturday 23:59:59.999 work period.
 */
export const getPreviousWorkingWeekRange = (weekRange: { start: Date; end: Date }): WorkingWeekPeriod => {
  const prevStart = new Date(weekRange.start.getTime() - 7 * 86_400_000);
  const prevEnd = new Date(prevStart.getTime() + 6 * 86_400_000 - 1);
  return { start: prevStart, end: prevEnd };
};

const roundMoney = (val: number): number =>
  Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;

export const isYardEmployee = (role?: string | null): boolean => {
  if (!role) return false;
  const normalized = role.toLowerCase().trim();
  return normalized === 'vendedor_yarda' || normalized === 'personal de yarda';
};

export const isAdvisorRole = (role?: string | null): boolean => {
  if (!role) return false;
  if (isYardEmployee(role)) return false;
  const lower = role.toLowerCase().trim();
  return lower.includes('asesor') || lower.includes('ventas');
};

export const orderMatchesAdvisor = (order: Order, employeeId: string, employeeName: string): boolean => {
  if (order.isYardSale || order.advisorRole === 'vendedor_yarda') return false;
  if (order.status === 'cancelado') return false;

  const rawId = employeeId.replace(/^user-/, '').trim();
  if (order.userId && String(order.userId) === rawId) return true;

  const orderAdvisor = (order.advisor || '').trim().toLowerCase();
  const empName = employeeName.trim().toLowerCase();
  if (orderAdvisor && orderAdvisor !== 'sin asignar') {
    if (orderAdvisor === empName) return true;
    const empParts = empName.split(/\s+/);
    if (empParts.length > 1 && orderAdvisor === empParts[0]) return true;
  }

  return false;
};

/**
 * Checks if an order was legitimately sold/created within the working period (Monday to Saturday).
 * Strict rule: Orders created in previous weeks NEVER generate sales commissions in current weeks.
 */
export const isOrderSoldInWorkingPeriod = (
  order: Order,
  movements: FinanceMovement[] = [],
  period: WorkingWeekPeriod,
): boolean => {
  if (order.isYardSale || order.advisorRole === 'vendedor_yarda') return false;
  const status = String(order.status || '').toLowerCase().trim();
  if (['cancelado', 'cancelada', 'cotización', 'cotizacion'].includes(status)) return false;

  // Las comisiones solo aplican para ventas a partir del inicio del programa:
  if (period.end.getTime() < COMMISSIONS_PROGRAM_START_TIMESTAMP) return false;

  const orderDate = parseOrderDate(order);
  if (orderDate && orderDate.getTime() < COMMISSIONS_PROGRAM_START_TIMESTAMP) {
    return false;
  }
  // If order creation date exists and is strictly before this working period, it is an old order from a prior week!
  if (orderDate && orderDate.getTime() < period.start.getTime()) {
    return false;
  }

  // If order was created within the working period:
  if (orderDate && orderDate.getTime() >= period.start.getTime() && orderDate.getTime() <= period.end.getTime()) {
    return true;
  }

  // Or if there was a payment movement in this period:
  if (movements.length > 0) {
    const hasPaymentInPeriod = movements.some(
      (m) =>
        (String(m.orderId) === String(order.id) || String(m.orderId) === order.code) &&
        m.kind === 'payment' &&
        isInFinancePeriod(m.effectiveAt, period),
    );
    if (hasPaymentInPeriod) {
      return true;
    }
  }

  return false;
};

/**
 * Checks if an order was sold and delivered within the same working period.
 * Closed orders pay delivery commission ($2) strictly once, ONLY for orders sold and delivered in the same week.
 */
export const isOrderDeliveredInWorkingPeriod = (
  order: Order,
  period: WorkingWeekPeriod,
): boolean => {
  if (order.isYardSale || order.advisorRole === 'vendedor_yarda') return false;
  if (order.status === 'cancelado') return false;
  if (!order.deliveredAt) return false;

  if (period.end.getTime() < COMMISSIONS_PROGRAM_START_TIMESTAMP) return false;

  // The order MUST have been sold (created) in the same period to be eligible for closed delivery commission:
  // "$2 USD por orden cerrada vendida y entregada esta misma semana"
  const orderDate = parseOrderDate(order);
  if (!orderDate) return false;
  if (orderDate.getTime() < period.start.getTime() || orderDate.getTime() > period.end.getTime()) {
    return false;
  }

  const deliveredDate = new Date(order.deliveredAt);
  if (Number.isNaN(deliveredDate.getTime())) return false;
  if (deliveredDate.getTime() < COMMISSIONS_PROGRAM_START_TIMESTAMP) return false;

  return deliveredDate.getTime() >= period.start.getTime() && deliveredDate.getTime() <= period.end.getTime();
};

export interface AdvisorWeeklyBreakdown {
  employeeId: string;
  isAdvisor: boolean;
  baseSalary: number;

  // Semana vencida (Semana W-1) -> Lo que se PAGA en la nómina de esta semana:
  payableSalesCount: number;
  payableSalesCommission: number;
  payableDeliveryCount: number;
  payableDeliveryCommission: number;
  payableCommissionsTotal: number;

  // Semana actual (Semana W) -> Lo que se GENERA esta semana (a pagar la próxima semana W+1):
  currentSalesCount: number;
  currentSalesCommission: number;
  currentDeliveryCount: number;
  currentDeliveryCommission: number;
  currentAccruedCommissionsTotal: number;

  // Total neto a pagar en esta nómina: Base + Comisiones semana previa
  totalPayout: number;
}

export const calculateAdvisorWeeklyBreakdown = (
  emp: { id: string; name: string; weeklySalary: number; role?: string },
  orders: Order[],
  movements: FinanceMovement[] = [],
  currentWeekRange: { start: Date; end: Date },
  options?: { advancePayrollMode?: boolean },
): AdvisorWeeklyBreakdown => {
  const isAdv = isAdvisorRole(emp.role);
  const baseSalary = Math.max(0, emp.weeklySalary || 0);

  if (!isAdv) {
    return {
      employeeId: emp.id,
      isAdvisor: false,
      baseSalary,
      payableSalesCount: 0,
      payableSalesCommission: 0,
      payableDeliveryCount: 0,
      payableDeliveryCommission: 0,
      payableCommissionsTotal: 0,
      currentSalesCount: 0,
      currentSalesCommission: 0,
      currentDeliveryCount: 0,
      currentDeliveryCommission: 0,
      currentAccruedCommissionsTotal: 0,
      totalPayout: baseSalary,
    };
  }

  // 1. Semana vencida (Semana W-1): Comisiones a pagar en la nómina de esta semana
  // Las comisiones solo aplican desde la semana del 23 de noviembre de 2026.
  // Si la semana previa es anterior a la fecha de inicio del programa, NO hay comisiones por pagar.
  const prevPeriod = getPreviousWorkingWeekRange(currentWeekRange);
  const isPrevPeriodEligible = prevPeriod.start.getTime() >= COMMISSIONS_PROGRAM_START_TIMESTAMP;

  const payableSales = isPrevPeriodEligible
    ? orders.filter(
        (o) => orderMatchesAdvisor(o, emp.id, emp.name) && isOrderSoldInWorkingPeriod(o, movements, prevPeriod),
      )
    : [];
  const payableDeliveries = isPrevPeriodEligible
    ? orders.filter(
        (o) => orderMatchesAdvisor(o, emp.id, emp.name) && isOrderDeliveredInWorkingPeriod(o, prevPeriod),
      )
    : [];

  const payableSalesCommission = payableSales.length * DOWNPAYMENT_COMMISSION_AMOUNT;
  const payableDeliveryCommission = payableDeliveries.length * DELIVERY_CLOSED_COMMISSION_AMOUNT;
  const payableCommissionsTotal = payableSalesCommission + payableDeliveryCommission;

  // 2. Semana en curso (Semana W): Comisiones acumuladas esta semana (a pagar la próxima semana W+1)
  const currPeriod = getWorkingWeekRange(currentWeekRange);
  const isCurrPeriodEligible = currPeriod.end.getTime() >= COMMISSIONS_PROGRAM_START_TIMESTAMP;

  const currentSales = isCurrPeriodEligible
    ? orders.filter(
        (o) => orderMatchesAdvisor(o, emp.id, emp.name) && isOrderSoldInWorkingPeriod(o, movements, currPeriod),
      )
    : [];
  const currentDeliveries = isCurrPeriodEligible
    ? orders.filter(
        (o) => orderMatchesAdvisor(o, emp.id, emp.name) && isOrderDeliveredInWorkingPeriod(o, currPeriod),
      )
    : [];

  const currentSalesCommission = currentSales.length * DOWNPAYMENT_COMMISSION_AMOUNT;
  const currentDeliveryCommission = currentDeliveries.length * DELIVERY_CLOSED_COMMISSION_AMOUNT;
  const currentAccruedCommissionsTotal = currentSalesCommission + currentDeliveryCommission;

  // En nómina adelantada (ej. emitida el domingo para la transferencia de administración del próximo sábado),
  // administración solo cubre las comisiones de ventas ($5 por downpayment).
  // Las comisiones de entregas ($2) son pagadas por el supervisor de su dinero y no se cobran a administración:
  const isAdvance = options?.advancePayrollMode ?? false;
  const effectivePayableSalesCount = isAdvance
    ? (currentSales.length > 0 ? currentSales.length : payableSales.length)
    : payableSales.length;
  const effectivePayableSalesCommission = isAdvance
    ? (currentSalesCommission > 0 ? currentSalesCommission : payableSalesCommission)
    : payableSalesCommission;
  const effectivePayableDeliveryCount = isAdvance ? 0 : payableDeliveries.length;
  const effectivePayableDeliveryCommission = isAdvance ? 0 : payableDeliveryCommission;
  const effectivePayableCommissionsTotal = isAdvance
    ? effectivePayableSalesCommission
    : payableCommissionsTotal;

  const totalPayout = roundMoney(baseSalary + effectivePayableCommissionsTotal);

  return {
    employeeId: emp.id,
    isAdvisor: true,
    baseSalary,
    payableSalesCount: effectivePayableSalesCount,
    payableSalesCommission: effectivePayableSalesCommission,
    payableDeliveryCount: effectivePayableDeliveryCount,
    payableDeliveryCommission: effectivePayableDeliveryCommission,
    payableCommissionsTotal: effectivePayableCommissionsTotal,
    currentSalesCount: currentSales.length,
    currentSalesCommission,
    currentDeliveryCount: currentDeliveries.length,
    currentDeliveryCommission,
    currentAccruedCommissionsTotal,
    totalPayout,
  };
};

export interface EmployeeCommissionItem {
  id: number;
  userId: number;
  orderId: number;
  orderCode: string;
  type: 'downpayment_sale' | 'delivered_closed';
  amount: number;
  status: 'pending_yard_check' | 'earned' | 'voided_availability' | 'voided_refund' | 'paid';
  availableAt: string;
  earnedAt?: string | null;
  voidedAt?: string | null;
  createdAt: string;
  customerName?: string;
  vehicle?: string;
  minutesRemaining?: number;
}

export interface EmployeeCommissionsSummary {
  userId: number;
  periodStart: string;
  periodEnd: string;
  earnedAmount: number;
  pendingYardAmount: number;
  voidedAmount: number;
  earnedCount: number;
  pendingYardCount: number;
  voidedCount: number;
  items: EmployeeCommissionItem[];
}

export type EmployeeSettlementSummary = PayrollSettlementBreakdown;

export interface SettleEmployeeOptions {
  mode?: PayrollMode;
  manualFaults?: number;
  adjustments?: PayrollAdjustmentInput[];
  pendingYardCommissions?: number;
  supervisorPaidDeliveryCommissions?: number;
  exchangeFeeRate?: number;
  advances?: number;
  pendingCredits?: number;
}

/**
 * Liquidación semanal con salario base 100% protegido.
 * Delega en buildPayrollSettlement para que nómina oficial, adelanto y perfil
 * compartan exactamente la misma fórmula de comisiones, amonestaciones y arrastre.
 */
export function settleEmployeeCompensation(
  weeklySalary: number | null | undefined,
  payableCommissions: number | null | undefined,
  penaltiesAmount: number | null | undefined,
  previousCarryover = 0,
  currentAccruedCommissions = 0,
  options: SettleEmployeeOptions = {},
): EmployeeSettlementSummary {
  return buildPayrollSettlement({
    mode: options.mode,
    weeklySalary,
    payableCommissions,
    currentAccruedCommissions,
    pendingYardCommissions: options.pendingYardCommissions,
    automaticPenalties: penaltiesAmount,
    manualFaults: options.manualFaults,
    priorCarryover: previousCarryover,
    adjustments: options.adjustments,
    supervisorPaidDeliveryCommissions: options.supervisorPaidDeliveryCommissions,
    exchangeFeeRate: options.exchangeFeeRate,
    advances: options.advances,
    pendingCredits: options.pendingCredits,
  });
}

export { buildPayrollSettlement };
export type { PayrollAdjustmentInput, PayrollMode, PayrollSettlementBreakdown };
