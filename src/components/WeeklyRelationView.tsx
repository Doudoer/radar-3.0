import React, { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { apiFetch } from '../services/apiFetch';
import { Order } from '../types';
import { useFinanceState, useFinanceMovements } from '../hooks/useFinanceState';
import { FinanceVault } from './FinanceVault';
import { useFeedback } from './FeedbackProvider';
import { useDialogAccessibility } from '../hooks/useDialogAccessibility';
import {
  getFinanceWeekRange, parseFinanceDate, isInFinancePeriod, financeDateKey,
  FINANCE_TIME_ZONE, commissionBase, commissionAmount, isDeliveredSaleOrder, movementIncome, movementsInPeriod, sumMoney,
} from '../utils/finance';
import {
  generateOfficialDeliveriesPdf,
  generateWeeklySalesPdf,
  generateWeeklyPayrollPdf,
  generateGeneralRelationPdf,
  downloadPdfBytes,
} from '../utils/weeklyRelationPdf';
import { orderSaleTotal, ordersForMovements } from '../utils/orderAnalytics';
import { buildPayrollSettlement, type PayrollMode, type PayrollSettlementBreakdown } from '../utils/payroll';
import { PbxCallAnalyticsPanel } from './PbxCallAnalyticsPanel';
import {
  DOWNPAYMENT_COMMISSION_AMOUNT,
  DELIVERY_CLOSED_COMMISSION_AMOUNT,
  COMMISSIONS_PROGRAM_START_TIMESTAMP,
  isYardEmployee,
  isAdvisorRole,
  orderMatchesAdvisor,
  isOrderSoldInWorkingPeriod,
  isOrderDeliveredInWorkingPeriod,
  calculateAdvisorWeeklyBreakdown,
  AdvisorWeeklyBreakdown,
  getWorkingWeekRange,
  getPreviousWorkingWeekRange,
} from '../utils/commissions';

export { isAdvisorRole, orderMatchesAdvisor };

export interface OfficeEmployee {
  id: string;
  name: string;
  weeklySalary: number;
  role?: string;
}

export interface OfficeEmployeeWithCommissions extends OfficeEmployee {
  userId?: number;
  isAdvisor: boolean;
  // Semana vencida (W-1) -> Lo que se PAGA en la nómina de esta semana:
  payableSalesCount: number;
  payableDeliveryCount: number;
  payableCommissions: number;
  // Semana actual (W) -> Lo que se ACUMULA esta semana (para pagar en W+1):
  currentSalesCount: number;
  currentDeliveryCount: number;
  currentAccruedCommissions: number;
  finalized: boolean;
  supervisorPaidDeliveryCommissions: number;
  settlement: PayrollSettlementBreakdown;
  // Total a pagar en la nómina semanal: Base + Comisiones netas (fórmula única)
  totalPayout: number;
}

export interface PayrollPreviewRow {
  userId: number;
  name: string;
  role: string;
  periodStart: string;
  periodEnd: string;
  mode: PayrollMode;
  finalized: boolean;
  settlement: PayrollSettlementBreakdown;
  payableSalesCount: number;
  payableDeliveryCount: number;
  currentSalesCount: number;
  currentDeliveryCount: number;
  supervisorPaidDeliveryCommissions: number;
}

export interface RecurringExpense {
  id: string;
  name: string;
  category:
    | 'Nómina / Pago de Empleados'
    | 'Alquiler de Oficina / Patio'
    | 'Servicios (Luz / Agua / Internet)'
    | 'Suministros y Papelería'
    | 'Mantenimiento y Limpieza'
    | 'Gastos Administrativos'
    | 'Varios';
  amount: number;
  frequency: 'monthly' | 'weekly';
  monthlyDay?: number; // e.g. 30 (or last day of month if shorter)
  advanceIfWeekend?: boolean; // if due day is Fri, Sat, or Sun, advance to previous week
  active: boolean;
  notes?: string;
  paymentMethod: 'Transferencia' | 'Zelle' | 'Efectivo' | 'Tarjeta';
}

export interface ExpenseItem {
  id: string;
  description: string;
  category:
    | 'Nómina / Personal'
    | 'Comisiones y Bonificaciones'
    | 'Alquiler de Oficina / Patio'
    | 'Servicios (Luz / Agua / Internet)'
    | 'Suministros y Papelería'
    | 'Mantenimiento y Limpieza'
    | 'Gastos Administrativos'
    | 'Varios';
  amount: number;
  date: string;
  paymentMethod: 'Transferencia' | 'Zelle' | 'Efectivo' | 'Tarjeta';
  receiptNr?: string;
}

interface WeeklyRelationViewProps {
  orders?: Order[];
  onBackToDashboard?: () => void;
}

/**
 * Utility to calculate the Monday 00:00:00 and Sunday 23:59:59 of a given reference date
 */
export const getWeekRange = (refDate = new Date()) => {
  return getFinanceWeekRange(refDate);
};

/**
 * Robust date parser supporting ISO strings, YYYY-MM-DD, DD/MM/YYYY, timestamps, etc.
 */
export const parseDateSafe = (dateVal?: string | null): Date | null => {
  return parseFinanceDate(dateVal);
};

/**
 * Checks if a date falls strictly within the specified week range
 */
export const isDateInWeek = (dateVal?: string | null, weekRange = getWeekRange()): boolean => {
  return isInFinancePeriod(dateVal, weekRange);
};

/**
 * Calculates the exact week [start, end] when a monthly recurring expense is due for a given month/year.
 *
 * Rules:
 * 1. Base due day: targetDay (e.g. 30), or the last day of the month if shorter (e.g. Feb 28).
 * 2. If advanceIfWeekend is true AND that day falls on Friday (5), Saturday (6), or Sunday (0):
 *    The due week is shifted to the PREVIOUS week (7 days before the current week's Monday).
 * 3. Otherwise, the due week is the week containing that due day.
 */
export const getMonthlyRecurringDueWeek = (
  year: number,
  month: number, // 0-indexed: 0 = Jan, 1 = Feb, etc.
  targetDay = 30,
  advanceIfWeekend = true
): { start: Date; end: Date; rawDueDate: Date; wasAdvanced: boolean } => {
  const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const effectiveDay = Math.min(targetDay, lastDayOfMonth);

  const dueKey = `${year}-${String(month + 1).padStart(2, '0')}-${String(effectiveDay).padStart(2, '0')}`;
  const rawDueDate = parseFinanceDate(dueKey)!;
  const dayOfWeek = new Date(`${dueKey}T12:00:00Z`).getUTCDay();

  const isWeekendOrFriday = dayOfWeek === 5 || dayOfWeek === 6 || dayOfWeek === 0;

  if (advanceIfWeekend && isWeekendOrFriday) {
    const baseWeek = getWeekRange(rawDueDate);
    const prevWeek = getFinanceWeekRange(baseWeek.start, -1);
    return { ...prevWeek, rawDueDate, wasAdvanced: true };
  }

  const normalWeek = getWeekRange(rawDueDate);
  return { ...normalWeek, rawDueDate, wasAdvanced: false };
};

/**
 * Checks if a recurring expense should be charged in the given week range.
 */
export const isRecurringExpenseDueInWeek = (
  expense: RecurringExpense,
  weekRange = getWeekRange()
): boolean => {
  if (!expense.active) return false;

  if (expense.frequency === 'weekly') {
    return true;
  }

  if (expense.frequency === 'monthly') {
    const [yearStart, monthNumber] = financeDateKey(weekRange.start).split('-').map(Number);
    const monthStart = monthNumber - 1;

    const candidateMonths = [
      { year: yearStart, month: monthStart },
      { year: monthStart === 11 ? yearStart + 1 : yearStart, month: (monthStart + 1) % 12 },
      { year: monthStart === 0 ? yearStart - 1 : yearStart, month: (monthStart + 11) % 12 },
    ];

    for (const { year, month } of candidateMonths) {
      const dueInfo = getMonthlyRecurringDueWeek(
        year,
        month,
        expense.monthlyDay ?? 30,
        expense.advanceIfWeekend ?? true
      );

      if (
        financeDateKey(dueInfo.start) === financeDateKey(weekRange.start)
      ) {
        return true;
      }
    }
  }

  return false;
};

export const DEFAULT_EMPLOYEES: OfficeEmployee[] = [];
export const DEFAULT_RECURRING_EXPENSES: RecurringExpense[] = [];

export const WeeklyRelationView: React.FC<WeeklyRelationViewProps> = (props) => (
  <FinanceVault onBack={props.onBackToDashboard}><WeeklyRelationContent {...props} /></FinanceVault>
);

const WeeklyRelationContent: React.FC<WeeklyRelationViewProps> = ({
  orders = [],
  onBackToDashboard,
}) => {
  const { confirm, toast } = useFeedback();
  const showToast = (title: string) => toast({ title });

  // =========================================================================
  // 2. OFFICE EMPLOYEES & PAYROLL MANAGEMENT (AUTOMATED FROM USERS + PERSISTENT)
  // =========================================================================
  const finance = useFinanceState(true);
  const income = useFinanceMovements(true);
  const employees = finance.state?.employees ?? [];
  const recurringExpenses = finance.state?.recurringExpenses ?? [];
  const otherExpenses = finance.state?.otherExpenses ?? [];

  // Modal State for Employee Management
  const [isEmployeesModalOpen, setIsEmployeesModalOpen] = useState(false);
  const [editingEmployeeId, setEditingEmployeeId] = useState<string | null>(null);
  const [employeeForm, setEmployeeForm] = useState<{
    name: string;
    weeklySalary: string;
    role: string;
  }>({
    name: '',
    weeklySalary: '',
    role: '',
  });

  const handleSaveEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    const salary = parseFloat(employeeForm.weeklySalary);
    if (!employeeForm.name.trim() || isNaN(salary) || salary < 0) {
      toast({ title: 'Datos incompletos', message: 'Ingresa el nombre del empleado y un salario semanal válido (0 o superior).', tone: 'error' });
      return;
    }

    if (editingEmployeeId) {
      const updatedEmployees = employees.map((emp) =>
        emp.id === editingEmployeeId
          ? {
              ...emp,
              name: employeeForm.name.trim(),
              weeklySalary: salary,
              role: employeeForm.role.trim() || emp.role || 'Oficina / Personal',
            }
          : emp
      );
      if (!await finance.save({ employees: updatedEmployees })) return;
      showToast(`Salario de "${employeeForm.name}" actualizado a $${salary.toFixed(2)} USD.`);
      setEditingEmployeeId(null);
    } else {
      const newEmp: OfficeEmployee = {
        id: `EMP-${crypto.randomUUID()}`,
        name: employeeForm.name.trim(),
        weeklySalary: salary,
        role: employeeForm.role.trim() || 'Oficina / Personal',
      };
      if (!await finance.save({ employees: [...employees, newEmp] })) return;
      showToast(`Empleado "${newEmp.name}" registrado en la nómina.`);
    }

    setEmployeeForm({ name: '', weeklySalary: '', role: '' });
  };

  const handleEditEmployee = (emp: OfficeEmployee) => {
    setEditingEmployeeId(emp.id);
    setEmployeeForm({
      name: emp.name,
      weeklySalary: String(emp.weeklySalary),
      role: emp.role || '',
    });
  };

  const handleDeleteEmployee = async (id: string, name: string) => {
    const confirmed = await confirm({
      title: `¿Remover al empleado "${name}" de la nómina?`,
      message: 'Si es un colaborador del sistema, su salario se ajustará a $0.00. Si es un registro manual, saldrá de la nómina.',
      confirmLabel: 'Remover',
      tone: 'danger',
    });
    if (!confirmed) return;

    const updated = employees
      .map((emp) => emp.id === id ? { ...emp, weeklySalary: 0 } : emp)
      .filter((emp) => emp.id.startsWith('user-') ? true : emp.id !== id);

    if (!await finance.save({ employees: updated })) return;
    if (editingEmployeeId === id) {
      setEditingEmployeeId(null);
      setEmployeeForm({ name: '', weeklySalary: '', role: '' });
    }
    showToast(`Empleado "${name}" actualizado en la nómina.`);
  };

  // Base fixed weekly payroll sum (without variable commissions)
  const totalBasePayroll = useMemo(() => {
    return sumMoney(employees.map((e) => e.weeklySalary));
  }, [employees]);

  // =========================================================================
  // 2.2 RECURRING EXPENSES MANAGEMENT (ALQUILER, SERVICIOS, ETC.)
  // =========================================================================
  const [isRecurringModalOpen, setIsRecurringModalOpen] = useState(false);
  const [editingRecurringId, setEditingRecurringId] = useState<string | null>(null);
  const [recurringForm, setRecurringForm] = useState<{
    name: string;
    category: RecurringExpense['category'];
    amount: string;
    frequency: RecurringExpense['frequency'];
    monthlyDay: string;
    advanceIfWeekend: boolean;
    active: boolean;
    notes: string;
    paymentMethod: RecurringExpense['paymentMethod'];
  }>({
    name: '',
    category: 'Alquiler de Oficina / Patio',
    amount: '',
    frequency: 'monthly',
    monthlyDay: '30',
    advanceIfWeekend: true,
    active: true,
    notes: '',
    paymentMethod: 'Transferencia',
  });

  const handleSaveRecurring = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount = parseFloat(recurringForm.amount);
    if (!recurringForm.name.trim() || isNaN(amount) || amount <= 0) {
      toast({ title: 'Datos incompletos', message: 'Ingresa el concepto y un monto válido en USD.', tone: 'error' });
      return;
    }

    const day = parseInt(recurringForm.monthlyDay, 10) || 30;

    if (editingRecurringId) {
      if (!await finance.save({ recurringExpenses: recurringExpenses.map((r) =>
          r.id === editingRecurringId
            ? {
                ...r,
                name: recurringForm.name.trim(),
                category: recurringForm.category,
                amount,
                frequency: recurringForm.frequency,
                monthlyDay: day,
                advanceIfWeekend: recurringForm.advanceIfWeekend,
                active: recurringForm.active,
                notes: recurringForm.notes.trim() || undefined,
                paymentMethod: recurringForm.paymentMethod,
              }
            : r
        ) })) return;
      showToast(`Gasto recurrente "${recurringForm.name}" actualizado.`);
      setEditingRecurringId(null);
    } else {
      const newRec: RecurringExpense = {
        id: `REC-${crypto.randomUUID()}`,
        name: recurringForm.name.trim(),
        category: recurringForm.category,
        amount,
        frequency: recurringForm.frequency,
        monthlyDay: day,
        advanceIfWeekend: recurringForm.advanceIfWeekend,
        active: recurringForm.active,
        notes: recurringForm.notes.trim() || undefined,
        paymentMethod: recurringForm.paymentMethod,
      };
      if (!await finance.save({ recurringExpenses: [...recurringExpenses, newRec] })) return;
      showToast(`Gasto recurrente "${newRec.name}" programado exitosamente.`);
    }

    setRecurringForm({
      name: '',
      category: 'Alquiler de Oficina / Patio',
      amount: '',
      frequency: 'monthly',
      monthlyDay: '30',
      advanceIfWeekend: true,
      active: true,
      notes: '',
      paymentMethod: 'Transferencia',
    });
  };

  const handleEditRecurring = (rec: RecurringExpense) => {
    setEditingRecurringId(rec.id);
    setRecurringForm({
      name: rec.name,
      category: rec.category,
      amount: String(rec.amount),
      frequency: rec.frequency,
      monthlyDay: String(rec.monthlyDay || 30),
      advanceIfWeekend: rec.advanceIfWeekend ?? true,
      active: rec.active,
      notes: rec.notes || '',
      paymentMethod: rec.paymentMethod,
    });
  };

  const handleDeleteRecurring = async (id: string, name: string) => {
    const confirmed = await confirm({
      title: `¿Eliminar la regla "${name}"?`,
      message: 'El gasto recurrente dejará de proyectarse en la relación semanal.',
      confirmLabel: 'Eliminar',
      tone: 'danger',
    });
    if (!confirmed) return;
    if (!await finance.save({ recurringExpenses: recurringExpenses.filter((r) => r.id !== id) })) return;
    if (editingRecurringId === id) {
      setEditingRecurringId(null);
    }
    showToast(`Gasto recurrente "${name}" eliminado.`);
  };

  const handleToggleRecurringActive = async (id: string) => {
    await finance.save({
      recurringExpenses: recurringExpenses.map((r) => (r.id === id ? { ...r, active: !r.active } : r)),
    });
  };

  // =========================================================================
  // 3. TABS & FINANCIAL ENGINE STATE (CURRENT RUNNING WEEK)
  // =========================================================================
  const [activeTab, setActiveTab] = useState<'official' | 'sales' | 'deliveries' | 'payroll' | 'general' | 'calls'>('official');

  // Compute Current Running Week Boundary (Monday to Sunday)
  const [weekOffset, setWeekOffset] = useState(0);
  const currentWeekRange = getFinanceWeekRange(new Date(), weekOffset);

  // Nómina oficial / adelanto desde el motor único del backend
  const [payrollMode, setPayrollMode] = useState<PayrollMode>('advance');
  const [payrollPreview, setPayrollPreview] = useState<{
    mode: PayrollMode;
    period: { start: string; end: string; label: string };
    rows: PayrollPreviewRow[];
  } | null>(null);
  const [payrollPreviewLoading, setPayrollPreviewLoading] = useState(true);
  const [payrollPreviewError, setPayrollPreviewError] = useState<string | null>(null);
  const [payrollReloadToken, setPayrollReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setPayrollPreviewLoading(true);
    setPayrollPreviewError(null);
    const anchor = getFinanceWeekRange(new Date(), weekOffset).start.toISOString();
    apiFetch(`/finance/payroll-preview?mode=${payrollMode}&at=${encodeURIComponent(anchor)}`)
      .then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.message || 'No se pudo cargar la liquidación de nómina.');
        if (!cancelled) setPayrollPreview(body);
      })
      .catch((err) => {
        if (!cancelled) setPayrollPreviewError(err instanceof Error ? err.message : 'No se pudo cargar la liquidación de nómina.');
      })
      .finally(() => {
        if (!cancelled) setPayrollPreviewLoading(false);
      });
    return () => { cancelled = true; };
  }, [weekOffset, payrollMode, payrollReloadToken]);

  const weekRangeLabel = useMemo(() => {
    const { start, end } = currentWeekRange;
    const startStr = start.toLocaleDateString('es-ES', { timeZone: FINANCE_TIME_ZONE, day: '2-digit', month: 'short' });
    const endStr = end.toLocaleDateString('es-ES', { timeZone: FINANCE_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric' });
    return `Semana ${weekOffset === 0 ? 'Actual' : 'Seleccionada'} (${startStr} - ${endStr})`;
  }, [currentWeekRange]);

  const weekRangeDates = useMemo(() => {
    const { start, end } = currentWeekRange;
    const startStr = start.toLocaleDateString('es-ES', { timeZone: FINANCE_TIME_ZONE, day: '2-digit', month: 'short' });
    const endStr = end.toLocaleDateString('es-ES', { timeZone: FINANCE_TIME_ZONE, day: '2-digit', month: 'short', year: 'numeric' });
    return `${startStr} – ${endStr}`;
  }, [currentWeekRange]);

  // Recurring expenses due in the current running week (e.g. Alquiler de Local)
  const dueRecurringExpensesThisWeek = useMemo(() => {
    return recurringExpenses.filter((exp) => isRecurringExpenseDueInWeek(exp, currentWeekRange));
  }, [recurringExpenses, currentWeekRange]);

  const totalDueRecurringExpenses = useMemo(() => {
    return sumMoney(dueRecurringExpensesThisWeek.map((exp) => exp.amount));
  }, [dueRecurringExpensesThisWeek]);

  // Operational expenses (excluding the base payroll employees which are dynamic)
  const weeklyOtherExpenses = otherExpenses.filter((expense) => isDateInWeek(expense.date, currentWeekRange));

  // Modal State for New Operational Expense
  const [isNewExpenseModalOpen, setIsNewExpenseModalOpen] = useState(false);
  const [newExpenseForm, setNewExpenseForm] = useState<{
    description: string;
    category: ExpenseItem['category'];
    amount: string;
    date: string;
    paymentMethod: ExpenseItem['paymentMethod'];
    receiptNr: string;
  }>({
    description: '',
    category: 'Gastos Administrativos',
    amount: '',
    date: financeDateKey(new Date()),
    paymentMethod: 'Transferencia',
    receiptNr: '',
  });

  const employeesModalRef = useRef<HTMLDivElement>(null);
  const recurringModalRef = useRef<HTMLDivElement>(null);
  const expenseModalRef = useRef<HTMLDivElement>(null);
  const advisorModalRef = useRef<HTMLDivElement>(null);

  const [selectedAdvisorDetails, setSelectedAdvisorDetails] = useState<OfficeEmployeeWithCommissions | null>(null);

  useDialogAccessibility({
    open: Boolean(selectedAdvisorDetails),
    dialogRef: advisorModalRef,
    onEscape: () => setSelectedAdvisorDetails(null),
  });

  useDialogAccessibility({
    open: isEmployeesModalOpen,
    dialogRef: employeesModalRef,
    onEscape: () => {
      setIsEmployeesModalOpen(false);
      setEditingEmployeeId(null);
      setEmployeeForm({ name: '', weeklySalary: '', role: '' });
    },
  });
  useDialogAccessibility({
    open: isRecurringModalOpen,
    dialogRef: recurringModalRef,
    onEscape: () => {
      setIsRecurringModalOpen(false);
      setEditingRecurringId(null);
    },
  });
  useDialogAccessibility({
    open: isNewExpenseModalOpen,
    dialogRef: expenseModalRef,
    onEscape: () => setIsNewExpenseModalOpen(false),
  });

  // =========================================================================
  // 4. WEEKLY ORDERS FILTERING (PAID SALES & DELIVERIES OF CURRENT WEEK)
  // =========================================================================

  // Paid Sales of the current running week:
  const weeklySalesOrders = useMemo(
    () => ordersForMovements(orders, income.movements, currentWeekRange),
    [orders, income.movements, currentWeekRange],
  );

  // =========================================================================
  // 4.1 ADVISOR COMMISSIONS (WEEK-LAGGED PAYROLL & MON-SAT WORKING WEEK)
  // =========================================================================

  // Employees enriched with the backend payroll engine (official/advance)
  const employeesWithCommissions: OfficeEmployeeWithCommissions[] = useMemo(() => {
    const rows = payrollPreview?.rows || [];
    const byId = new Map<number, PayrollPreviewRow>(rows.map((row) => [row.userId, row] as const));
    const byName = new Map<string, PayrollPreviewRow>(rows.map((row) => [row.name.trim().toLowerCase(), row] as const));
    const matchedUserIds = new Set<number>();
    const matchedNames = new Set<string>();

    const mapped = employees.map((emp) => {
      const numericId = emp.id.startsWith('user-') ? Number(emp.id.slice(5)) : NaN;
      const preview = (Number.isFinite(numericId) ? byId.get(numericId) : undefined)
        || byName.get(emp.name.trim().toLowerCase());
      if (preview) {
        matchedUserIds.add(preview.userId);
        matchedNames.add(preview.name.trim().toLowerCase());
      }
      const breakdown = calculateAdvisorWeeklyBreakdown(emp, orders, income.movements, currentWeekRange, {
        advancePayrollMode: payrollMode === 'advance',
      });
      const settlement = preview
        ? preview.settlement
        : buildPayrollSettlement({
            mode: payrollMode,
            weeklySalary: emp.weeklySalary,
            payableCommissions: breakdown.payableCommissionsTotal,
            currentAccruedCommissions: breakdown.currentAccruedCommissionsTotal,
            supervisorPaidDeliveryCommissions: payrollMode === 'advance' ? breakdown.currentDeliveryCommission : 0,
          });
      return {
        ...emp,
        userId: preview?.userId,
        isAdvisor: breakdown.isAdvisor,
        payableSalesCount: preview ? preview.payableSalesCount : breakdown.payableSalesCount,
        payableDeliveryCount: preview ? preview.payableDeliveryCount : breakdown.payableDeliveryCount,
        payableCommissions: settlement.payableCommissions,
        currentSalesCount: preview ? preview.currentSalesCount : breakdown.currentSalesCount,
        currentDeliveryCount: preview ? preview.currentDeliveryCount : breakdown.currentDeliveryCount,
        currentAccruedCommissions: settlement.currentAccruedCommissions,
        finalized: preview?.finalized ?? false,
        supervisorPaidDeliveryCommissions: preview
          ? preview.supervisorPaidDeliveryCommissions
          : settlement.supervisorPaidDeliveryCommissions,
        settlement,
        totalPayout: settlement.netPayout,
      };
    });

    const extras = rows
      .filter((row) => !matchedUserIds.has(row.userId) && !matchedNames.has(row.name.trim().toLowerCase()))
      .map((row) => ({
        id: `user-${row.userId}`,
        userId: row.userId,
        name: row.name,
        weeklySalary: row.settlement.weeklySalary,
        role: row.role,
        isAdvisor: isAdvisorRole(row.role),
        payableSalesCount: row.payableSalesCount,
        payableDeliveryCount: row.payableDeliveryCount,
        payableCommissions: row.settlement.payableCommissions,
        currentSalesCount: row.currentSalesCount,
        currentDeliveryCount: row.currentDeliveryCount,
        currentAccruedCommissions: row.settlement.currentAccruedCommissions,
        finalized: row.finalized,
        supervisorPaidDeliveryCommissions: row.supervisorPaidDeliveryCommissions,
        settlement: row.settlement,
        totalPayout: row.settlement.netPayout,
      }));

    return [...mapped, ...extras];
  }, [employees, orders, income.movements, currentWeekRange, payrollMode, payrollPreview]);

  // Sorted employees (highest total weekly payout to lowest)
  const sortedEmployees = useMemo(() => {
    return [...employeesWithCommissions].sort(
      (a, b) => b.totalPayout - a.totalPayout || b.weeklySalary - a.weeklySalary || a.name.localeCompare(b.name)
    );
  }, [employeesWithCommissions]);

  // Totales desde la fórmula única de nómina
  const totalPayrollFixed = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.totalPayout)), [employeesWithCommissions]);
  const totalBaseSalaries = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.settlement.weeklySalary)), [employeesWithCommissions]);
  const totalPayableCommissions = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.settlement.payableCommissions)), [employeesWithCommissions]);
  const totalCurrentAccruedCommissions = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.settlement.currentAccruedCommissions)), [employeesWithCommissions]);
  const totalAutomaticPenalties = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.settlement.automaticPenalties)), [employeesWithCommissions]);
  const totalManualFaults = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.settlement.manualFaults)), [employeesWithCommissions]);
  const totalAdjustmentsNet = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.settlement.adjustmentsNet)), [employeesWithCommissions]);
  const totalAppliedDeductions = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.settlement.appliedDeduction)), [employeesWithCommissions]);
  const totalNextCarryover = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.settlement.nextCarryoverDebt)), [employeesWithCommissions]);
  const totalSupervisorPaidDeliveries = useMemo(() => sumMoney(employeesWithCommissions.map((e) => e.supervisorPaidDeliveryCommissions)), [employeesWithCommissions]);
  const totalDeductionsPeriod = useMemo(() => sumMoney(employeesWithCommissions.map((e) => (
    e.settlement.automaticPenalties + e.settlement.manualFaults + e.settlement.previousCarryoverDebt + Math.max(0, -e.settlement.adjustmentsNet)
  ))), [employeesWithCommissions]);

  // Orders that generated commissions for the currently inspected advisor
  const advisorCommissionOrders = useMemo(() => {
    if (!selectedAdvisorDetails) return { sales: [] as Order[], deliveries: [] as Order[] };
    const currPeriod = getWorkingWeekRange(currentWeekRange);
    const isCurrPeriodEligible = currPeriod.end.getTime() >= COMMISSIONS_PROGRAM_START_TIMESTAMP;
    if (!isCurrPeriodEligible) return { sales: [] as Order[], deliveries: [] as Order[] };

    const sales = orders.filter(
      (o) =>
        orderMatchesAdvisor(o, selectedAdvisorDetails.id, selectedAdvisorDetails.name) &&
        isOrderSoldInWorkingPeriod(o, income.movements, currPeriod)
    );
    const deliveries = orders.filter(
      (o) =>
        orderMatchesAdvisor(o, selectedAdvisorDetails.id, selectedAdvisorDetails.name) &&
        isOrderDeliveredInWorkingPeriod(o, currPeriod)
    );
    return { sales, deliveries };
  }, [selectedAdvisorDetails, orders, income.movements, currentWeekRange]);

  // All sales orders that generated sales commissions for advisors during the working week
  const allAdvisorWeeklySales = useMemo(() => {
    const currPeriod = getWorkingWeekRange(currentWeekRange);
    if (currPeriod.end.getTime() < COMMISSIONS_PROGRAM_START_TIMESTAMP) return [];

    const advisorEmployees = employees.filter((e) => e.isAdvisor || e.role === 'Asesor de ventas');
    const result: Array<{
      orderId: string;
      code: string;
      customerName: string;
      vehicleSpecs: string;
      partName: string;
      advisorName: string;
      amount: number;
      commission: number;
    }> = [];

    orders.forEach((o) => {
      for (const adv of advisorEmployees) {
        if (orderMatchesAdvisor(o, adv.id, adv.name) && isOrderSoldInWorkingPeriod(o, income.movements, currPeriod)) {
          const matchingMovements = movementsInPeriod(income.movements, currentWeekRange).filter(
            (m) => String(m.orderId) === String(o.id) || String(m.orderId) === o.code
          );
          const paymentAmount = movementIncome(matchingMovements) || o.financials?.partPrice || o.financials?.total || 0;
          result.push({
            orderId: String(o.id),
            code: o.code || `#${o.id}`,
            customerName: o.customer?.name || 'Cliente',
            vehicleSpecs: `${o.vehicle?.year || ''} ${o.vehicle?.make || ''} ${o.vehicle?.model || ''}`.trim() || '—',
            partName: o.mainPart || 'Repuesto',
            advisorName: adv.name,
            amount: paymentAmount,
            commission: 5,
          });
          break;
        }
      }
    });

    return result;
  }, [employees, orders, income.movements, currentWeekRange]);

  // Delivered Parts of the current running week (claims on delivered orders keep counting):
  const weeklyDeliveriesOrders = useMemo(() => {
    return orders.filter((o) => {
      if (!isDeliveredSaleOrder(o)) return false;
      const dateToCheck = o.deliveredAt;
      return isDateInWeek(dateToCheck, currentWeekRange);
    });
  }, [orders, currentWeekRange]);

  // Mathematical aggregates for Paid Sales
  const totalSalesVolume = useMemo(() => {
    return movementIncome(movementsInPeriod(income.movements, currentWeekRange));
  }, [income.movements, currentWeekRange]);

  // Valor comercial total pactado de las ventas de la semana
  const weeklySalesCommercialTotal = useMemo(() => {
    return sumMoney(weeklySalesOrders.map(orderSaleTotal));
  }, [weeklySalesOrders]);

  const averageSalesTicket = useMemo(() => {
    if (weeklySalesOrders.length === 0) return 0;
    return totalSalesVolume / weeklySalesOrders.length;
  }, [totalSalesVolume, weeklySalesOrders.length]);

  // Mathematical aggregates for Delivered Parts
  const totalDeliveredCollected = useMemo(() => {
    return sumMoney(weeklyDeliveriesOrders.map((o) => o.financials?.partPrice ?? 0));
  }, [weeklyDeliveriesOrders]);

  // Office delivered volume eligible for office commission (strictly excludes yard sales)
  const totalOfficeDeliveredForCommission = useMemo(() => {
    return commissionBase(weeklyDeliveriesOrders);
  }, [weeklyDeliveriesOrders]);

  // Yard delivered volume (exempt from office commissions)
  const totalYardDeliveredVolume = useMemo(() => {
    return weeklyDeliveriesOrders
      .filter((o) => Boolean(o.isYardSale || o.advisorRole === 'vendedor_yarda'))
      .reduce((sum, o) => sum + (o.financials?.partPrice ?? 0), 0);
  }, [weeklyDeliveriesOrders]);

  const averageDeliveryValue = useMemo(() => {
    if (weeklyDeliveriesOrders.length === 0) return 0;
    return totalDeliveredCollected / weeklyDeliveriesOrders.length;
  }, [totalDeliveredCollected, weeklyDeliveriesOrders.length]);

  // Manager Commission = 2% of delivered parts generated by office staff (excludes yard sales)
  const managerCommission = useMemo(() => {
    return commissionAmount(weeklyDeliveriesOrders);
  }, [weeklyDeliveriesOrders]);

  // Total Other Operational Expenses
  const totalOtherExpenses = useMemo(() => {
    return sumMoney(weeklyOtherExpenses.map((exp) => exp.amount));
  }, [weeklyOtherExpenses]);

  // Total a pagar in Tab 1 (Official Format) = Total Employee Salaries + Due Recurring Expenses + Weekly Imprevistos/Ad-Hoc + 2% Manager Commission
  const totalOfficialPayout = useMemo(() => {
    return sumMoney([totalPayrollFixed, totalDueRecurringExpenses, totalOtherExpenses, managerCommission]);
  }, [totalPayrollFixed, totalDueRecurringExpenses, totalOtherExpenses, managerCommission]);

  // Total Office Outflows = Total Payroll + Due Recurring Expenses + Other Expenses + 2% Manager Commission
  const totalExpensesWithCommission = useMemo(() => {
    return sumMoney([totalPayrollFixed, totalDueRecurringExpenses, totalOtherExpenses, managerCommission]);
  }, [totalPayrollFixed, totalDueRecurringExpenses, totalOtherExpenses, managerCommission]);

  // Weekly Net Balance = Total Delivered Income - Total Outflows
  const netWeeklyBalance = useMemo(() => {
    return sumMoney([totalSalesVolume, -totalExpensesWithCommission]);
  }, [totalSalesVolume, totalExpensesWithCommission]);

  // Combined Expenses List for Tab 4 (Relación General)
  // Sorted from highest salary/expense to lowest (de mayor a menor)
  const allGeneralConcepts = useMemo(() => {
    const todayStr = financeDateKey(currentWeekRange.start);

    // 1. Employee salaries (Weekly recurring payroll + week-lagged advisor sales commissions, sorted highest to lowest - Only active payout > 0)
    const employeeRows = sortedEmployees.filter((emp) => emp.totalPayout > 0).map((emp) => {
      let desc = emp.role ? `${emp.name} (${emp.role})` : emp.name;
      if (emp.isAdvisor) {
        if (emp.payableCommissions > 0) {
          desc += ` · Base: $${emp.weeklySalary.toFixed(2)} + Comisiones acumuladas: $${emp.payableCommissions.toFixed(2)} (${emp.payableSalesCount} venta${emp.payableSalesCount > 1 ? 's' : ''} × $5${emp.payableDeliveryCount ? ` + ${emp.payableDeliveryCount} entrega${emp.payableDeliveryCount > 1 ? 's' : ''} × $2` : ''})`;
        } else {
          desc += ` · Base: $${emp.weeklySalary.toFixed(2)} (Sin comisiones acumuladas)`;
        }
      }

      return {
        id: `EMP-${emp.id}`,
        date: todayStr,
        category: 'Nómina / Personal' as const,
        description: desc,
        paymentMethod: 'Transferencia' as const,
        amount: emp.totalPayout,
        isEmployee: true,
        isAdvisor: emp.isAdvisor,
        payableSalesCount: emp.payableSalesCount,
        payableDeliveryCount: emp.payableDeliveryCount,
        payableCommissions: emp.payableCommissions,
        currentSalesCount: emp.currentSalesCount,
        currentDeliveryCount: emp.currentDeliveryCount,
        currentAccruedCommissions: emp.currentAccruedCommissions,
        isRecurring: false,
        rawEmployee: emp,
        rawRecurring: undefined,
        badge: emp.isAdvisor && emp.payableCommissions > 0
          ? `Nómina + $${emp.payableCommissions.toFixed(0)} Com.`
          : 'Pago Recurrente Semanal',
      };
    });

    // 2. Due Recurring Expenses for this week (e.g. Alquiler de Local)
    const recurringRows = dueRecurringExpensesThisWeek.map((rec) => ({
      id: `REC-${rec.id}`,
      date: todayStr,
      category: rec.category,
      description: `${rec.name} (Gasto Recurrente Automático)`,
      paymentMethod: rec.paymentMethod,
      amount: rec.amount,
      isEmployee: false,
      isRecurring: true,
      rawEmployee: undefined,
      rawRecurring: rec,
      badge: 'Recurrente Mes',
    }));

    // 3. Other ad-hoc operational expenses
    const otherRows = [...weeklyOtherExpenses]
      .sort((a, b) => b.amount - a.amount)
      .map((exp) => ({
        ...exp,
        isEmployee: false,
        isRecurring: false,
        rawEmployee: undefined,
        rawRecurring: undefined,
        badge: undefined,
      }));

    return [...employeeRows, ...recurringRows, ...otherRows];
  }, [sortedEmployees, dueRecurringExpensesThisWeek, weeklyOtherExpenses, currentWeekRange]);

  // Handle Add Operational Expense Submit
  const handleAddExpenseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedAmount = parseFloat(newExpenseForm.amount);
    if (!newExpenseForm.description.trim() || isNaN(parsedAmount) || parsedAmount <= 0) {
      toast({ title: 'Datos incompletos', message: 'Completa la descripción y un monto válido en USD.', tone: 'error' });
      return;
    }

    const newExpense: ExpenseItem = {
      id: `EXP-${crypto.randomUUID()}`,
      description: newExpenseForm.description.trim(),
      category: newExpenseForm.category,
      amount: parsedAmount,
      date: newExpenseForm.date,
      paymentMethod: newExpenseForm.paymentMethod,
      receiptNr: newExpenseForm.receiptNr.trim() || undefined,
    };

    if (!await finance.save({ otherExpenses: [newExpense, ...otherExpenses] })) return;
    setIsNewExpenseModalOpen(false);
    setNewExpenseForm({
      description: '',
      category: 'Gastos Administrativos',
      amount: '',
      date: financeDateKey(new Date()),
      paymentMethod: 'Transferencia',
      receiptNr: '',
    });
    showToast(`Gasto "${newExpense.description}" registrado exitosamente.`);
  };

  const handleDeleteOtherExpense = async (id: string) => {
    const confirmed = await confirm({
      title: '¿Eliminar este gasto operativo?',
      message: 'El registro se quitará de la relación de la semana en curso.',
      confirmLabel: 'Eliminar',
      tone: 'danger',
    });
    if (!confirmed) return;
    if (!await finance.save({ otherExpenses: otherExpenses.filter((e) => e.id !== id) })) return;
    showToast('Registro de gasto eliminado.');
  };

  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);

  const handleExportPdf = async () => {
    if (!finance.state || (['sales', 'general'].includes(activeTab) && !income.loaded)) {
      toast({ title: 'No se puede exportar', message: 'Faltan datos financieros del servidor. Recarga e intenta de nuevo.', tone: 'error' });
      return;
    }
    setIsGeneratingPdf(true);
    try {
      const dateStr = new Date().toISOString().slice(0, 10);
      if (activeTab === 'sales') {
        const bytes = await generateWeeklySalesPdf({
          orders: weeklySalesOrders.map((order) => ({
            ...order,
            financials: { ...order.financials, partPrice: 0, total: movementIncome(movementsInPeriod(income.movements, currentWeekRange).filter((movement) => movement.orderId === order.id)) },
          })),
          totalSales: totalSalesVolume,
          weekLabel: `${weekRangeLabel} · Movimientos netos, no valor de venta`,
        });
        downloadPdfBytes(bytes, `ventas_semana_${dateStr}.pdf`);
        showToast('PDF de ventas descargado.');
      } else if (activeTab === 'payroll') {
        const bytes = await generateWeeklyPayrollPdf({
          employees: sortedEmployees
            .filter((emp) => emp.totalPayout > 0 || emp.settlement.appliedDeduction > 0 || emp.settlement.nextCarryoverDebt > 0)
            .map((emp) => ({
              name: emp.name,
              role: emp.role,
              weeklySalary: emp.weeklySalary,
              payableSalesCount: emp.payableSalesCount,
              payableDeliveryCount: emp.payableDeliveryCount,
              payableCommissions: emp.settlement.payableCommissions,
              totalPayout: emp.totalPayout,
              isAdvisor: emp.isAdvisor,
              settlement: emp.settlement,
              supervisorPaidDeliveryCommissions: emp.supervisorPaidDeliveryCommissions,
            })),
          totalBaseSalaries,
          totalCommissions: totalPayableCommissions,
          totalPayroll: totalPayrollFixed,
          weekLabel: `${weekRangeLabel} · ${payrollMode === 'official' ? 'Nómina oficial del corte' : 'Adelanto de nómina'} y comisiones`,
          periodLabel: payrollPreview?.period?.label,
          payrollMode,
          recurringExpenses: dueRecurringExpensesThisWeek,
          managerCommission: managerCommission,
          totalGrandBill: totalOfficialPayout,
          totalSupervisorPaidDeliveries: totalSupervisorPaidDeliveries,
          totals: {
            automaticPenalties: totalAutomaticPenalties,
            manualFaults: totalManualFaults,
            adjustmentsNet: totalAdjustmentsNet,
            previousCarryover: sumMoney(employeesWithCommissions.map((e) => e.settlement.previousCarryoverDebt)),
            appliedDeductions: totalAppliedDeductions,
            netCommissions: sumMoney(employeesWithCommissions.map((e) => e.settlement.netCommissions)),
          },
          adHocExpenses: weeklyOtherExpenses.map((exp) => ({
            description: exp.description,
            amount: exp.amount,
          })),
          advisorSalesOrders: allAdvisorWeeklySales,
          deliveredOrders: weeklyDeliveriesOrders.map((o) => ({
            code: o.code,
            customerName: o.customer?.name || 'Cliente',
            vehicleYear: o.vehicle?.year,
            vehicleMake: o.vehicle?.make,
            vehicleModel: o.vehicle?.model,
            partName: o.mainPart || 'Repuesto',
            specs: o.productSpecs || `${o.vehicle?.trim || ''} ${o.vehicle?.transmission || ''}`.trim() || '—',
            price: o.financials?.partPrice ?? o.financials?.total ?? 0,
            isYard: Boolean(o.isYardSale || o.advisorRole === 'vendedor_yarda'),
          })),
        });
        downloadPdfBytes(bytes, `nomina_y_comisiones_${dateStr}.pdf`);
        showToast('PDF de nómina y comisiones descargado.');
      } else if (activeTab === 'general') {
        const bytes = await generateGeneralRelationPdf({
          income: totalSalesVolume,
          operationalCosts: totalExpensesWithCommission,
          netBalance: netWeeklyBalance,
          commission: managerCommission,
          expenses: allGeneralConcepts.map((e) => ({
            date: e.date,
            category: e.category,
            description: e.description,
            method: e.paymentMethod,
            amount: e.amount,
          })),
          weekLabel: `${weekRangeLabel} · Proyección con reglas vigentes, no cierre histórico`,
        });
        downloadPdfBytes(bytes, `relacion_general_semanal_${dateStr}.pdf`);
        showToast('PDF de relación general descargado.');
      } else {
        // 'official' or 'deliveries'
        const bytes = await generateOfficialDeliveriesPdf({
          orders: weeklyDeliveriesOrders.map((order) => ({
            ...order, financials: { ...order.financials, total: order.financials.partPrice ?? 0 },
          })),
          commissionPercentage: 2,
          commissionAmount: managerCommission,
          commissionNote: totalYardDeliveredVolume > 0 ? `Excluye ventas yarda ($${totalYardDeliveredVolume.toFixed(2)})` : undefined,
          employees: sortedEmployees.filter((emp) => emp.totalPayout > 0),
          recurringExpenses: dueRecurringExpensesThisWeek,
          adHocExpenses: weeklyOtherExpenses.map((e) => ({
            description: e.description,
            amount: e.amount,
          })),
          totalPayout: totalOfficialPayout,
          subtotalDeliveries: totalDeliveredCollected,
          weekLabel: `${weekRangeLabel} · Solo precio de pieza, no comprobante de cobro`,
        });
        downloadPdfBytes(bytes, `formato_oficial_entregas_${dateStr}.pdf`);
        showToast('Formato oficial descargado.');
      }
    } catch (err) {
      console.error('Error al generar PDF:', err);
      toast({ title: 'No se pudo generar el PDF', message: 'Revisa los datos financieros de la semana e intenta de nuevo.', tone: 'error' });
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  const handlePrint = handleExportPdf;

  const renderExpensesBreakdownTable = (
    title = 'Desglose General de Gastos Operativos y Comisiones',
    subtitle = 'Consolidado de comisión de gerencia (2%), nómina de empleados y egresos operativos.',
    extraHeaderAction?: React.ReactNode
  ) => (
    <div className="bg-[#0f172a] border border-[#1e293b] rounded-2xl overflow-hidden shadow-xl">
      <div className="p-4 sm:p-5 bg-[#111827] border-b border-[#1e293b] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="font-bold text-sm sm:text-base text-white flex items-center gap-2">
            <span aria-hidden="true" className="material-symbols-outlined text-amber-400 text-lg">receipt_long</span>
            <span>{title}</span>
          </h3>
          <p className="text-xs text-[#94a3b8] mt-0.5">{subtitle}</p>
        </div>
        {extraHeaderAction}
      </div>

      <div className="table-responsive-wrapper custom-scrollbar">
        <table className="w-full text-left text-xs min-w-[780px]">
          <thead className="bg-[#0b1329] text-[#94a3b8] uppercase text-[10px] tracking-wider border-b border-[#1e293b]">
            <tr>
              <th className="py-3.5 px-4">FECHA</th>
              <th className="py-3.5 px-4">CATEGORÍA</th>
              <th className="py-3.5 px-4">DESCRIPCIÓN / CONCEPTO</th>
              <th className="py-3.5 px-4">MÉTODO</th>
              <th className="py-3.5 px-4 text-right">MONTO</th>
              <th className="py-3.5 px-4 text-center">ACCIONES</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1e293b] text-[#cbd5e1]">
            {/* Row 1: Fixed Manager 2% Commission Calculation */}
            <tr className="bg-[#f59e0b]/5 hover:bg-[#f59e0b]/10 transition-colors">
              <td className="py-3.5 px-4 font-mono text-[#cbd5e1]">
                {financeDateKey(currentWeekRange.start)}
              </td>
              <td className="py-3.5 px-4 font-semibold text-[#f59e0b] flex items-center gap-1.5">
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">percent</span>
                <span>Comisiones y Bonificaciones</span>
              </td>
              <td className="py-3.5 px-4 font-bold text-white">
                Comisión Fija del Gerente (2% de piezas de oficina: ${totalOfficeDeliveredForCommission.toFixed(2)})
              </td>
              <td className="py-3.5 px-4">
                <span className="px-2.5 py-1 rounded-full bg-[#f59e0b]/15 border border-[#f59e0b]/30 text-[#fbbf24] text-[10.5px] font-mono font-medium">
                  Cálculo Automático (2%)
                </span>
              </td>
              <td className="py-3.5 px-4 text-right font-mono font-bold text-[var(--text-heading)]">
                -${managerCommission.toFixed(2)}
              </td>
              <td className="py-3.5 px-4 text-center text-[#64748b] text-[11px] font-mono italic">
                Fijo (2%)
              </td>
            </tr>

            {/* Rows 2..N: Dynamic Employee Salaries & Additional Operational Expenses */}
            {allGeneralConcepts.map((item) => (
              <tr key={item.id} className="hover:bg-[#1e293b]/40 transition-colors">
                <td className="py-3.5 px-4 font-mono text-[#94a3b8]">{item.date}</td>
                <td className="py-3.5 px-4 font-semibold text-white">
                  {item.isEmployee ? (
                    <div className="flex items-center gap-1.5">
                      <span className="text-[#38bdf8] flex items-center gap-1">
                        <span aria-hidden="true" className="material-symbols-outlined text-[15px]">person</span>
                        <span>Nómina / Personal</span>
                      </span>
                      <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-[#388bfd]/15 text-[#38bdf8] border border-[#388bfd]/30 font-bold">
                        {item.isAdvisor && (item.payableCommissions ?? 0) > 0 ? `Semanal + $${item.payableCommissions?.toFixed(0)} Com.` : 'Semanal'}
                      </span>
                    </div>
                  ) : item.isRecurring ? (
                    <div className="flex items-center gap-1.5">
                      <span className="text-[#fbbf24] flex items-center gap-1">
                        <span aria-hidden="true" className="material-symbols-outlined text-[15px]">event_repeat</span>
                        <span>{item.category}</span>
                      </span>
                      <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-[#f59e0b]/15 text-[#fbbf24] border border-[#f59e0b]/30 font-bold">
                        Auto Mes
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <span className="text-amber-300 flex items-center gap-1">
                        <span aria-hidden="true" className="material-symbols-outlined text-[15px]">bolt</span>
                        <span>{item.category}</span>
                      </span>
                      <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30 font-bold">
                        Imprevisto
                      </span>
                    </div>
                  )}
                </td>
                <td className="py-3.5 px-4 text-[#cbd5e1]">
                  {item.isEmployee && item.isAdvisor ? (
                    <div>
                      <div className="font-semibold text-white">
                        {item.rawEmployee?.name} {item.rawEmployee?.role ? `(${item.rawEmployee.role})` : ''}
                      </div>
                      {(item.payableCommissions ?? 0) > 0 ? (
                        <div className="text-[11px] font-mono text-emerald-400 mt-0.5 flex items-center gap-1">
                          <span aria-hidden="true" className="material-symbols-outlined text-[13px]">payments</span>
                          <span>Base: ${item.rawEmployee?.weeklySalary.toFixed(2)} + Comisiones acumuladas: ${item.payableCommissions?.toFixed(2)} ({item.payableSalesCount} venta{(item.payableSalesCount ?? 0) > 1 ? 's' : ''} × $5{item.payableDeliveryCount ? ` + ${item.payableDeliveryCount} entrega${item.payableDeliveryCount > 1 ? 's' : ''} × $2` : ''})</span>
                        </div>
                      ) : (
                        <div className="text-[10.5px] font-mono text-slate-400 mt-0.5">
                          Base: ${item.rawEmployee?.weeklySalary.toFixed(2)} (Sin comisiones acumuladas en la semana)
                        </div>
                      )}
                      {(item.currentAccruedCommissions ?? 0) > 0 && (
                        <div className="text-[10px] font-mono text-cyan-400 mt-0.5 flex items-center gap-1">
                          <span aria-hidden="true" className="material-symbols-outlined text-[12px]">schedule</span>
                          <span>Acumulado esta semana (se paga próxima semana): ${item.currentAccruedCommissions?.toFixed(2)} ({item.currentSalesCount} venta{(item.currentSalesCount ?? 0) > 1 ? 's' : ''}{item.currentDeliveryCount ? ` + ${item.currentDeliveryCount} entrega${item.currentDeliveryCount > 1 ? 's' : ''} cerrada${item.currentDeliveryCount > 1 ? 's' : ''}` : ''})</span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="font-medium max-w-xs truncate">{item.description}</div>
                  )}
                </td>
                <td className="py-3.5 px-4">
                  <span className="px-2.5 py-0.5 rounded-full border border-[#334155] bg-[#1e293b] text-[#cbd5e1] font-mono text-[11px]">
                    {item.paymentMethod}
                  </span>
                </td>
                <td className="py-3.5 px-4 text-right font-mono font-bold text-[var(--text-heading)]">
                  -${item.amount.toFixed(2)}
                </td>
                <td className="py-3.5 px-4 text-center print:hidden">
                  {item.isEmployee ? (
                    <button
                      onClick={() => {
                        setIsEmployeesModalOpen(true);
                        if (item.rawEmployee) {
                          handleEditEmployee(item.rawEmployee);
                        }
                      }}
                      className="p-1 text-[#38bdf8] hover:bg-[#38bdf8]/15 rounded transition-colors cursor-pointer"
                      title="Editar salario o cargo"
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[16px]">edit</span>
                    </button>
                  ) : item.isRecurring ? (
                    <button
                      onClick={() => {
                        setIsRecurringModalOpen(true);
                        if (item.rawRecurring) {
                          handleEditRecurring(item.rawRecurring);
                        }
                      }}
                      className="p-1 text-[#fbbf24] hover:bg-[#f59e0b]/15 rounded transition-colors cursor-pointer"
                      title="Editar regla de gasto recurrente"
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[16px]">edit</span>
                    </button>
                  ) : (
                    <button
                      onClick={() => handleDeleteOtherExpense(item.id)}
                      className="p-1 text-[var(--state-urgency-text)] hover:bg-[var(--state-urgency-tint)] rounded transition-colors cursor-pointer"
                      title="Eliminar gasto"
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[16px]">delete</span>
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Footer Total Row */}
      <div className="bg-[#0b1329] border-t-2 border-[#1e293b] py-4 px-6 flex items-center justify-end gap-3 text-xs sm:text-sm font-black">
        <span className="text-[#94a3b8] uppercase tracking-wider">
          TOTAL GASTOS Y DEDUCCIONES:
        </span>
        <span className="font-mono text-base sm:text-lg text-[var(--text-heading)]">
          -${totalExpensesWithCommission.toFixed(2)} USD
        </span>
      </div>
    </div>
  );

  if (!finance.state) {
    return (
      <div className="radar-view horizon-view space-y-4 pb-16">
        <div className={`rounded-2xl border p-5 ${finance.error
          ? 'border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-card)]'}`}>
          <div className="flex items-start gap-3">
            <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border ${finance.error
              ? 'border-[var(--state-urgency-border)] text-[var(--state-urgency-text)]'
              : 'border-[var(--border-subtle)] text-[var(--brand)]'}`}>
              <span aria-hidden="true" className="material-symbols-outlined text-[22px]">{finance.error ? 'error' : 'progress_activity'}</span>
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-bold text-[var(--text-heading)]">{finance.error ? 'No se pudo abrir la relación semanal' : 'Cargando estado financiero'}</h2>
              <p role={finance.error ? 'alert' : 'status'} className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                {finance.error || 'Validando acceso administrativo y datos del servidor…'}
              </p>
              {finance.error && (
                <button
                  type="button"
                  onClick={() => void finance.reload()}
                  className="mt-3 inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--brand-solid)] px-3.5 text-xs font-bold text-white transition hover:bg-[var(--brand-hover)] cursor-pointer"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[16px]">refresh</span>
                  Reintentar
                </button>
              )}
            </div>
          </div>
        </div>
        {!finance.error && (
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4" aria-hidden="true">
            {[0, 1, 2, 3].map((slot) => (
              <div key={slot} className="h-[74px] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card-subtle)]" />
            ))}
          </div>
        )}
      </div>
    );
  }
  const weekTabs: Array<{ id: typeof activeTab; label: string; icon: string; count?: number }> = [
    { id: 'official', label: 'Formato oficial', icon: 'print', count: weeklyDeliveriesOrders.length },
    { id: 'sales', label: 'Ventas', icon: 'inbox', count: weeklySalesOrders.length },
    { id: 'deliveries', label: 'Entregas', icon: 'inventory_2', count: weeklyDeliveriesOrders.length },
    { id: 'payroll', label: 'Nómina y Comisiones', icon: 'payments', count: employeesWithCommissions.filter((e) => e.totalPayout > 0).length },
    { id: 'general', label: 'Relación general', icon: 'description' },
    { id: 'calls', label: 'Analíticas de Llamadas', icon: 'call' },
  ];

  return (
    <div className="radar-view horizon-view space-y-4 pb-16">
      {(finance.error || income.error || finance.saving) && (
        <div className="space-y-2 print:hidden">
          {finance.error && (
            <div role="alert" className="flex flex-col gap-2 rounded-2xl border border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs font-semibold text-[var(--state-urgency-text)]">Estado financiero: {finance.error}</p>
              <button
                type="button"
                onClick={() => void finance.reload()}
                className="inline-flex h-8 items-center gap-1.5 self-start rounded-lg border border-[var(--state-urgency-border)] px-2.5 text-[11px] font-bold text-[var(--state-urgency-text)] transition hover:brightness-110 sm:self-auto cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[14px]">refresh</span>
                Reintentar
              </button>
            </div>
          )}
          {income.error && (
            <div role="alert" className="flex flex-col gap-2 rounded-2xl border border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs font-semibold text-[var(--state-urgency-text)]">Ingresos no disponibles: {income.error}</p>
              <button
                type="button"
                onClick={() => void income.refresh()}
                className="inline-flex h-8 items-center gap-1.5 self-start rounded-lg border border-[var(--state-urgency-border)] px-2.5 text-[11px] font-bold text-[var(--state-urgency-text)] transition hover:brightness-110 sm:self-auto cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[14px]">refresh</span>
                Reintentar
              </button>
            </div>
          )}
          {finance.saving && <p role="status" className="text-[11px] font-semibold text-[var(--text-secondary)]">Guardando en servidor…</p>}
        </div>
      )}

      {/* Header Container */}
      <div className="horizon-view-header print:hidden">
        <div className="min-w-0">
          <div className="flex items-center gap-3.5">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-[var(--brand)]/30 bg-[var(--brand-soft)] text-[var(--brand)]">
              <span aria-hidden="true" className="material-symbols-outlined text-[26px]">domain</span>
            </div>
            <div className="min-w-0">
              <h1 className="text-xl font-black tracking-tight text-[var(--text-heading)] md:text-2xl">Relación Semanal</h1>
              <p className="mt-0.5 max-w-2xl text-xs text-[var(--text-secondary)]">
                Costos operativos de oficina: ventas, entregas, comisiones del 2% y nómina.
              </p>
            </div>
          </div>
        </div>

        {/* Acciones de la semana */}
        <div className="flex flex-wrap items-center gap-2 self-start md:self-auto">
          <button
            onClick={() => setIsEmployeesModalOpen(true)}
            disabled={!finance.state || finance.saving}
            title="Gestionar nómina y empleados"
            className="flex h-10 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 text-xs font-bold text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">group</span>
            <span>Nómina</span>
            <span className="rounded-full bg-[var(--bg-card-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">{employees.length}</span>
          </button>

          <button
            onClick={() => setIsRecurringModalOpen(true)}
            disabled={!finance.state || finance.saving}
            title="Gastos recurrentes de la semana"
            className="flex h-10 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 text-xs font-bold text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">event_repeat</span>
            <span>Recurrentes</span>
            <span className="rounded-full bg-[var(--bg-card-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">{recurringExpenses.filter((r) => r.active).length}</span>
          </button>

          <button
            onClick={() => { void finance.reload(); void income.refresh(); }}
            disabled={finance.saving}
            aria-label="Recargar datos de la semana"
            title="Recargar estado e ingresos"
            className="flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">refresh</span>
          </button>

          <button
            onClick={handleExportPdf}
            disabled={isGeneratingPdf || !finance.state || finance.saving}
            title="Descargar PDF de la pestaña activa"
            className="flex h-10 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 text-xs font-bold text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">
              {isGeneratingPdf ? 'hourglass_top' : 'picture_as_pdf'}
            </span>
            <span>{isGeneratingPdf ? 'Generando…' : 'PDF'}</span>
          </button>

          <button
            onClick={() => {
              setNewExpenseForm({
                description: '',
                category: 'Mantenimiento y Limpieza',
                amount: '',
                date: financeDateKey(currentWeekRange.start),
                paymentMethod: 'Transferencia',
                receiptNr: '',
              });
              setIsNewExpenseModalOpen(true);
            }}
            disabled={!finance.state || finance.saving}
            className="flex h-10 items-center gap-1.5 rounded-xl bg-[var(--state-urgency)] px-3.5 text-xs font-black text-[var(--state-urgency-ink)] transition hover:brightness-105 disabled:opacity-50 cursor-pointer"
            title="Registrar gasto imprevisto de la semana para sumar a la nómina"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">bolt</span>
            <span>Imprevisto</span>
          </button>

          {activeTab === 'general' && (
            <button
              onClick={() => {
                const today = new Date();
                const defaultDate = isDateInWeek(financeDateKey(today), currentWeekRange)
                  ? financeDateKey(today)
                  : financeDateKey(currentWeekRange.start);
                setNewExpenseForm({
                  description: '',
                  category: 'Gastos Administrativos',
                  amount: '',
                  date: defaultDate,
                  paymentMethod: 'Transferencia',
                  receiptNr: '',
                });
                setIsNewExpenseModalOpen(true);
              }}
              className="flex h-10 items-center gap-1.5 rounded-xl bg-[var(--brand-solid)] px-3.5 text-xs font-bold text-white transition hover:bg-[var(--brand-hover)] cursor-pointer"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">add</span>
              <span>Nuevo gasto</span>
            </button>
          )}

          {finance.state && !employees.length && !recurringExpenses.length && !otherExpenses.length && (
            <button
              type="button"
              disabled={finance.saving}
              onClick={() => void finance.importLegacy()}
              className="text-[11px] font-bold text-[var(--text-secondary)] underline decoration-dotted transition-colors hover:text-[var(--text-primary)] disabled:opacity-50 cursor-pointer"
            >
              Importar datos locales anteriores
            </button>
          )}
        </div>
      </div>

      {/* Resumen fijo de la semana */}
      <div className="sticky top-0 z-20 -mx-1 px-1 py-1 print:hidden">
        <div className="grid grid-cols-2 gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-2 shadow-[var(--card-shadow)] md:grid-cols-[minmax(190px,auto)_repeat(4,minmax(0,1fr))]">
          <div className="col-span-2 flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card-subtle)] px-1 py-1 md:col-span-1">
            <button
              type="button"
              aria-label="Semana anterior"
              title="Semana anterior"
              onClick={() => setWeekOffset((offset) => offset - 1)}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">chevron_left</span>
            </button>
            <div className="min-w-0 flex-1 text-center">
              <p className="text-[9px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">{weekOffset === 0 ? 'Semana actual' : 'Semana seleccionada'}</p>
              <p className="truncate font-mono text-[11px] font-bold text-[var(--text-heading)]" title={weekRangeLabel}>{weekRangeDates}</p>
              {weekOffset !== 0 && (
                <button
                  type="button"
                  onClick={() => setWeekOffset(0)}
                  className="mt-0.5 text-[9px] font-bold uppercase tracking-wider text-[var(--brand)] hover:underline cursor-pointer"
                >
                  Volver a la actual
                </button>
              )}
            </div>
            <button
              type="button"
              aria-label="Semana siguiente"
              title="Semana siguiente"
              disabled={weekOffset === 0}
              onClick={() => setWeekOffset((offset) => Math.min(0, offset + 1))}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-card)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-35 cursor-pointer"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">chevron_right</span>
            </button>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card-subtle)] px-3 py-2">
            <p className="truncate text-[9px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">Ventas cobradas</p>
            <p className="mt-0.5 truncate font-mono text-base font-black text-[var(--text-heading)]">${totalSalesVolume.toFixed(2)}</p>
            <p className="truncate text-[10px] text-[var(--text-secondary)]">{weeklySalesOrders.length} pagos</p>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card-subtle)] px-3 py-2">
            <p className="truncate text-[9px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">Entregas</p>
            <p className="mt-0.5 truncate font-mono text-base font-black text-[var(--text-heading)]">${totalDeliveredCollected.toFixed(2)}</p>
            <p className="truncate text-[10px] text-[var(--text-secondary)]">{weeklyDeliveriesOrders.length} órdenes</p>
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card-subtle)] px-3 py-2">
            <p className="truncate text-[9px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">Egresos semana</p>
            <p className="mt-0.5 truncate font-mono text-base font-black text-[var(--text-heading)]">-${totalExpensesWithCommission.toFixed(2)}</p>
            <p className="truncate text-[10px] text-[var(--text-secondary)]">Nómina + comisión + gastos</p>
          </div>

          <div className={`rounded-xl border px-3 py-2 ${netWeeklyBalance >= 0 ? 'border-[var(--border-subtle)] bg-[var(--bg-card-subtle)]' : 'border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)]'}`}>
            <p className="truncate text-[9px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">Balance neto</p>
            <p className={`mt-0.5 truncate font-mono text-base font-black ${netWeeklyBalance >= 0 ? 'text-[var(--state-success)]' : 'text-[var(--state-urgency-text)]'}`}>${netWeeklyBalance.toFixed(2)}</p>
            <p className="truncate text-[10px] text-[var(--text-secondary)]">{netWeeklyBalance >= 0 ? 'A favor de la oficina' : 'Por cubrir con entregas'}</p>
          </div>
        </div>
      </div>

      {/* Navegación por pestañas */}
      <div className="horizon-view-tabs flex items-center gap-1.5 overflow-x-auto pb-1 custom-scrollbar print:hidden">
        {weekTabs.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              aria-pressed={isActive}
              className={`flex shrink-0 cursor-pointer items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs font-bold transition-colors ${
                isActive
                  ? 'border-[var(--border-color)] bg-[var(--brand-soft)] text-[var(--brand)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">{tab.icon}</span>
              <span>{tab.label}</span>
              {tab.count !== undefined && (
                <span className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] ${
                  isActive ? 'bg-[var(--brand-solid)] text-white' : 'bg-[var(--bg-card-subtle)] text-[var(--text-secondary)]'
                }`}>
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* ===================================================================== */}
      {/* SUB-TAB 1: FORMATO OFICIAL ENTREGAS (IMAGE 1)                         */}
      {/* ===================================================================== */}
      {activeTab === 'official' && (
        <div className="space-y-4">
          {/* Recurring Expense Notice Alert (if active this week) */}
          {dueRecurringExpensesThisWeek.length > 0 && (
            <div className="flex flex-col justify-between gap-3 rounded-2xl border border-[color:var(--state-info)]/35 bg-[color:var(--state-info)]/10 p-4 text-xs shadow-sm sm:flex-row sm:items-center print:border-black print:text-black print:shadow-none">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[color:var(--state-info)]/35 text-[color:var(--state-info)]">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">event_repeat</span>
                </div>
                <div>
                  <span className="block font-mono text-[10px] font-bold uppercase tracking-wider text-[color:var(--state-info)]">
                    Gastos recurrentes imputados esta semana
                  </span>
                  <div className="mt-0.5 text-xs text-[var(--text-primary)]">
                    Esta semana incluye el cobro automático de:{' '}
                    <strong>{dueRecurringExpensesThisWeek.map((r) => `${r.name} ($${r.amount.toFixed(2)})`).join(', ')}</strong>.
                  </div>
                </div>
              </div>
              <span className="shrink-0 self-start rounded-xl border border-[color:var(--state-info)]/35 px-3 py-1 font-mono text-xs font-bold text-[var(--text-heading)] sm:self-auto">
                +${totalDueRecurringExpenses.toFixed(2)} USD
              </span>
            </div>
          )}

          {/* Ad-Hoc / Imprevistos Expenses Notice Alert (if active this week) */}
          {weeklyOtherExpenses.length > 0 && (
            <div className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] p-4 text-xs shadow-sm sm:flex-row sm:items-center print:border-black print:text-black print:shadow-none">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--state-urgency-border)] text-[var(--state-urgency-text)]">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">bolt</span>
                </div>
                <div>
                  <span className="block font-mono text-[10px] font-bold uppercase tracking-wider text-[var(--state-urgency-text)]">
                    Gastos imprevistos sumados a la nómina de esta semana
                  </span>
                  <div className="mt-0.5 text-xs text-[var(--text-primary)]">
                    Incluye los gastos eventuales:{' '}
                    <strong>{weeklyOtherExpenses.map((r) => `${r.description} ($${r.amount.toFixed(2)})`).join(', ')}</strong>.
                  </div>
                </div>
              </div>
              <span className="shrink-0 self-start rounded-xl border border-[var(--state-urgency-border)] px-3 py-1 font-mono text-xs font-bold text-[var(--text-heading)] sm:self-auto">
                +${totalOtherExpenses.toFixed(2)} USD
              </span>
            </div>
          )}

          {/* Subheader */}
          <div className="text-xs text-[var(--text-secondary)] print:hidden">
            <p>Formato de hoja de liquidación semanal para nómina, gastos fijos y pagos administrativos.</p>
          </div>

          {/* Official Document Card (Pure Print & PDF Match) */}
          <div className="official-print-card bg-[#0f172a] border border-[#1e293b] rounded-2xl p-6 sm:p-8 shadow-xl print:bg-white print:border-none print:shadow-none print:p-0">
            {/* Centered Document Title */}
            <h2 className="official-print-title text-xl sm:text-2xl font-black text-white text-center mb-6 tracking-tight print:text-black">
              Entregas de esta semana
            </h2>

            {/* Table Box */}
            <div className="official-print-table-box table-responsive-wrapper rounded-2xl overflow-hidden border border-[#1e293b] print:border-[#cbd5e1] print:rounded-2xl">
              <table className="official-print-table w-full text-left text-xs min-w-[700px] print:min-w-full">
                <thead className="bg-[#0284c7] text-white font-bold uppercase text-[11px] tracking-wider print:bg-white print:text-[#0f172a] print:border-b-2 print:border-[#0f172a]">
                  <tr>
                    <th className="py-3 px-4 print:py-2.5 print:px-3">CLIENTE</th>
                    <th className="py-3 px-4 print:py-2.5 print:px-3">AÑO</th>
                    <th className="py-3 px-4 print:py-2.5 print:px-3">MARCA</th>
                    <th className="py-3 px-4 print:py-2.5 print:px-3">MODELO</th>
                    <th className="py-3 px-4 print:py-2.5 print:px-3">TIPO PIEZA</th>
                    <th className="py-3 px-4 print:py-2.5 print:px-3">SPECS</th>
                    <th className="py-3 px-4 text-right print:py-2.5 print:px-3">PRECIO</th>
                  </tr>
                </thead>
                <tbody className="bg-[#0b1329] divide-y divide-[#1e293b] text-[#cbd5e1] print:bg-white print:divide-[#e2e8f0] print:text-black">
                  {weeklyDeliveriesOrders.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-xs text-[#94a3b8] italic print:text-gray-500">
                        No se registran entregas en esta semana.
                      </td>
                    </tr>
                  ) : (
                    weeklyDeliveriesOrders.map((order) => {
                      const price = order.financials?.partPrice ?? 0;
                      const isYard = Boolean(order.isYardSale || order.advisorRole === 'vendedor_yarda');
                      return (
                        <tr key={order.id} className="hover:bg-[#1e293b]/50 transition-colors print:hover:bg-transparent">
                          <td className="py-3.5 px-4 font-bold text-white print:text-black print:py-2.5 print:px-3">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span>{order.customer.name}</span>
                              {isYard && (
                                <span className="inline-flex items-center gap-1 text-[9.5px] font-mono px-2 py-0.5 rounded-full bg-amber-950/70 border border-amber-500/40 text-amber-300 print:text-amber-800 print:border-amber-700" title="Venta de Yarda - Exenta de comisión de oficina">
                                  <span aria-hidden="true" className="material-symbols-outlined text-[12px]">agriculture</span>
                                  Yarda ({order.advisor})
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-3.5 px-4 font-mono print:text-black print:py-2.5 print:px-3">
                            {order.vehicle.year}
                          </td>
                          <td className="py-3.5 px-4 print:text-black print:py-2.5 print:px-3">
                            {order.vehicle.make}
                          </td>
                          <td className="py-3.5 px-4 print:text-black print:py-2.5 print:px-3">
                            {order.vehicle.model}
                          </td>
                          <td className="py-3.5 px-4 font-medium text-white print:text-black print:py-2.5 print:px-3">
                            {order.mainPart}
                          </td>
                          <td className="py-3.5 px-4 text-[#94a3b8] text-[11px] max-w-xs truncate print:text-black print:py-2.5 print:px-3">
                            {order.productSpecs || `${order.vehicle.trim || ''} ${order.vehicle.transmission || ''}`.trim() || '—'}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono font-bold text-white print:text-black print:py-2.5 print:px-3">
                            $ {price.toFixed(2)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>

              {/* Subtotal Row */}
              <div className="official-print-subtotal-row bg-[#0f172a] border-t-2 border-[#1e293b] py-3.5 px-6 flex items-center justify-end gap-3 text-sm print:bg-white print:border-t-2 print:border-[#0f172a] print:py-3 print:px-4">
                <span className="font-bold text-[#94a3b8] print:text-black">Subtotal:</span>
                <span className="font-mono font-black text-white text-base print:text-black print:text-base">
                  $ {totalDeliveredCollected.toFixed(2)}
                </span>
              </div>
            </div>

            {/* Bottom-Right Payroll, Commission, and Recurring Expenses Summary Box */}
            <div className="official-print-summary-box flex justify-end mt-8 print:mt-6">
              <div className="w-full max-w-xs space-y-1.5 text-xs text-[#cbd5e1] print:text-black print:max-w-[280px]">
                {/* 2% Manager Commission */}
                <div className="flex justify-between items-center py-0.5">
                  <div className="flex flex-col">
                    <span className="font-bold text-white print:text-black">Comision (2%)</span>
                    {totalYardDeliveredVolume > 0 && (
                      <span className="text-[9.5px] text-amber-300/80 font-mono print:text-gray-600">
                        Base: ${totalOfficeDeliveredForCommission.toFixed(2)} (Excluye Yarda: ${totalYardDeliveredVolume.toFixed(2)})
                      </span>
                    )}
                  </div>
                  <span className="font-mono font-bold text-white print:text-black">
                    $ {managerCommission.toFixed(2)}
                  </span>
                </div>

                {/* Personnel salaries (Dynamic from employees list - Sorted highest to lowest, only total payout > 0) */}
                {sortedEmployees.filter((person) => person.totalPayout > 0).map((person) => (
                  <div key={person.id} className="flex justify-between items-center py-0.5">
                    <div className="flex flex-col min-w-0 pr-2">
                      <span className="truncate text-[#cbd5e1] print:text-black font-medium">
                        {person.name}
                      </span>
                      {person.isAdvisor && person.payableCommissions > 0 && (
                        <span className="text-[9.5px] text-emerald-400 font-mono print:text-gray-600">
                          Base: ${person.weeklySalary.toFixed(2)} + Comisiones: ${person.payableCommissions.toFixed(2)} ({person.payableSalesCount} venta{person.payableSalesCount > 1 ? 's' : ''} × $5{person.payableDeliveryCount ? ` + ${person.payableDeliveryCount} entrega${person.payableDeliveryCount > 1 ? 's' : ''} × $2` : ''})
                        </span>
                      )}
                    </div>
                    <span className="font-mono font-medium text-[#cbd5e1] print:text-black">
                      $ {person.totalPayout.toFixed(2)}
                    </span>
                  </div>
                ))}

                {/* Due Recurring Expenses this week (e.g. Alquiler de Local) */}
                {dueRecurringExpensesThisWeek.map((rec) => (
                  <div key={rec.id} className="flex justify-between items-center py-0.5 text-[#38bdf8] print:text-black">
                    <span className="truncate pr-2 font-medium flex items-center gap-1 print:text-black">
                      <span aria-hidden="true" className="material-symbols-outlined text-[14px] print:hidden">event_repeat</span>
                      <span>{rec.name}</span>
                    </span>
                    <span className="font-mono font-bold text-[#38bdf8] print:text-black">
                      $ {rec.amount.toFixed(2)}
                    </span>
                  </div>
                ))}

                {/* Ad-hoc / Imprevistos Expenses of this week (e.g. Servicio de Aires Acondicionados) */}
                {weeklyOtherExpenses.map((adHoc) => (
                  <div key={adHoc.id} className="flex justify-between items-center py-0.5 text-amber-300 print:text-black group">
                    <span className="truncate pr-2 font-medium flex items-center gap-1 print:text-black">
                      <span aria-hidden="true" className="material-symbols-outlined text-[14px] text-amber-400 print:hidden">bolt</span>
                      <span>{adHoc.description}</span>
                      <button
                        type="button"
                        onClick={() => handleDeleteOtherExpense(adHoc.id)}
                        className="opacity-0 group-hover:opacity-100 p-0.5 text-[var(--state-urgency-text)] hover:brightness-110 transition-opacity print:hidden cursor-pointer"
                        title="Eliminar este gasto imprevisto"
                      >
                        <span aria-hidden="true" className="material-symbols-outlined text-[13px]">delete</span>
                      </button>
                    </span>
                    <span className="font-mono font-bold text-amber-300 print:text-black">
                      $ {adHoc.amount.toFixed(2)}
                    </span>
                  </div>
                ))}

                {/* Heavy Divider Line */}
                <div className="official-print-divider border-t-2 border-[#334155] print:border-[#0f172a] my-2 pt-2" />

                {/* Total Payout */}
                <div className="official-print-total-row flex justify-between items-center text-sm sm:text-base font-black text-white print:text-black pt-1">
                  <span className="uppercase tracking-wider font-black">TOTAL A PAGAR</span>
                  <span className="font-mono text-lg print:text-xl font-black text-white print:text-black">
                    $ {totalOfficialPayout.toFixed(2)}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Desglose de Gastos Operativos y Deducciones de la Semana (Visible en pantalla) */}
          <div className="print:hidden space-y-3 mt-6">
            {renderExpensesBreakdownTable(
              'Gastos Operativos y Deducciones de la Semana',
              'Consolidado de comisión del gerente (2%), nómina de empleados, gastos recurrentes e imprevistos sumados a esta entrega.'
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUB-TAB 2: VENTAS DE LA SEMANA (IMAGE 2)                              */}
      {/* ===================================================================== */}
      {activeTab === 'sales' && (
        <div className="space-y-6">
          {/* 3 Executive KPI Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Total Ventas Pagadas (Green) */}
            <div className="bg-[#0f172a] border border-[#10b981]/30 rounded-2xl p-5 flex items-center justify-between shadow-lg relative overflow-hidden">
              <div className="space-y-1">
                <span className="text-[10px] font-bold text-[#94a3b8] uppercase tracking-wider block">
                  INGRESOS NETOS REGISTRADOS
                </span>
                <div className="text-3xl font-black font-mono text-[#10b981]">
                  {income.loaded ? `$${totalSalesVolume.toFixed(2)}` : 'No disponible'}
                </div>
                <p className="text-[11px] text-[#64748b]">
                  Pagos menos reembolsos de la semana seleccionada
                </p>
                <div className="mt-2 pt-2 border-t border-slate-800 text-[11px] font-mono text-emerald-400">
                  <span className="text-slate-400">Valor comercial ventas: </span>
                  <strong>${weeklySalesCommercialTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD</strong>
                </div>
              </div>
              <div className="w-12 h-12 rounded-2xl bg-[#10b981]/15 border border-[#10b981]/30 flex items-center justify-center text-[#10b981] shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[24px]">inbox</span>
              </div>
            </div>

            {/* Cantidad de Ventas (Blue) */}
            <div className="bg-[#0f172a] border border-[#388bfd]/30 rounded-2xl p-5 flex items-center justify-between shadow-lg relative overflow-hidden">
              <div className="space-y-1">
                <span className="text-[10px] font-bold text-[#94a3b8] uppercase tracking-wider block">
                  ÓRDENES CON MOVIMIENTOS
                </span>
                <div className="text-3xl font-black font-mono text-[#388bfd]">
                  {weeklySalesOrders.length}
                </div>
                <p className="text-[11px] text-[#64748b]">
                  Ventas procesadas esta semana
                </p>
              </div>
              <div className="w-12 h-12 rounded-2xl bg-[#388bfd]/15 border border-[#388bfd]/30 flex items-center justify-center text-[#388bfd] shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[24px]">trending_up</span>
              </div>
            </div>

            {/* Promedio por Venta (Amber) */}
            <div className="bg-[#0f172a] border border-[#f59e0b]/30 rounded-2xl p-5 flex items-center justify-between shadow-lg relative overflow-hidden">
              <div className="space-y-1">
                <span className="text-[10px] font-bold text-[#94a3b8] uppercase tracking-wider block">
                  PROMEDIO POR VENTA
                </span>
                <div className="text-3xl font-black font-mono text-[#f59e0b]">
                  ${averageSalesTicket.toFixed(2)}
                </div>
                <p className="text-[11px] text-[#64748b]">
                  Ticket promedio semanal
                </p>
              </div>
              <div className="w-12 h-12 rounded-2xl bg-[#f59e0b]/15 border border-[#f59e0b]/30 flex items-center justify-center text-[#f59e0b] shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[24px]">attach_money</span>
              </div>
            </div>
          </div>

          {/* Ventas Pagadas Table Card */}
          <div className="bg-[#0f172a] border border-[#1e293b] rounded-2xl overflow-hidden shadow-xl">
            <div className="p-4 sm:p-5 bg-[#111827] border-b border-[#1e293b] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="font-bold text-sm sm:text-base text-white">Ventas Pagadas de la Semana</h3>
                <span className="text-xs text-[#94a3b8] font-mono">
                  Semana Actual · {weeklySalesOrders.length} ventas
                </span>
              </div>
              <button
                onClick={handleExportPdf}
                disabled={isGeneratingPdf}
                className="bg-[#10b981]/15 hover:bg-[#10b981]/25 text-[#34d399] border border-[#10b981]/35 font-bold text-xs py-2 px-3.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-sm disabled:opacity-50"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[17px]">
                  {isGeneratingPdf ? 'hourglass_top' : 'picture_as_pdf'}
                </span>
                <span>{isGeneratingPdf ? 'Generando PDF...' : 'Descargar PDF Ventas'}</span>
              </button>
            </div>

            <div className="table-responsive-wrapper custom-scrollbar">
              <table className="w-full text-left text-xs min-w-[750px]">
                <thead className="bg-[#0b1329] text-[#94a3b8] uppercase text-[10px] tracking-wider border-b border-[#1e293b]">
                  <tr>
                    <th className="py-3.5 px-4">CLIENTE</th>
                    <th className="py-3.5 px-4">AÑO</th>
                    <th className="py-3.5 px-4">MARCA</th>
                    <th className="py-3.5 px-4">MODELO</th>
                    <th className="py-3.5 px-4">TIPO PIEZA</th>
                    <th className="py-3.5 px-4">SPECS</th>
                    <th className="py-3.5 px-4 text-right">MONTO</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1e293b] text-[#cbd5e1]">
                  {weeklySalesOrders.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-10 text-center text-xs text-[#94a3b8] italic">
                        {income.loaded ? 'No hay movimientos fechados para órdenes de esta semana.' : 'Movimientos no disponibles.'}
                      </td>
                    </tr>
                  ) : (
                    weeklySalesOrders.map((order) => {
                      const amount = movementIncome(movementsInPeriod(income.movements, currentWeekRange).filter((movement) => movement.orderId === order.id));
                      const isYard = Boolean(order.isYardSale || order.advisorRole === 'vendedor_yarda');
                      return (
                        <tr key={order.id} className="hover:bg-[#1e293b]/40 transition-colors">
                          <td className="py-3.5 px-4 font-bold text-white">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span>{order.customer.name}</span>
                              {isYard && (
                                <span className="inline-flex items-center gap-1 text-[9.5px] font-mono px-2 py-0.5 rounded-full bg-amber-950/70 border border-amber-500/40 text-amber-300" title="Venta de Yarda - Exenta de comisión de oficina">
                                  <span aria-hidden="true" className="material-symbols-outlined text-[12px]">agriculture</span>
                                  Yarda ({order.advisor})
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-3.5 px-4 font-mono text-[#cbd5e1]">
                            {order.vehicle.year}
                          </td>
                          <td className="py-3.5 px-4 text-[#cbd5e1]">
                            {order.vehicle.make}
                          </td>
                          <td className="py-3.5 px-4 text-[#cbd5e1]">
                            {order.vehicle.model}
                          </td>
                          <td className="py-3.5 px-4 font-medium text-white">{order.mainPart}</td>
                          <td className="py-3.5 px-4 text-[#94a3b8] text-[11px] max-w-xs truncate">
                            {order.productSpecs || `${order.vehicle.trim || ''} ${order.vehicle.transmission || ''}`.trim() || '—'}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono font-bold text-[#10b981]">
                            ${amount.toFixed(2)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>

              {/* Subtotal Row */}
              <div className="bg-[#0b1329] border-t border-[#1e293b] py-3.5 px-6 flex items-center justify-end gap-3 text-xs">
                <span className="font-bold text-[#94a3b8] uppercase tracking-wider">
                  Ingreso neto registrado:
                </span>
                <span className="font-mono font-black text-sm text-[#10b981]">
                  {income.loaded ? `$${totalSalesVolume.toFixed(2)}` : 'No disponible'}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUB-TAB 3: ENTREGAS DE LA SEMANA (IMAGE 3)                            */}
      {/* ===================================================================== */}
      {activeTab === 'deliveries' && (
        <div className="space-y-6">
          {/* 3 Executive KPI Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Total Recaudado por Entregas (Blue) */}
            <div className="bg-[#0f172a] border border-[#388bfd]/30 rounded-2xl p-5 flex items-center justify-between shadow-lg relative overflow-hidden">
              <div className="space-y-1">
                <span className="text-[10px] font-bold text-[#94a3b8] uppercase tracking-wider block">
                  VALOR DE PIEZAS ENTREGADAS
                </span>
                <div className="text-3xl font-black font-mono text-[#388bfd]">
                  ${totalDeliveredCollected.toFixed(2)}
                </div>
                <p className="text-[11px] text-[#64748b]">
                  Precio registrado de piezas entregadas (no equivale a cobros)
                </p>
              </div>
              <div className="w-12 h-12 rounded-2xl bg-[#388bfd]/15 border border-[#388bfd]/30 flex items-center justify-center text-[#388bfd] shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[24px]">inventory_2</span>
              </div>
            </div>

            {/* Piezas Entregadas (Green) */}
            <div className="bg-[#0f172a] border border-[#10b981]/30 rounded-2xl p-5 flex items-center justify-between shadow-lg relative overflow-hidden">
              <div className="space-y-1">
                <span className="text-[10px] font-bold text-[#94a3b8] uppercase tracking-wider block">
                  PIEZAS ENTREGADAS
                </span>
                <div className="text-3xl font-black font-mono text-[#10b981]">
                  {weeklyDeliveriesOrders.length}
                </div>
                <p className="text-[11px] text-[#64748b]">
                  Repuestos despachados esta semana
                </p>
              </div>
              <div className="w-12 h-12 rounded-2xl bg-[#10b981]/15 border border-[#10b981]/30 flex items-center justify-center text-[#10b981] shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[24px]">check_circle</span>
              </div>
            </div>

            {/* Promedio por Pieza (Amber) */}
            <div className="bg-[#0f172a] border border-[#f59e0b]/30 rounded-2xl p-5 flex items-center justify-between shadow-lg relative overflow-hidden">
              <div className="space-y-1">
                <span className="text-[10px] font-bold text-[#94a3b8] uppercase tracking-wider block">
                  PROMEDIO POR PIEZA
                </span>
                <div className="text-3xl font-black font-mono text-[#f59e0b]">
                  ${averageDeliveryValue.toFixed(2)}
                </div>
                <p className="text-[11px] text-[#64748b]">
                  Valor promedio por repuesto
                </p>
              </div>
              <div className="w-12 h-12 rounded-2xl bg-[#f59e0b]/15 border border-[#f59e0b]/30 flex items-center justify-center text-[#f59e0b] shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[24px]">attach_money</span>
              </div>
            </div>
          </div>

          {/* Repuestos Entregados Table Card */}
          <div className="bg-[#0f172a] border border-[#1e293b] rounded-2xl overflow-hidden shadow-xl">
            <div className="p-4 sm:p-5 bg-[#111827] border-b border-[#1e293b] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <h3 className="font-bold text-sm sm:text-base text-white">Repuestos Entregados en la Semana</h3>
              <span className="text-xs text-[#94a3b8] font-mono">
                Semana Actual · {weeklyDeliveriesOrders.length} entregas
              </span>
            </div>

            <div className="table-responsive-wrapper custom-scrollbar">
              <table className="w-full text-left text-xs min-w-[850px]">
                <thead className="bg-[#0b1329] text-[#94a3b8] uppercase text-[10px] tracking-wider border-b border-[#1e293b]">
                  <tr>
                    <th className="py-3.5 px-4">ORDEN / FECHA ENTREGA</th>
                    <th className="py-3.5 px-4">CLIENTE</th>
                    <th className="py-3.5 px-4">VEHÍCULO</th>
                    <th className="py-3.5 px-4">REPUESTO / DESCRIPCIÓN</th>
                    <th className="py-3.5 px-4 text-right">ABONO</th>
                    <th className="py-3.5 px-4 text-right">RESTANTE</th>
                    <th className="py-3.5 px-4 text-right">VALOR PIEZA</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1e293b] text-[#cbd5e1]">
                  {weeklyDeliveriesOrders.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-10 text-center text-xs text-[#94a3b8] italic">
                        No se registran entregas en la semana actual.
                      </td>
                    </tr>
                  ) : (
                    weeklyDeliveriesOrders.map((order) => {
                      const total = order.financials?.partPrice ?? 0;
                      const down = order.financials?.downPayment || 0;
                      const remaining = Math.max(0, total - down);

                      return (
                        <tr key={order.id} className="hover:bg-[#1e293b]/40 transition-colors">
                          <td className="py-3.5 px-4">
                            <div className="font-mono font-bold text-[#388bfd]">{order.code}</div>
                            <div className="text-[10px] text-[#64748b]">
                              {order.deliveredAt || order.createdAt}
                            </div>
                          </td>
                          <td className="py-3.5 px-4 font-semibold text-white">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span>{order.customer.name}</span>
                              {Boolean(order.isYardSale || order.advisorRole === 'vendedor_yarda') && (
                                <span className="inline-flex items-center gap-1 text-[9.5px] font-mono px-2 py-0.5 rounded-full bg-amber-950/70 border border-amber-500/40 text-amber-300" title="Venta de Yarda - Exenta de comisión de oficina">
                                  <span aria-hidden="true" className="material-symbols-outlined text-[12px]">agriculture</span>
                                  Yarda ({order.advisor})
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-3.5 px-4">
                            {order.vehicle.year} {order.vehicle.make} {order.vehicle.model}
                          </td>
                          <td className="py-3.5 px-4">
                            <span className="font-medium text-white">{order.mainPart}</span>
                            {order.productSpecs && (
                              <span className="text-[#94a3b8] text-[11px] block truncate max-w-xs">
                                {order.productSpecs}
                              </span>
                            )}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono text-[#38bdf8]">
                            ${down.toFixed(2)}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono font-bold text-[#f59e0b]">
                            ${remaining.toFixed(2)}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono font-bold text-white">
                            ${total.toFixed(2)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Desglose de Gastos Operativos y Comisiones de la Semana */}
          <div className="space-y-4">
            <div className="bg-[#0f172a] border border-[#1e293b] rounded-2xl p-4 flex flex-wrap items-center justify-between gap-4 text-xs shadow-md">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-300">
                  <span aria-hidden="true" className="material-symbols-outlined text-[22px]">payments</span>
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-[#94a3b8] tracking-wider block">Balance de Entregas vs Gastos</span>
                  <div className="text-sm font-bold text-white mt-0.5">
                    Entregas: <span className="font-mono text-[var(--brand)]">${totalDeliveredCollected.toFixed(2)}</span> · Gastos y Deducciones: <span className="font-mono text-[var(--text-heading)]">-${totalExpensesWithCommission.toFixed(2)}</span>
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-[#94a3b8]">Margen Neto:</span>
                <span className={`font-mono text-base font-black px-3 py-1 rounded-xl border ${
                  (totalDeliveredCollected - totalExpensesWithCommission) >= 0
                    ? 'border-[var(--border-subtle)] bg-[var(--bg-card-subtle)] text-[var(--state-success)]'
                    : 'border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] text-[var(--state-urgency-text)]'
                }`}>
                  ${(totalDeliveredCollected - totalExpensesWithCommission).toFixed(2)} USD
                </span>
              </div>
            </div>

            {renderExpensesBreakdownTable(
              'Gastos Operativos y Deducciones de la Semana',
              'Consolidado de comisión de gerencia (2%), nómina de empleados y egresos operativos registrados para esta semana.'
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUB-TAB: NÓMINA Y COMISIONES DE LA SEMANA                             */}
      {/* ===================================================================== */}
      {activeTab === 'payroll' && (
        <div className="space-y-6">
          {/* Executive KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
            <div className="bg-[#0f172a] border border-[#38bdf8]/30 rounded-2xl p-5 shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase font-bold text-[#94a3b8] tracking-wider block">
                  Total Nómina a Pagar
                </span>
                <span className="p-2 rounded-xl bg-[#38bdf8]/15 text-[#38bdf8] border border-[#38bdf8]/30">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">payments</span>
                </span>
              </div>
              <div className="mt-3">
                <span className="font-mono text-2xl sm:text-3xl font-black text-white block">
                  $ {totalPayrollFixed.toFixed(2)}
                </span>
                <span className="text-xs text-[#94a3b8] mt-1 block">
                  {employeesWithCommissions.filter((e) => e.totalPayout > 0).length} empleados · base protegida
                </span>
              </div>
            </div>

            <div className="bg-[#0f172a] border border-[#334155] rounded-2xl p-5 shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase font-bold text-[#94a3b8] tracking-wider block">
                  Sueldos Base Fijos
                </span>
                <span className="p-2 rounded-xl bg-slate-800 text-slate-300 border border-slate-700">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">account_balance_wallet</span>
                </span>
              </div>
              <div className="mt-3">
                <span className="font-mono text-2xl sm:text-3xl font-black text-[#cbd5e1] block">
                  $ {totalBaseSalaries.toFixed(2)}
                </span>
                <span className="text-xs text-[#94a3b8] mt-1 block">
                  Nunca se descuenta por amonestaciones
                </span>
              </div>
            </div>

            <div className="bg-[#0f172a] border border-emerald-500/30 rounded-2xl p-5 shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase font-bold text-emerald-400 tracking-wider block">
                  Comisiones Pagables
                </span>
                <span className="p-2 rounded-xl bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">trending_up</span>
                </span>
              </div>
              <div className="mt-3">
                <span className="font-mono text-2xl sm:text-3xl font-black text-emerald-400 block">
                  +$ {totalPayableCommissions.toFixed(2)}
                </span>
                <span className="text-xs text-emerald-300/80 mt-1 block">
                  Ajustes del periodo: {totalAdjustmentsNet >= 0 ? '+' : '−'}${Math.abs(totalAdjustmentsNet).toFixed(2)}
                </span>
              </div>
            </div>

            <div className="bg-[#0f172a] border border-rose-500/30 rounded-2xl p-5 shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase font-bold text-rose-300 tracking-wider block">
                  Deducciones del Periodo
                </span>
                <span className="p-2 rounded-xl bg-rose-500/15 text-rose-300 border border-rose-500/30">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">gavel</span>
                </span>
              </div>
              <div className="mt-3">
                <span className="font-mono text-2xl sm:text-3xl font-black text-rose-300 block">
                  $ {totalDeductionsPeriod.toFixed(2)}
                </span>
                <span className="text-xs text-[#94a3b8] mt-1 block">
                  Aplicado a comisiones: ${totalAppliedDeductions.toFixed(2)} · Arrastre próximo: ${totalNextCarryover.toFixed(2)}
                </span>
              </div>
            </div>

            <div className="bg-[#0f172a] border border-[#f59e0b]/35 rounded-2xl p-5 shadow-lg relative overflow-hidden">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase font-bold text-[#fbbf24] tracking-wider block">
                  Total Bill a Transferir
                </span>
                <span className="p-2 rounded-xl bg-[#f59e0b]/15 text-[#fbbf24] border border-[#f59e0b]/30">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">receipt_long</span>
                </span>
              </div>
              <div className="mt-3">
                <span className="font-mono text-2xl sm:text-3xl font-black text-[#fbbf24] block">
                  $ {totalOfficialPayout.toFixed(2)}
                </span>
                <span className="text-xs text-[#94a3b8] mt-1 block">
                  Nómina + Alquiler (${totalDueRecurringExpenses.toFixed(2)}) + 2% (${managerCommission.toFixed(2)})
                  {totalOtherExpenses > 0 ? ` + Imprevistos ($${totalOtherExpenses.toFixed(2)})` : ''}
                </span>
              </div>
            </div>
          </div>

          {/* Table Card */}
          <div className="bg-[#0f172a] border border-[#1e293b] rounded-2xl overflow-hidden shadow-xl">
            <div className="p-4 sm:p-5 bg-[#111827] border-b border-[#1e293b] flex flex-col lg:flex-row lg:items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="font-bold text-sm sm:text-base text-white flex items-center gap-2">
                  <span aria-hidden="true" className="material-symbols-outlined text-[#38bdf8] text-lg">badge</span>
                  <span>Liquidación Semanal de Nómina y Comisiones</span>
                </h3>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <div role="tablist" aria-label="Modo de liquidación de nómina" className="inline-flex rounded-xl border border-[#334155] bg-[#0b1329] p-0.5">
                    {(['advance', 'official'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        role="tab"
                        aria-selected={payrollMode === mode}
                        onClick={() => setPayrollMode(mode)}
                        className={`px-3 py-1.5 rounded-lg text-[11px] font-bold transition cursor-pointer ${
                          payrollMode === mode
                            ? 'bg-[#38bdf8]/20 text-[#38bdf8] border border-[#38bdf8]/35'
                            : 'text-[#94a3b8] border border-transparent hover:text-white'
                        }`}
                      >
                        {mode === 'advance' ? 'Adelanto' : 'Oficial'}
                      </button>
                    ))}
                  </div>
                  {payrollPreview?.period?.label && (
                    <span className="px-2.5 py-1 rounded-full bg-[#1e293b] border border-[#334155] text-[10px] font-bold text-slate-300">
                      {payrollPreview.period.label}
                    </span>
                  )}
                  {payrollPreviewLoading && (
                    <span className="inline-flex items-center gap-1 text-[10px] text-[#94a3b8]">
                      <span aria-hidden="true" className="material-symbols-outlined text-[13px] animate-spin">sync</span>
                      Actualizando…
                    </span>
                  )}
                </div>
                <p className="text-xs text-[#94a3b8] mt-2 max-w-3xl">
                  {payrollMode === 'official'
                    ? 'Nómina oficial del corte: salario base protegido, comisiones pagables del periodo anterior, amonestaciones automáticas, faltas manuales, ajustes y arrastre. Si el corte ya fue cerrado, se muestra la liquidación guardada.'
                    : 'Proyección de adelanto: incluye comisiones de venta ($5) de la semana en curso o de la anterior si aún no hay ventas, con las mismas deducciones y arrastre del motor oficial. Las entregas ($2) las paga el supervisor y se muestran aparte.'}
                </p>
                {totalSupervisorPaidDeliveries > 0 && (
                  <p className="text-[11px] text-cyan-300 mt-1">
                    Entregas ($2) pagadas por supervisor, no incluidas en el total administrado: ${totalSupervisorPaidDeliveries.toFixed(2)} ({employeesWithCommissions.reduce((sum, e) => sum + (e.supervisorPaidDeliveryCommissions > 0 ? 1 : 0), 0)} empleado(s) con entrega)
                  </p>
                )}
                {payrollPreviewError && (
                  <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                    <span>{payrollPreviewError} Se muestran los últimos datos disponibles o una proyección local.</span>
                    <button
                      type="button"
                      onClick={() => setPayrollReloadToken((value) => value + 1)}
                      className="px-2 py-1 rounded-lg border border-amber-400/35 text-amber-100 font-bold hover:bg-amber-500/20"
                    >
                      Reintentar
                    </button>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setNewExpenseForm({
                      description: '',
                      category: 'Gastos Administrativos',
                      amount: '',
                      date: financeDateKey(new Date()),
                      paymentMethod: 'Transferencia',
                      receiptNr: '',
                    });
                    setIsNewExpenseModalOpen(true);
                  }}
                  disabled={!finance.state || finance.saving}
                  className="bg-amber-500/15 hover:bg-amber-500/25 text-amber-400 border border-amber-500/35 font-bold text-xs py-2 px-3.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-sm disabled:opacity-50"
                  title="Registrar gasto imprevisto de la semana para sumar a la liquidación"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[17px]">bolt</span>
                  <span>+ Imprevisto</span>
                </button>

                <button
                  type="button"
                  onClick={() => setIsEmployeesModalOpen(true)}
                  className="bg-[#1e293b] hover:bg-[#334155] text-[#38bdf8] border border-[#334155] font-bold text-xs py-2 px-3.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-sm"
                  title="Gestionar lista de empleados y salarios"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[17px]">settings</span>
                  <span>Gestionar Empleados</span>
                </button>

                <button
                  type="button"
                  onClick={handleExportPdf}
                  disabled={isGeneratingPdf || payrollPreviewLoading}
                  className="bg-[#38bdf8]/15 hover:bg-[#38bdf8]/25 text-[#38bdf8] border border-[#38bdf8]/35 font-bold text-xs py-2 px-3.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-sm disabled:opacity-50"
                  title="Descargar PDF de liquidación de nómina"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[17px]">
                    {isGeneratingPdf ? 'hourglass_top' : 'picture_as_pdf'}
                  </span>
                  <span>{isGeneratingPdf ? 'Generando...' : 'Descargar PDF Nómina'}</span>
                </button>
              </div>
            </div>

            <div className="table-responsive-wrapper custom-scrollbar">
              <table className="w-full text-left text-xs min-w-[1320px]">
                <thead className="bg-[#0b1329] text-[#94a3b8] uppercase text-[10px] tracking-wider border-b border-[#1e293b]">
                  <tr>
                    <th className="py-3.5 px-4">EMPLEADO</th>
                    <th className="py-3.5 px-4">CARGO</th>
                    <th className="py-3.5 px-4 text-right">SUELDO BASE</th>
                    <th className="py-3.5 px-4 text-center">VENTAS ($5)</th>
                    <th className="py-3.5 px-4 text-right">COMISIONES</th>
                    <th className="py-3.5 px-4 text-right">AMONEST.</th>
                    <th className="py-3.5 px-4 text-right">FALTAS</th>
                    <th className="py-3.5 px-4 text-right">AJUSTES</th>
                    <th className="py-3.5 px-4 text-right">ARRASTRE ANT.</th>
                    <th className="py-3.5 px-4 text-right">APLICADO</th>
                    <th className="py-3.5 px-4 text-right">COM. NETAS</th>
                    <th className="py-3.5 px-4 text-right font-black">TOTAL A PAGAR</th>
                    <th className="py-3.5 px-4 text-center">ACCIONES</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1e293b] text-[#cbd5e1]">
                  {sortedEmployees.filter((emp) => emp.totalPayout > 0 || emp.settlement.grossDeduction > 0).map((emp) => {
                    const st = emp.settlement;
                    return (
                      <tr key={emp.id} className="hover:bg-[#1e293b]/40 transition-colors align-top">
                        <td className="py-3.5 px-4">
                          <div className="flex items-center gap-2.5">
                            <div className="w-7 h-7 rounded-full bg-[#1e293b] border border-[#334155] flex items-center justify-center font-bold text-xs text-[#38bdf8]">
                              {emp.name.charAt(0).toUpperCase()}
                            </div>
                            <div>
                              <span className="font-bold text-white text-xs">{emp.name}</span>
                              {emp.finalized && (
                                <span className="block text-[9.5px] font-bold uppercase text-emerald-400">Corte cerrado</span>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="py-3.5 px-4">
                          <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-[#1e293b] border border-[#334155] text-slate-300">
                            {emp.role || 'Oficina / Personal'}
                          </span>
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono text-slate-200">
                          $ {st.weeklySalary.toFixed(2)}
                        </td>
                        <td className="py-3.5 px-4 text-center font-mono">
                          {emp.payableSalesCount > 0 ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/25 font-bold">
                              {emp.payableSalesCount} ({`$${(emp.payableSalesCount * 5).toFixed(0)}`})
                            </span>
                          ) : (
                            <span className="text-slate-500">0</span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono font-bold">
                          {st.payableCommissions > 0 ? (
                            <span className="text-emerald-400">+$ {st.payableCommissions.toFixed(2)}</span>
                          ) : (
                            <span className="text-slate-500">$ 0.00</span>
                          )}
                          {emp.currentAccruedCommissions > 0 && (
                            <span className="block text-[10px] font-normal text-cyan-300/80">
                              Acumula próx.: +${emp.currentAccruedCommissions.toFixed(2)}
                            </span>
                          )}
                          {emp.supervisorPaidDeliveryCommissions > 0 && (
                            <span className="block text-[10px] font-normal text-cyan-300/80">
                              Entrega supervisor: +${emp.supervisorPaidDeliveryCommissions.toFixed(2)}
                            </span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono">
                          {st.automaticPenalties > 0 ? (
                            <span className="text-rose-300">−$ {st.automaticPenalties.toFixed(2)}</span>
                          ) : (
                            <span className="text-slate-500">$ 0.00</span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono">
                          {st.manualFaults > 0 ? (
                            <span className="text-rose-300">−$ {st.manualFaults.toFixed(2)}</span>
                          ) : (
                            <span className="text-slate-500">$ 0.00</span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono">
                          {Math.abs(st.adjustmentsNet) > 0.004 ? (
                            <span className={st.adjustmentsNet > 0 ? 'text-sky-300' : 'text-rose-300'}>
                              {st.adjustmentsNet > 0 ? '+$ ' : '−$ '}{Math.abs(st.adjustmentsNet).toFixed(2)}
                            </span>
                          ) : (
                            <span className="text-slate-500">$ 0.00</span>
                          )}
                          {(st.adjustmentsCredit > 0 || st.adjustmentsDebit > 0) && (
                            <span className="block text-[10px] font-normal text-[#94a3b8]">
                              C {st.adjustmentsCredit.toFixed(2)} · D {st.adjustmentsDebit.toFixed(2)}
                            </span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono">
                          {st.previousCarryoverDebt > 0 ? (
                            <span className="text-amber-300">−$ {st.previousCarryoverDebt.toFixed(2)}</span>
                          ) : (
                            <span className="text-slate-500">$ 0.00</span>
                          )}
                          {st.nextCarryoverDebt > 0 && (
                            <span className="block text-[10px] font-normal text-amber-300/80">
                              Próx.: ${st.nextCarryoverDebt.toFixed(2)}
                            </span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono">
                          {st.appliedDeduction > 0 ? (
                            <span className="text-rose-300">−$ {st.appliedDeduction.toFixed(2)}</span>
                          ) : (
                            <span className="text-slate-500">$ 0.00</span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono">
                          {st.netCommissions > 0 ? (
                            <span className="text-emerald-400">+$ {st.netCommissions.toFixed(2)}</span>
                          ) : (
                            <span className="text-slate-500">$ 0.00</span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono font-black text-sm text-white">
                          $ {st.netPayout.toFixed(2)}
                        </td>
                        <td className="py-3.5 px-4 text-center">
                          <div className="flex items-center justify-center gap-1">
                            {emp.isAdvisor && (emp.payableSalesCount > 0 || emp.payableDeliveryCount > 0) && (
                              <button
                                type="button"
                                onClick={() => setSelectedAdvisorDetails(emp)}
                                className="px-2 py-1 rounded bg-[#38bdf8]/15 hover:bg-[#38bdf8]/25 text-[#38bdf8] border border-[#38bdf8]/30 font-semibold text-[11px] transition-colors cursor-pointer flex items-center gap-1"
                                title="Ver órdenes comisionables de la semana"
                              >
                                <span aria-hidden="true" className="material-symbols-outlined text-[13px]">visibility</span>
                                <span>Órdenes</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setIsEmployeesModalOpen(true);
                                handleEditEmployee(emp);
                              }}
                              className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
                              title="Editar salario"
                            >
                              <span aria-hidden="true" className="material-symbols-outlined text-[15px]">edit</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot className="bg-[#0b1329] border-t-2 border-[#1e293b]">
                  <tr className="font-bold text-white">
                    <td colSpan={2} className="py-3.5 px-4 text-xs font-black uppercase tracking-wider text-slate-300">
                      TOTALES DEL PERIODO ({payrollMode === 'official' ? 'OFICIAL' : 'ADELANTO'})
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-slate-300">
                      $ {totalBaseSalaries.toFixed(2)}
                    </td>
                    <td className="py-3.5 px-4 text-center font-mono text-xs text-slate-400">
                      {employeesWithCommissions.reduce((sum, e) => sum + (e.payableSalesCount || 0), 0)} ventas
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-emerald-400">
                      +$ {totalPayableCommissions.toFixed(2)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-rose-300">
                      −$ {totalAutomaticPenalties.toFixed(2)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-rose-300">
                      −$ {totalManualFaults.toFixed(2)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-sky-300">
                      {totalAdjustmentsNet >= 0 ? '+$ ' : '−$ '}{Math.abs(totalAdjustmentsNet).toFixed(2)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-amber-300">
                      −$ {sumMoney(employeesWithCommissions.map((e) => e.settlement.previousCarryoverDebt)).toFixed(2)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-rose-300">
                      −$ {totalAppliedDeductions.toFixed(2)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-xs text-emerald-400">
                      +$ {sumMoney(employeesWithCommissions.map((e) => e.settlement.netCommissions)).toFixed(2)}
                    </td>
                    <td className="py-3.5 px-4 text-right font-mono text-base font-black text-white">
                      $ {totalPayrollFixed.toFixed(2)}
                    </td>
                    <td className="py-3.5 px-4" />
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {/* Card: Gastos Imprevistos Sumados al Bill */}
          {weeklyOtherExpenses.length > 0 && (
            <div className="bg-[#0f172a] border border-amber-500/35 rounded-2xl overflow-hidden shadow-xl">
              <div className="p-4 bg-[#111827] border-b border-[#1e293b] flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span className="p-1.5 rounded-lg bg-amber-500/15 text-amber-400 border border-amber-500/30">
                    <span aria-hidden="true" className="material-symbols-outlined text-[18px]">bolt</span>
                  </span>
                  <div>
                    <h3 className="font-bold text-sm text-white">Gastos Imprevistos Sumados al Bill</h3>
                    <p className="text-xs text-[#94a3b8]">Gastos eventuales anexados que se cobran a administración en este bill.</p>
                  </div>
                </div>
                <span className="font-mono font-bold text-amber-300 text-sm bg-amber-500/10 border border-amber-500/25 px-2.5 py-1 rounded-xl">
                  +${totalOtherExpenses.toFixed(2)} USD
                </span>
              </div>
              <div className="divide-y divide-[#1e293b] text-xs">
                {weeklyOtherExpenses.map((exp) => (
                  <div key={exp.id} className="p-3.5 px-5 flex items-center justify-between hover:bg-[#1e293b]/30 transition-colors">
                    <div className="flex items-center gap-3">
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30 font-bold">
                        {exp.category}
                      </span>
                      <span className="font-bold text-white text-xs">{exp.description}</span>
                      <span className="text-slate-400 text-[11px]">({exp.paymentMethod} · {exp.date})</span>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="font-mono font-bold text-amber-300 text-sm">
                        $ {exp.amount.toFixed(2)}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleDeleteOtherExpense(exp.id)}
                        className="p-1 rounded text-slate-400 hover:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer"
                        title="Eliminar este gasto imprevisto"
                      >
                        <span aria-hidden="true" className="material-symbols-outlined text-[16px]">delete</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Table Card 2: Ventas Realizadas de la Semana */}
          <div className="bg-[#0f172a] border border-[#1e293b] rounded-2xl overflow-hidden shadow-xl">
            <div className="p-4 sm:p-5 bg-[#111827] border-b border-[#1e293b] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="font-bold text-sm sm:text-base text-white flex items-center gap-2">
                  <span aria-hidden="true" className="material-symbols-outlined text-emerald-400 text-lg">point_of_sale</span>
                  <span>Ventas Realizadas en la Semana</span>
                </h3>
                <p className="text-xs text-[#94a3b8] mt-0.5">
                  Ventas cerradas con downpayment en la semana atribuibles a los asesores.
                </p>
              </div>
              <span className="px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 font-mono text-xs font-bold w-fit">
                {allAdvisorWeeklySales.length} ventas
              </span>
            </div>

            <div className="table-responsive-wrapper custom-scrollbar">
              <table className="w-full text-left text-xs min-w-[780px]">
                <thead className="bg-[#0b1329] text-[#94a3b8] uppercase text-[10px] tracking-wider border-b border-[#1e293b]">
                  <tr>
                    <th className="py-3 px-4">ORDEN</th>
                    <th className="py-3 px-4">CLIENTE</th>
                    <th className="py-3 px-4">VEHÍCULO</th>
                    <th className="py-3 px-4">PIEZA</th>
                    <th className="py-3 px-4">ASESOR</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1e293b] text-[#cbd5e1]">
                  {allAdvisorWeeklySales.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-xs text-[#94a3b8] italic">
                        No se registraron ventas para los asesores en esta semana.
                      </td>
                    </tr>
                  ) : (
                    allAdvisorWeeklySales.map((sale) => (
                      <tr key={sale.orderId} className="hover:bg-[#1e293b]/40 transition-colors">
                        <td className="py-3 px-4 font-mono font-bold text-[#38bdf8]">
                          {sale.code}
                        </td>
                        <td className="py-3 px-4 font-bold text-white">
                          {sale.customerName}
                        </td>
                        <td className="py-3 px-4 text-slate-300">
                          {sale.vehicleSpecs}
                        </td>
                        <td className="py-3 px-4 text-slate-200">
                          {sale.partName}
                        </td>
                        <td className="py-3 px-4 font-medium text-slate-300">
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-[#1e293b] border border-[#334155] text-white">
                            <span aria-hidden="true" className="material-symbols-outlined text-[13px] text-[#38bdf8]">person</span>
                            <span>{sale.advisorName}</span>
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
                <tfoot className="bg-[#0b1329] border-t-2 border-[#1e293b]">
                  <tr className="font-bold text-white">
                    <td colSpan={4} className="py-3 px-4 text-xs font-black uppercase tracking-wider text-slate-300">
                      TOTAL VENTAS REALIZADAS EN LA SEMANA
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs font-bold text-emerald-400">
                      {allAdvisorWeeklySales.length} ventas
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {/* Table Card 3: Entregas Completadas en la Semana */}
          <div className="bg-[#0f172a] border border-[#1e293b] rounded-2xl overflow-hidden shadow-xl">
            <div className="p-4 sm:p-5 bg-[#111827] border-b border-[#1e293b] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="font-bold text-sm sm:text-base text-white flex items-center gap-2">
                  <span aria-hidden="true" className="material-symbols-outlined text-cyan-400 text-lg">local_shipping</span>
                  <span>Entregas Completadas en la Semana</span>
                </h3>
                <p className="text-xs text-[#94a3b8] mt-0.5">
                  Órdenes entregadas en esta semana. Base de cálculo para la comisión del 2% de gerencia (entregas de oficina).
                </p>
              </div>
              <span className="px-3 py-1 rounded-full bg-cyan-500/15 border border-cyan-500/30 text-cyan-400 font-mono text-xs font-bold w-fit">
                {weeklyDeliveriesOrders.length} entregas · ${sumMoney(weeklyDeliveriesOrders.map((o) => o.financials?.partPrice ?? 0)).toFixed(2)}
              </span>
            </div>

            <div className="table-responsive-wrapper custom-scrollbar">
              <table className="w-full text-left text-xs min-w-[780px]">
                <thead className="bg-[#0b1329] text-[#94a3b8] uppercase text-[10px] tracking-wider border-b border-[#1e293b]">
                  <tr>
                    <th className="py-3 px-4">CLIENTE</th>
                    <th className="py-3 px-4">AÑO</th>
                    <th className="py-3 px-4">MARCA</th>
                    <th className="py-3 px-4">MODELO</th>
                    <th className="py-3 px-4">TIPO PIEZA</th>
                    <th className="py-3 px-4">SPECS</th>
                    <th className="py-3 px-4 text-right">PRECIO</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1e293b] text-[#cbd5e1]">
                  {weeklyDeliveriesOrders.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-xs text-[#94a3b8] italic">
                        No se registraron entregas en esta semana.
                      </td>
                    </tr>
                  ) : (
                    weeklyDeliveriesOrders.map((order) => {
                      const isYard = Boolean(order.isYardSale || order.advisorRole === 'vendedor_yarda');
                      const specs = order.productSpecs || `${order.vehicle?.trim || ''} ${order.vehicle?.transmission || ''}`.trim() || '—';
                      const price = order.financials?.partPrice ?? order.financials?.total ?? 0;
                      return (
                        <tr key={order.id} className="hover:bg-[#1e293b]/40 transition-colors">
                          <td className="py-3 px-4 font-bold text-white">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span>{order.customer?.name || 'Cliente'}</span>
                              {isYard && (
                                <span className="text-[10px] bg-amber-500/15 text-amber-300 border border-amber-500/30 px-1.5 py-0.2 rounded font-medium">
                                  Yarda
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-3 px-4 font-mono text-slate-300">
                            {order.vehicle?.year || '—'}
                          </td>
                          <td className="py-3 px-4 text-slate-200">
                            {order.vehicle?.make || '—'}
                          </td>
                          <td className="py-3 px-4 text-slate-200">
                            {order.vehicle?.model || '—'}
                          </td>
                          <td className="py-3 px-4 font-bold text-slate-100">
                            {order.mainPart || '—'}
                          </td>
                          <td className="py-3 px-4 text-slate-400 text-[11px]">
                            {specs}
                          </td>
                          <td className="py-3 px-4 text-right font-mono font-bold text-white">
                            $ {price.toFixed(2)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
                <tfoot className="bg-[#0b1329] border-t-2 border-[#1e293b]">
                  <tr className="font-bold text-white">
                    <td colSpan={4} className="py-3 px-4 text-xs font-black uppercase tracking-wider text-slate-300">
                      TOTAL ENTREGAS DE LA SEMANA
                    </td>
                    <td colSpan={2} className="py-3 px-4 text-right font-mono text-xs text-slate-400">
                      Base oficina: ${sumMoney(weeklyDeliveriesOrders.filter((o) => !o.isYardSale && o.advisorRole !== 'vendedor_yarda').map((o) => o.financials?.partPrice ?? 0)).toFixed(2)} · Comisión 2%: ${managerCommission.toFixed(2)}
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-sm text-cyan-400">
                      $ {sumMoney(weeklyDeliveriesOrders.map((o) => o.financials?.partPrice ?? 0)).toFixed(2)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SUB-TAB 4: RELACIÓN GENERAL DE ENTREGAS Y GASTOS (IMAGE 4)            */}
      {/* ===================================================================== */}
      {activeTab === 'general' && (
        <div className="space-y-6">
          {/* Desglose General de Gastos Operativos y Comisiones Table Card */}
          {renderExpensesBreakdownTable(
            'Desglose General de Gastos Operativos y Comisiones',
            'Consolidado de comisión de gerencia (2%), nómina de empleados y egresos operativos.',
            <button
              onClick={handleExportPdf}
              disabled={isGeneratingPdf}
              className="bg-[#f59e0b]/15 hover:bg-[#f59e0b]/25 text-[#fbbf24] border border-[#f59e0b]/35 font-bold text-xs py-2 px-3.5 rounded-xl transition-all cursor-pointer flex items-center gap-1.5 shadow-sm disabled:opacity-50 shrink-0"
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[17px]">
                {isGeneratingPdf ? 'hourglass_top' : 'picture_as_pdf'}
              </span>
              <span>{isGeneratingPdf ? 'Generando PDF...' : 'Descargar PDF Relación'}</span>
            </button>
          )}
        </div>
      )}

      {activeTab === 'calls' && (
        <PbxCallAnalyticsPanel
          weekStartDate={financeDateKey(currentWeekRange.start) || undefined}
          weekEndDate={financeDateKey(currentWeekRange.end) || undefined}
          weekLabel={weekRangeLabel}
        />
      )}



      {/* ===================================================================== */}
      {/* MODAL 1: GESTIÓN DE EMPLEADOS Y SALARIO SEMANAL                        */}
      {/* ===================================================================== */}
      {isEmployeesModalOpen && (
        <div className="horizon-modal fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 animate-fade-in">
          <div ref={employeesModalRef} role="dialog" aria-modal="true" aria-label="Nómina y empleados de oficina" tabIndex={-1} className="bg-[#0f172a] border border-[#1e293b] rounded-2xl w-full max-w-2xl max-h-[min(94vh,700px)] shadow-2xl overflow-hidden flex flex-col outline-none">
            {/* Modal Header */}
            <div className="bg-[#111827] border-b border-[#1e293b] p-4 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2.5">
                <span aria-hidden="true" className="material-symbols-outlined text-[#38bdf8] text-[24px]">group</span>
                <div>
                  <h3 className="font-bold text-sm sm:text-base text-white">Nómina y Empleados de Oficina</h3>
                  <p className="text-[11px] text-[#94a3b8]">Gestión de personal y salarios semanales fijos</p>
                </div>
              </div>
              <button
                onClick={() => {
                  setIsEmployeesModalOpen(false);
                  setEditingEmployeeId(null);
                  setEmployeeForm({ name: '', weeklySalary: '', role: '' });
                }}
                className="text-[#94a3b8] hover:text-white p-1 cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            {/* Modal Content */}
            <div className="p-5 flex-1 min-h-0 overflow-y-auto custom-scrollbar space-y-6 text-xs">
              <div className="bg-[#031d36]/50 border border-[#38bdf8]/30 rounded-xl p-3 flex items-start gap-2.5 text-[#bae6fd]">
                <span aria-hidden="true" className="material-symbols-outlined text-[#38bdf8] text-[18px] shrink-0 mt-0.5">info</span>
                <div className="space-y-0.5 text-[11px]">
                  <p className="font-bold text-white">Nómina automatizada desde el Sistema de Usuarios</p>
                  <p className="text-[#94a3b8]">
                    Los colaboradores activos con salario asignado (Gerente, Asesor de ventas, Dispatcher, RCT, Marketing) se integran automáticamente.
                    Los empleados de la yarda están 100% excluidos de la nómina semanal de oficina.
                  </p>
                </div>
              </div>

              {/* Form to Add / Edit Employee */}
              <form onSubmit={handleSaveEmployee} className="bg-[#0b1329] border border-[#1e293b] p-4 rounded-xl space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-xs text-white uppercase tracking-wider flex items-center gap-1.5">
                    <span aria-hidden="true" className="material-symbols-outlined text-[#388bfd] text-[16px]">
                      {editingEmployeeId ? 'edit' : 'person_add'}
                    </span>
                    <span>{editingEmployeeId ? 'Editar Empleado' : 'Registrar Nuevo Empleado'}</span>
                  </h4>
                  {editingEmployeeId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingEmployeeId(null);
                        setEmployeeForm({ name: '', weeklySalary: '', role: '' });
                      }}
                      className="text-[11px] text-[#94a3b8] hover:text-white underline cursor-pointer"
                    >
                      Cancelar Edición
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-bold text-[#cbd5e1] mb-1">
                      Nombre del Empleado <span className="text-[var(--state-urgency-text)]">*</span>
                    </label>
                    <input
                      type="text"
                      placeholder="Ej. Juan, Carlos..."
                      value={employeeForm.name}
                      onChange={(e) => setEmployeeForm({ ...employeeForm, name: e.target.value })}
                      required
                      className="w-full bg-[#070c18] border border-[#1e293b] rounded-xl py-2 px-3 text-white placeholder:text-[#64748b] focus:outline-none focus:border-[#388bfd]"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-[#cbd5e1] mb-1">
                      Salario Semanal ($ USD) <span className="text-[var(--state-urgency-text)]">*</span>
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      placeholder="0.00"
                      value={employeeForm.weeklySalary}
                      onChange={(e) => setEmployeeForm({ ...employeeForm, weeklySalary: e.target.value })}
                      required
                      className="w-full bg-[#070c18] border border-[#1e293b] rounded-xl py-2 px-3 text-white font-mono placeholder:text-[#64748b] focus:outline-none focus:border-[#388bfd]"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-[#cbd5e1] mb-1">Cargo / Rol (Opcional)</label>
                    <input
                      type="text"
                      placeholder="Ej. Administración, Ventas"
                      value={employeeForm.role}
                      onChange={(e) => setEmployeeForm({ ...employeeForm, role: e.target.value })}
                      className="w-full bg-[#070c18] border border-[#1e293b] rounded-xl py-2 px-3 text-white placeholder:text-[#64748b] focus:outline-none focus:border-[#388bfd]"
                    />
                  </div>
                </div>

                <div className="flex justify-end pt-1">
                  <button
                    type="submit"
                    className="py-2 px-4 rounded-xl bg-gradient-to-r from-[#0284c7] to-[#2563eb] hover:from-[#0369a1] hover:to-[#1d4ed8] text-white font-bold text-xs cursor-pointer transition-all shadow-[0_0_12px_rgba(2,132,199,0.3)] flex items-center gap-1.5"
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[16px]">
                      {editingEmployeeId ? 'save' : 'add'}
                    </span>
                    <span>{editingEmployeeId ? 'Actualizar Empleado' : 'Agregar a la Nómina'}</span>
                  </button>
                </div>
              </form>

              {/* List of Current Employees */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-xs text-white uppercase tracking-wider">
                    Nómina Actual ({employees.length} empleados)
                  </h4>
                  <span className="font-mono text-xs font-bold text-[#34d399] bg-[#10b981]/15 px-2.5 py-0.5 rounded-lg border border-[#10b981]/30">
                    Total Nómina: ${totalPayrollFixed.toFixed(2)} USD / semana
                  </span>
                </div>

                <div className="border border-[#1e293b] rounded-xl overflow-hidden divide-y divide-[#1e293b] bg-[#0b1329]">
                  {sortedEmployees.length === 0 ? (
                    <div className="p-6 text-center text-xs text-[#94a3b8] italic">
                      No hay empleados registrados en la nómina. Agrega uno usando el formulario superior.
                    </div>
                  ) : (
                    sortedEmployees.map((emp) => (
                      <div
                        key={emp.id}
                        className={`p-3.5 flex items-center justify-between gap-3 hover:bg-[#1e293b]/40 transition-colors ${
                          editingEmployeeId === emp.id ? 'bg-[#388bfd]/10 border-l-4 border-l-[#388bfd]' : ''
                        }`}
                      >
                        <div className="flex items-center gap-3">
                          <div className="w-8 h-8 rounded-lg bg-[#388bfd]/20 border border-[#388bfd]/40 flex items-center justify-center text-[#38bdf8] font-bold text-xs shrink-0">
                            {emp.name.slice(0, 2).toUpperCase()}
                          </div>
                          <div>
                            <span className="font-bold text-white text-xs block">{emp.name}</span>
                            <span className="text-[10.5px] text-[#94a3b8] block">
                              {emp.role || 'Personal de Oficina'}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-3">
                          <div className="text-right">
                            <span className={`font-mono font-bold text-sm block ${emp.weeklySalary > 0 ? 'text-[#38bdf8]' : 'text-slate-400'}`}>
                              {emp.weeklySalary > 0 ? `$${emp.weeklySalary.toFixed(2)}` : 'Sin salario'} <span className="text-[10px] text-[#94a3b8] font-normal">/sem</span>
                            </span>
                            {emp.isAdvisor && (
                              <div className="space-y-0.5">
                                {emp.payableCommissions > 0 && (
                                  <span className="text-[9.5px] text-emerald-400 font-mono block">
                                    + ${emp.payableCommissions.toFixed(2)} comisiones acumuladas
                                  </span>
                                )}
                                <span className="text-[9px] text-cyan-400 font-mono block">
                                  {emp.currentAccruedCommissions > 0
                                    ? `Acumulado esta sem: $${emp.currentAccruedCommissions.toFixed(2)} (${emp.currentSalesCount} v.${emp.currentDeliveryCount ? ` + ${emp.currentDeliveryCount} ent.` : ''})`
                                    : '+ $5/venta (semana vencida)'}
                                </span>
                              </div>
                            )}
                          </div>

                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleEditEmployee(emp)}
                              className="p-1.5 rounded-lg bg-[#1e293b] hover:bg-[#334155] text-[#38bdf8] transition-colors cursor-pointer"
                              title="Editar"
                            >
                              <span aria-hidden="true" className="material-symbols-outlined text-[16px]">edit</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteEmployee(emp.id, emp.name)}
                              className="p-1.5 rounded-lg bg-[var(--state-urgency-tint)] hover:brightness-110 text-[var(--state-urgency-text)] transition-colors cursor-pointer"
                              title="Eliminar"
                            >
                              <span aria-hidden="true" className="material-symbols-outlined text-[16px]">delete</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="bg-[#111827] border-t border-[#1e293b] p-3.5 px-5 flex items-center justify-between shrink-0">
              <span className="text-[11px] text-[#94a3b8]">
                Los cambios se guardan automáticamente y actualizan todas las vistas contables.
              </span>
              <button
                type="button"
                onClick={() => {
                  setIsEmployeesModalOpen(false);
                  setEditingEmployeeId(null);
                  setEmployeeForm({ name: '', weeklySalary: '', role: '' });
                }}
                className="py-1.5 px-4 rounded-xl bg-[#1e293b] hover:bg-[#334155] text-white font-bold text-xs cursor-pointer transition-colors"
              >
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL 2: REGISTRAR NUEVO GASTO OPERATIVO                                */}
      {/* ===================================================================== */}
      {isNewExpenseModalOpen && (
        <div className="horizon-modal fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 animate-fade-in">
          <div ref={expenseModalRef} role="dialog" aria-modal="true" aria-label="Registrar nuevo gasto operativo" tabIndex={-1} className="bg-[#0f172a] border border-[#1e293b] rounded-2xl w-full max-w-lg max-h-[min(94vh,650px)] shadow-2xl overflow-hidden flex flex-col outline-none">
            <div className="bg-[#111827] border-b border-[#1e293b] p-4 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2.5">
                <span aria-hidden="true" className="material-symbols-outlined text-[#2563eb] text-[22px]">add_circle</span>
                <h3 className="font-bold text-sm text-white">Registrar Gasto Operativo</h3>
              </div>
              <button
                onClick={() => setIsNewExpenseModalOpen(false)}
                className="text-[#94a3b8] hover:text-white p-1 cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <form onSubmit={handleAddExpenseSubmit} className="p-5 space-y-4 text-xs flex-1 min-h-0 overflow-y-auto custom-scrollbar">
              {/* Informative notice about impact on payroll */}
              <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-3 flex items-start gap-2.5 text-amber-300">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-amber-400 shrink-0 mt-0.5">bolt</span>
                <div className="text-[11px] leading-relaxed">
                  <strong className="text-white block font-semibold mb-0.5">Anexo al Recibo de Nómina Semanal:</strong>
                  Cualquier gasto registrado con fecha de la semana ({weekRangeLabel}) se sumará automáticamente a la liquidación de nómina de la semana actual y al total a pagar en el PDF oficial.
                </div>
              </div>

              <div>
                <label className="block font-bold text-[#cbd5e1] mb-1">
                  Descripción del Egreso / Concepto <span className="text-[var(--state-urgency-text)]">*</span>
                </label>
                <input
                  type="text"
                  placeholder="Ej. Combustible Flete, Alquiler de Patio, etc."
                  value={newExpenseForm.description}
                  onChange={(e) =>
                    setNewExpenseForm({ ...newExpenseForm, description: e.target.value })
                  }
                  required
                  className="w-full bg-[#0b1329] border border-[#1e293b] rounded-xl py-2 px-3 text-white placeholder:text-[#64748b] focus:outline-none focus:border-[#388bfd]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-[#cbd5e1] mb-1">Categoría</label>
                  <select
                    value={newExpenseForm.category}
                    onChange={(e) =>
                      setNewExpenseForm({
                        ...newExpenseForm,
                        category: e.target.value as ExpenseItem['category'],
                      })
                    }
                    className="w-full bg-[#0b1329] border border-[#1e293b] rounded-xl py-2 px-3 text-white focus:outline-none focus:border-[#388bfd]"
                  >
                    <option value="Alquiler de Oficina / Patio">Alquiler de Oficina / Patio</option>
                    <option value="Servicios (Luz / Agua / Internet)">Servicios (Luz / Agua / Internet)</option>
                    <option value="Suministros y Papelería">Suministros y Papelería</option>
                    <option value="Mantenimiento y Limpieza">Mantenimiento y Limpieza</option>
                    <option value="Gastos Administrativos">Gastos Administrativos</option>
                    <option value="Varios">Varios</option>
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-[#cbd5e1] mb-1">
                    Monto en USD ($) <span className="text-[var(--state-urgency-text)]">*</span>
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    placeholder="0.00"
                    value={newExpenseForm.amount}
                    onChange={(e) =>
                      setNewExpenseForm({ ...newExpenseForm, amount: e.target.value })
                    }
                    required
                    className="w-full bg-[#0b1329] border border-[#1e293b] rounded-xl py-2 px-3 text-white font-mono placeholder:text-[#64748b] focus:outline-none focus:border-[#388bfd]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-bold text-[#cbd5e1] mb-1">Método de Pago</label>
                  <select
                    value={newExpenseForm.paymentMethod}
                    onChange={(e) =>
                      setNewExpenseForm({
                        ...newExpenseForm,
                        paymentMethod: e.target.value as ExpenseItem['paymentMethod'],
                      })
                    }
                    className="w-full bg-[#0b1329] border border-[#1e293b] rounded-xl py-2 px-3 text-white focus:outline-none"
                  >
                    <option value="Transferencia">Transferencia</option>
                    <option value="Zelle">Zelle</option>
                    <option value="Efectivo">Efectivo</option>
                    <option value="Tarjeta">Tarjeta</option>
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-[#cbd5e1] mb-1">Fecha</label>
                  <input
                    type="date"
                    value={newExpenseForm.date}
                    onChange={(e) =>
                      setNewExpenseForm({ ...newExpenseForm, date: e.target.value })
                    }
                    className="w-full bg-[#0b1329] border border-[#1e293b] rounded-xl py-2 px-3 text-white focus:outline-none"
                  >
                  </input>
                </div>

                <div>
                  <label className="block font-bold text-[#cbd5e1] mb-1">Nro. Recibo / Ref</label>
                  <input
                    type="text"
                    placeholder="REC-1234 (Opcional)"
                    value={newExpenseForm.receiptNr}
                    onChange={(e) =>
                      setNewExpenseForm({ ...newExpenseForm, receiptNr: e.target.value })
                    }
                    className="w-full bg-[#0b1329] border border-[#1e293b] rounded-xl py-2 px-3 text-white focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-[#1e293b]">
                <button
                  type="button"
                  onClick={() => setIsNewExpenseModalOpen(false)}
                  className="py-2 px-4 rounded-xl bg-[#1e293b] hover:bg-[#334155] text-[#cbd5e1] font-semibold cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="py-2 px-4 rounded-xl bg-gradient-to-r from-[#2563eb] to-[#1d4ed8] hover:from-[#1d4ed8] hover:to-[#1e40af] text-white font-bold cursor-pointer transition-colors shadow-[0_0_10px_rgba(37,99,235,0.3)] flex items-center gap-1.5"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[16px]">save</span>
                  <span>Guardar Gasto</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL 3: GESTIÓN DE GASTOS Y COBROS RECURRENTES                       */}
      {/* ===================================================================== */}
      {isRecurringModalOpen && (
        <div className="horizon-modal fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 animate-fade-in">
          <div ref={recurringModalRef} role="dialog" aria-modal="true" aria-label="Gastos recurrentes" tabIndex={-1} className="bg-[#0f172a] border border-[#1e293b] rounded-2xl w-full max-w-2xl max-h-[min(94vh,740px)] shadow-2xl overflow-hidden flex flex-col outline-none">
            {/* Modal Header */}
            <div className="bg-[#111827] border-b border-[#1e293b] p-4 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-[#f59e0b]/15 border border-[#f59e0b]/30 flex items-center justify-center text-[#fbbf24]">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">event_repeat</span>
                </div>
                <div>
                  <h3 className="font-bold text-sm sm:text-base text-white">Gastos y Cobros Recurrentes</h3>
                  <p className="text-[11px] text-[#94a3b8]">
                    Alquiler, servicios fijos y reglas de anticipación por fin de mes o fin de semana
                  </p>
                </div>
              </div>
              <button
                onClick={() => {
                  setIsRecurringModalOpen(false);
                  setEditingRecurringId(null);
                  setRecurringForm({
                    name: '',
                    category: 'Alquiler de Oficina / Patio',
                    amount: '',
                    frequency: 'monthly',
                    monthlyDay: '30',
                    advanceIfWeekend: true,
                    active: true,
                    notes: '',
                    paymentMethod: 'Transferencia',
                  });
                }}
                className="text-[#94a3b8] hover:text-white p-1 cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            {/* Modal Content */}
            <div className="p-5 flex-1 min-h-0 overflow-y-auto custom-scrollbar space-y-5 text-xs">
              {/* Weekly Recurring Payroll Overview Card */}
              <div className="bg-[#051326] border border-[#388bfd]/35 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-[0_0_20px_rgba(56,139,253,0.15)]">
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-xl bg-[#388bfd]/20 border border-[#388bfd]/40 flex items-center justify-center text-[#38bdf8] shrink-0">
                    <span aria-hidden="true" className="material-symbols-outlined text-[22px]">group</span>
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <strong className="text-white text-xs font-bold">Nómina de Empleados (Cobro Recurrente Semanal)</strong>
                      <span className="px-2 py-0.5 rounded-full bg-[#10b981]/20 border border-[#10b981]/40 text-[#34d399] text-[9.5px] font-mono font-bold">
                        ● TODAS LAS SEMANAS
                      </span>
                    </div>
                    <p className="text-[11px] text-[#94a3b8] mt-0.5">
                      Se anexa de forma 100% automática a cada relación semanal ({employees.length} empleados registrados, ordenados de mayor a menor salario).
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-3 shrink-0 self-end sm:self-center">
                  <div className="text-right">
                    <div className="text-[10px] text-[#94a3b8] uppercase font-mono">Total Nómina</div>
                    <div className="font-mono text-base font-black text-[#38bdf8]">${totalPayrollFixed.toFixed(2)} USD</div>
                    {totalPayableCommissions > 0 && (
                      <div className="text-[10px] text-emerald-400 font-mono">
                        Base ${totalBasePayroll.toFixed(2)} + Com. sem. previa ${totalPayableCommissions.toFixed(2)}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setIsRecurringModalOpen(false);
                      setIsEmployeesModalOpen(true);
                    }}
                    className="py-1.5 px-3 rounded-xl bg-[#388bfd]/20 hover:bg-[#388bfd]/30 text-[#38bdf8] font-bold text-xs border border-[#388bfd]/40 transition-colors cursor-pointer flex items-center gap-1"
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[15px]">manage_accounts</span>
                    <span>Gestionar Nómina</span>
                  </button>
                </div>
              </div>

              {/* Informative Rule Box */}
              <div className="bg-[#040c1c] border border-cyan-500/25 rounded-xl p-3.5 flex items-start gap-3 text-cyan-300 shadow-[inset_0_0_15px_rgba(6,182,212,0.1)]">
                <span aria-hidden="true" className="material-symbols-outlined text-[20px] text-cyan-400 shrink-0 mt-0.5">info</span>
                <div className="space-y-1 text-[11.5px] leading-relaxed">
                  <strong className="text-white block font-mono uppercase tracking-wider text-[10.5px]">
                    REGLAS FINANCIERAS AUTOMÁTICAS
                  </strong>
                  <p>
                    • <strong>Nómina de Empleados:</strong> Se anexa cada semana automáticamente como pago recurrente.<br />
                    • <strong>Gastos Mensuales (Alquiler / Servicios):</strong> Fijados para el día 30 o último día de mes. Si caen en <strong>Viernes, Sábado o Domingo</strong>, el cobro se <strong>anticipa automáticamente a la semana previa</strong>.
                  </p>
                </div>
              </div>

              {/* Form to Add / Edit Recurring Expense */}
              <form onSubmit={handleSaveRecurring} className="bg-[#0b1329] border border-[#1e293b] p-4 rounded-xl space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-xs text-white uppercase tracking-wider flex items-center gap-1.5">
                    <span aria-hidden="true" className="material-symbols-outlined text-[#fbbf24] text-[16px]">
                      {editingRecurringId ? 'edit' : 'add_circle'}
                    </span>
                    <span>{editingRecurringId ? 'Editar Gasto Recurrente' : 'Nuevo Gasto Recurrente'}</span>
                  </h4>
                  {editingRecurringId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingRecurringId(null);
                        setRecurringForm({
                          name: '',
                          category: 'Alquiler de Oficina / Patio',
                          amount: '',
                          frequency: 'monthly',
                          monthlyDay: '30',
                          advanceIfWeekend: true,
                          active: true,
                          notes: '',
                          paymentMethod: 'Transferencia',
                        });
                      }}
                      className="text-[11px] text-[#94a3b8] hover:text-white underline cursor-pointer"
                    >
                      Cancelar Edición
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-[#cbd5e1] mb-1">
                      Concepto / Nombre del Gasto <span className="text-[var(--state-urgency-text)]">*</span>
                    </label>
                    <input
                      type="text"
                      placeholder="Ej. Alquiler de Local, Internet Fibra, etc."
                      value={recurringForm.name}
                      onChange={(e) => setRecurringForm({ ...recurringForm, name: e.target.value })}
                      required
                      className="w-full bg-[#070c18] border border-[#1e293b] rounded-xl py-2 px-3 text-white placeholder:text-[#64748b] focus:outline-none focus:border-[#f59e0b]"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-[#cbd5e1] mb-1">Categoría</label>
                    <select
                      value={recurringForm.category}
                      onChange={(e) =>
                        setRecurringForm({
                          ...recurringForm,
                          category: e.target.value as RecurringExpense['category'],
                        })
                      }
                      className="w-full bg-[#070c18] border border-[#1e293b] rounded-xl py-2 px-3 text-white focus:outline-none focus:border-[#f59e0b]"
                    >
                      <option value="Nómina / Pago de Empleados">Nómina / Pago de Empleados</option>
                      <option value="Alquiler de Oficina / Patio">Alquiler de Oficina / Patio</option>
                      <option value="Servicios (Luz / Agua / Internet)">Servicios (Luz / Agua / Internet)</option>
                      <option value="Suministros y Papelería">Suministros y Papelería</option>
                      <option value="Mantenimiento y Limpieza">Mantenimiento y Limpieza</option>
                      <option value="Gastos Administrativos">Gastos Administrativos</option>
                      <option value="Varios">Varios</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-bold text-[#cbd5e1] mb-1">
                      Monto ($ USD) <span className="text-[var(--state-urgency-text)]">*</span>
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      placeholder="0.00"
                      value={recurringForm.amount}
                      onChange={(e) => setRecurringForm({ ...recurringForm, amount: e.target.value })}
                      required
                      className="w-full bg-[#070c18] border border-[#1e293b] rounded-xl py-2 px-3 text-white font-mono placeholder:text-[#64748b] focus:outline-none focus:border-[#f59e0b]"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-[#cbd5e1] mb-1">Frecuencia</label>
                    <select
                      value={recurringForm.frequency}
                      onChange={(e) =>
                        setRecurringForm({
                          ...recurringForm,
                          frequency: e.target.value as RecurringExpense['frequency'],
                        })
                      }
                      className="w-full bg-[#070c18] border border-[#1e293b] rounded-xl py-2 px-3 text-white focus:outline-none focus:border-[#f59e0b]"
                    >
                      <option value="monthly">Mensual (Día Fijo)</option>
                      <option value="weekly">Semanal (Todas las semanas)</option>
                    </select>
                  </div>

                  {recurringForm.frequency === 'monthly' ? (
                    <div>
                      <label className="block font-bold text-[#cbd5e1] mb-1">
                        Día de Pago (Mes)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={31}
                        placeholder="30"
                        value={recurringForm.monthlyDay}
                        onChange={(e) => setRecurringForm({ ...recurringForm, monthlyDay: e.target.value })}
                        className="w-full bg-[#070c18] border border-[#1e293b] rounded-xl py-2 px-3 text-white font-mono focus:outline-none focus:border-[#f59e0b]"
                      />
                    </div>
                  ) : (
                    <div>
                      <label className="block font-bold text-[#cbd5e1] mb-1">Método</label>
                      <select
                        value={recurringForm.paymentMethod}
                        onChange={(e) =>
                          setRecurringForm({
                            ...recurringForm,
                            paymentMethod: e.target.value as RecurringExpense['paymentMethod'],
                          })
                        }
                        className="w-full bg-[#070c18] border border-[#1e293b] rounded-xl py-2 px-3 text-white focus:outline-none focus:border-[#f59e0b]"
                      >
                        <option value="Transferencia">Transferencia</option>
                        <option value="Zelle">Zelle</option>
                        <option value="Efectivo">Efectivo</option>
                        <option value="Tarjeta">Tarjeta</option>
                      </select>
                    </div>
                  )}
                </div>

                {recurringForm.frequency === 'monthly' && (
                  <div className="pt-1">
                    <label className="flex items-center gap-2 text-xs text-[#cbd5e1] cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={recurringForm.advanceIfWeekend}
                        onChange={(e) => setRecurringForm({ ...recurringForm, advanceIfWeekend: e.target.checked })}
                        className="w-4 h-4 rounded bg-[#070c18] border-[#1e293b] text-[#f59e0b] focus:ring-0 cursor-pointer"
                      />
                      <span>
                        Anticipar cobro a la semana anterior si el día de pago cae en <strong>Viernes, Sábado o Domingo</strong>.
                      </span>
                    </label>
                  </div>
                )}

                <div className="flex justify-end pt-1">
                  <button
                    type="submit"
                    className="py-2 px-4 rounded-xl bg-gradient-to-r from-[#d97706] to-[#f59e0b] hover:from-[#b45309] hover:to-[#d97706] text-slate-950 font-bold text-xs cursor-pointer transition-all shadow-[0_0_12px_rgba(245,158,11,0.3)] flex items-center gap-1.5"
                  >
                    <span aria-hidden="true" className="material-symbols-outlined text-[16px]">
                      {editingRecurringId ? 'save' : 'add'}
                    </span>
                    <span>{editingRecurringId ? 'Actualizar Regla' : 'Registrar Gasto Recurrente'}</span>
                  </button>
                </div>
              </form>

              {/* List of Registered Recurring Expenses */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-xs text-white uppercase tracking-wider">
                    Gastos Recurrentes Registrados ({recurringExpenses.length})
                  </h4>
                  <span className="font-mono text-xs font-bold text-[#fbbf24] bg-[#f59e0b]/15 px-2.5 py-0.5 rounded-lg border border-[#f59e0b]/30">
                    Fijos: ${recurringExpenses.filter((r) => r.active).reduce((s, r) => s + r.amount, 0).toFixed(2)} USD
                  </span>
                </div>

                <div className="border border-[#1e293b] rounded-xl overflow-hidden divide-y divide-[#1e293b] bg-[#0b1329]">
                  {recurringExpenses.length === 0 ? (
                    <div className="p-6 text-center text-xs text-[#94a3b8] italic">
                      No hay gastos recurrentes configurados. Agrega uno usando el formulario superior.
                    </div>
                  ) : (
                    recurringExpenses.map((rec) => {
                      const isDueNow = isRecurringExpenseDueInWeek(rec, currentWeekRange);
                      const now = new Date();
                      const nextDue = getMonthlyRecurringDueWeek(
                        now.getFullYear(),
                        now.getMonth(),
                        rec.monthlyDay || 30,
                        rec.advanceIfWeekend ?? true
                      );
                      const nextStartStr = `${nextDue.start.getDate().toString().padStart(2, '0')} ${nextDue.start.toLocaleDateString('es-ES', { month: 'short' })}`;
                      const nextEndStr = `${nextDue.end.getDate().toString().padStart(2, '0')} ${nextDue.end.toLocaleDateString('es-ES', { month: 'short' })}`;

                      return (
                        <div
                          key={rec.id}
                          className={`p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-[#1e293b]/40 transition-colors ${
                            editingRecurringId === rec.id ? 'bg-[#f59e0b]/10 border-l-4 border-l-[#f59e0b]' : ''
                          }`}
                        >
                          <div className="flex items-start gap-3">
                            <div className={`w-8 h-8 rounded-lg flex items-center justify-center font-bold text-xs shrink-0 mt-0.5 ${
                              rec.active
                                ? 'bg-[#f59e0b]/20 border border-[#f59e0b]/40 text-[#fbbf24]'
                                : 'bg-[#1e293b] border border-[#334155] text-[#64748b]'
                            }`}>
                              <span aria-hidden="true" className="material-symbols-outlined text-[18px]">
                                {rec.category === 'Alquiler de Oficina / Patio' ? 'home_work' : 'event_repeat'}
                              </span>
                            </div>
                            <div>
                              <div className="flex items-center gap-2">
                                <span className={`font-bold text-xs ${rec.active ? 'text-white' : 'text-[#64748b] line-through'}`}>
                                  {rec.name}
                                </span>
                                {isDueNow && (
                                  <span className="px-2 py-0.5 rounded-full bg-[#10b981]/20 border border-[#10b981]/40 text-[#34d399] text-[9.5px] font-mono font-bold">
                                    ● APLICA ESTA SEMANA
                                  </span>
                                )}
                              </div>
                              <span className="text-[10.5px] text-[#94a3b8] block mt-0.5">
                                {rec.category} • {rec.frequency === 'monthly' ? `Día ${rec.monthlyDay || 30} de cada mes` : 'Semanal'}
                                {rec.advanceIfWeekend ? ' • Anticipar si fin de semana' : ''}
                              </span>
                              {rec.frequency === 'monthly' && (
                                <span className="text-[10px] font-mono text-[#38bdf8] block mt-0.5">
                                  📅 Imputación este mes: Semana {nextStartStr} - {nextEndStr}{' '}
                                  {nextDue.wasAdvanced ? '(Anticipado por caer fin de semana)' : ''}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center justify-between sm:justify-end gap-3 self-stretch sm:self-auto pt-2 sm:pt-0 border-t sm:border-t-0 border-[#1e293b]">
                            <span className="font-mono font-bold text-sm text-[#fbbf24]">
                              ${rec.amount.toFixed(2)}{' '}
                              <span className="text-[10px] text-[#94a3b8] font-normal">
                                {rec.frequency === 'monthly' ? '/mes' : '/sem'}
                              </span>
                            </span>

                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => handleToggleRecurringActive(rec.id)}
                                className={`px-2 py-1 rounded-lg text-[10px] font-mono font-bold transition-colors cursor-pointer ${
                                  rec.active
                                    ? 'bg-[#10b981]/15 text-[#34d399] border border-[#10b981]/30 hover:bg-[#10b981]/25'
                                    : 'bg-[#1e293b] text-[#64748b] border border-[#334155] hover:bg-[#334155]'
                                }`}
                              >
                                {rec.active ? 'Activo' : 'Pausado'}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleEditRecurring(rec)}
                                className="p-1.5 rounded-lg bg-[#1e293b] hover:bg-[#334155] text-[#38bdf8] transition-colors cursor-pointer"
                                title="Editar"
                              >
                                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">edit</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteRecurring(rec.id, rec.name)}
                                className="p-1.5 rounded-lg bg-[var(--state-urgency-tint)] hover:brightness-110 text-[var(--state-urgency-text)] transition-colors cursor-pointer"
                                title="Eliminar"
                              >
                                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">delete</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="bg-[#111827] border-t border-[#1e293b] p-3.5 px-5 flex items-center justify-between shrink-0">
              <span className="text-[11px] text-[#94a3b8]">
                Los gastos recurrentes activos se calculan e integran automáticamente en la semana correspondiente.
              </span>
              <button
                type="button"
                onClick={() => {
                  setIsRecurringModalOpen(false);
                  setEditingRecurringId(null);
                  setRecurringForm({
                    name: '',
                    category: 'Alquiler de Oficina / Patio',
                    amount: '',
                    frequency: 'monthly',
                    monthlyDay: '30',
                    advanceIfWeekend: true,
                    active: true,
                    notes: '',
                    paymentMethod: 'Transferencia',
                  });
                }}
                className="py-1.5 px-4 rounded-xl bg-[#1e293b] hover:bg-[#334155] text-white font-bold text-xs cursor-pointer transition-colors"
              >
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Inspector: Detalle de Órdenes Comisionables del Asesor */}
      {selectedAdvisorDetails && (
        <div className="horizon-modal fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-fade-in">
          <div
            ref={advisorModalRef}
            className="bg-[#0f172a] border border-[#1e293b] rounded-2xl w-full max-w-2xl max-h-[85vh] flex flex-col shadow-2xl overflow-hidden"
          >
            <div className="p-5 bg-[#111827] border-b border-[#1e293b] flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 font-bold text-base">
                  {selectedAdvisorDetails.name.charAt(0).toUpperCase()}
                </div>
                <div>
                  <h3 className="font-bold text-base text-white">
                    Órdenes Comisionables: {selectedAdvisorDetails.name}
                  </h3>
                  <p className="text-xs text-[#94a3b8] mt-0.5">
                    Comisiones pagables: <strong className="text-emerald-400 font-mono">${selectedAdvisorDetails.settlement.payableCommissions.toFixed(2)}</strong> · Base protegida: ${selectedAdvisorDetails.weeklySalary.toFixed(2)} · Modo: {payrollMode === 'official' ? 'Oficial' : 'Adelanto'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedAdvisorDetails(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto custom-scrollbar flex-1">
              {/* Sales (Downpayments) */}
              <div>
                <h4 className="text-xs font-bold uppercase tracking-wider text-emerald-400 flex items-center gap-1.5 mb-2.5">
                  <span aria-hidden="true" className="material-symbols-outlined text-[16px]">point_of_sale</span>
                  <span>Ventas Cerradas con Downpayment ($5.00 c/u) · {advisorCommissionOrders.sales.length} órdenes</span>
                </h4>
                {advisorCommissionOrders.sales.length === 0 ? (
                  <p className="text-xs text-slate-500 italic p-3 bg-slate-900/50 rounded-xl">No hay ventas registradas en esta semana para este asesor.</p>
                ) : (
                  <div className="space-y-2">
                    {advisorCommissionOrders.sales.map((order) => (
                      <div key={order.id} className="p-3 rounded-xl bg-[#1e293b]/50 border border-[#334155]/60 flex items-center justify-between text-xs">
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-bold text-white">{order.code}</span>
                            <span className="text-[#94a3b8]">· {order.customer?.name}</span>
                          </div>
                          <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                            {order.vehicle?.year} {order.vehicle?.make} {order.vehicle?.model} · {order.mainPart} (${order.financials?.total || order.financials?.partPrice})
                          </p>
                        </div>
                        <span className="font-mono font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/25 px-2 py-1 rounded-lg shrink-0">
                          +$5.00 USD
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Deliveries */}
              <div className="pt-2 border-t border-[#1e293b]">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 mb-2.5">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-cyan-400 flex items-center gap-1.5">
                    <span aria-hidden="true" className="material-symbols-outlined text-[16px]">local_shipping</span>
                    <span>Entregas de la Semana ($2.00 c/u) · {advisorCommissionOrders.deliveries.length} órdenes</span>
                  </h4>
                  <span className="text-[10px] text-amber-300 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded-full font-medium inline-block w-fit">
                    Paga el Supervisor (no facturado a administración)
                  </span>
                </div>
                {advisorCommissionOrders.deliveries.length === 0 ? (
                  <p className="text-xs text-slate-500 italic p-3 bg-slate-900/50 rounded-xl">No hay órdenes vendidas y entregadas en la misma semana para este asesor.</p>
                ) : (
                  <div className="space-y-2">
                    {advisorCommissionOrders.deliveries.map((order) => (
                      <div key={order.id} className="p-3 rounded-xl bg-[#1e293b]/50 border border-[#334155]/60 flex items-center justify-between text-xs">
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-bold text-white">{order.code}</span>
                            <span className="text-[#94a3b8]">· {order.customer?.name}</span>
                          </div>
                          <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                            Entregado: {order.deliveredAt ? new Date(order.deliveredAt).toLocaleDateString('es-ES') : '—'} · {order.mainPart}
                          </p>
                        </div>
                        <span className="font-mono font-bold text-cyan-400 bg-cyan-500/10 border border-cyan-500/25 px-2 py-1 rounded-lg shrink-0">
                          +$2.00 (Supervisor)
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="p-4 bg-[#111827] border-t border-[#1e293b] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-slate-400 space-y-1">
                <div>
                  Total a transferir: <strong className="text-white font-mono text-sm">${selectedAdvisorDetails.settlement.netPayout.toFixed(2)}</strong>
                </div>
                <div className="text-[11px] flex flex-wrap gap-x-2 gap-y-0.5">
                  <span>Base ${selectedAdvisorDetails.settlement.weeklySalary.toFixed(2)}</span>
                  <span>+ Com. pagables ${selectedAdvisorDetails.settlement.payableCommissions.toFixed(2)}</span>
                  {Math.abs(selectedAdvisorDetails.settlement.adjustmentsNet) > 0.004 && (
                    <span className={selectedAdvisorDetails.settlement.adjustmentsNet > 0 ? 'text-sky-300' : 'text-rose-300'}>
                      {selectedAdvisorDetails.settlement.adjustmentsNet > 0 ? '+' : '−'} ajustes ${Math.abs(selectedAdvisorDetails.settlement.adjustmentsNet).toFixed(2)}
                    </span>
                  )}
                  {selectedAdvisorDetails.settlement.appliedDeduction > 0.004 && (
                    <span className="text-rose-300">− aplicado ${selectedAdvisorDetails.settlement.appliedDeduction.toFixed(2)}</span>
                  )}
                  {selectedAdvisorDetails.settlement.netCommissions > 0.004 && (
                    <span className="text-emerald-400">= comisiones netas ${selectedAdvisorDetails.settlement.netCommissions.toFixed(2)}</span>
                  )}
                  {selectedAdvisorDetails.settlement.nextCarryoverDebt > 0.004 && (
                    <span className="text-amber-300">arrastre próximo ${selectedAdvisorDetails.settlement.nextCarryoverDebt.toFixed(2)}</span>
                  )}
                  {selectedAdvisorDetails.supervisorPaidDeliveryCommissions > 0.004 && (
                    <span className="text-cyan-300">entregas supervisor ${selectedAdvisorDetails.supervisorPaidDeliveryCommissions.toFixed(2)}</span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedAdvisorDetails(null)}
                className="px-4 py-2 rounded-xl bg-[#1e293b] hover:bg-[#334155] text-white font-bold text-xs transition-colors cursor-pointer shrink-0"
              >
                Cerrar
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
