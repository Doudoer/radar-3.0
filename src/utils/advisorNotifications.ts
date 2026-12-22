import type { Order, PendingFollowupItem } from '../types';
import type { ActiveIncomingCall } from '../hooks/useIncomingCalls';
import { isAllowedTodayTask, type WorkflowTask } from './orderWorkflow';
import { formatYardReadyElapsed, isYardReadyUrgent, yardReadyAgeMinutes } from './yardAlerts';

export type AdvisorNotificationCategory = 'yarda' | 'reclamo' | 'seguimiento' | 'llamada' | 'nomina';

export interface AdvisorNotificationItem {
  id: string;
  category: AdvisorNotificationCategory;
  categoryLabel: string;
  icon: string;
  title: string;
  subtitle: string;
  detail?: string;
  meta?: string;
  urgent: boolean;
  actionLabel: string;
  actionIcon: string;
  onAction: () => void;
  secondaryLabel?: string;
  secondaryIcon?: string;
  onSecondaryAction?: () => void;
  dismissLabel?: string;
  onDismiss?: () => void;
}

export interface PayrollNotificationAppeal {
  id: number;
  status: string;
  resolutionNote?: string | null;
  resolutionAction?: string | null;
  creditAdjustmentId?: number | null;
  deadlineAt?: string | null;
  createdAt?: string | null;
  resolvedAt?: string | null;
}

export interface PayrollNotificationRecord {
  kind: 'penalty' | 'fault';
  id: number;
  stage: 'open' | 'appeal_pending' | 'appeal_resolved';
  amount: number;
  units?: number;
  points?: number;
  source?: string;
  faultType?: string;
  orderCode?: string | null;
  periodEnd?: string | null;
  deadlineAt?: string | null;
  createdAt?: string | null;
  appeal?: PayrollNotificationAppeal | null;
}

export interface BuildAdvisorNotificationsInput {
  now: number;
  yardReadyAlerts: Order[];
  claimReadyAlerts: Order[];
  workflowTasks: WorkflowTask[];
  legacyFollowups: PendingFollowupItem[];
  incomingCalls: ActiveIncomingCall[];
  payrollNotifications?: PayrollNotificationRecord[];
  onOpenOrder: (orderId: string) => void;
  onOpenYardReadyWorkflow: (orderId: string) => void;
  onOpenClaims: (orderId?: string) => void;
  onOpenWorkflowTask: (task: WorkflowTask) => void;
  onOpenOrderConversation?: (orderId: string) => void;
  onOpenCallLog?: () => void;
  onDismissCall?: (uniqueid: string) => void;
  onOpenProfile?: () => void;
}

const PAYROLL_SOURCE_LABELS: Record<string, string> = {
  post_delivery: 'Seguimiento post-entrega',
  ready_piece: 'Pieza lista sin notificar',
  ack_notification: 'Acuse de notificación',
  claim: 'Reclamo',
  call_missed: 'Llamada perdida',
  call_rejected: 'Llamada rechazada',
};

const formatPayrollMoney = (amount: number) => `$${Number(amount || 0).toFixed(2)}`;

const formatPayrollDateTime = (value?: string | null) => {
  if (!value) return '';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return '';
  return new Intl.DateTimeFormat('es-HN', {
    timeZone: 'America/Tegucigalpa',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
};

const customerNameFor = (order: Order) => order.customer?.name?.trim() || 'Cliente sin nombre';

const formatDueDate = (value?: string) => {
  if (!value) return '';
  const parsed = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return value;
  return new Intl.DateTimeFormat('es-MX', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(parsed);
};

const taskCopy = (task: WorkflowTask) => {
  const isRefund = task.order.status === 'solicitud_reembolso';
  if (task.task === 'incident') {
    return {
      category: 'reclamo' as const,
      categoryLabel: isRefund ? 'Reembolso' : 'Reclamo',
      icon: 'report_problem',
      actionLabel: isRefund ? 'Gestionar reembolso' : 'Gestionar reclamo',
      actionIcon: 'fact_check',
    };
  }
  if (task.task.startsWith('post_')) {
    return {
      category: 'seguimiento' as const,
      categoryLabel: 'Post-entrega',
      icon: 'support_agent',
      actionLabel: 'Registrar seguimiento',
      actionIcon: 'edit_note',
    };
  }
  if (task.task === 'prepare') {
    return {
      category: 'seguimiento' as const,
      categoryLabel: 'Preparación',
      icon: 'event_available',
      actionLabel: 'Abrir tarea',
      actionIcon: 'task_alt',
    };
  }
  if (task.task === 'delivery') {
    return {
      category: 'seguimiento' as const,
      categoryLabel: 'Entrega',
      icon: 'local_shipping',
      actionLabel: 'Abrir tarea',
      actionIcon: 'task_alt',
    };
  }
  return {
    category: 'seguimiento' as const,
    categoryLabel: 'Flujo operativo',
    icon: 'task_alt',
    actionLabel: 'Abrir tarea',
    actionIcon: 'task_alt',
  };
};

export const buildAdvisorNotifications = (input: BuildAdvisorNotificationsInput): AdvisorNotificationItem[] => {
  const items: AdvisorNotificationItem[] = [];

  for (const call of input.incomingCalls) {
    const startedMs = Date.parse(call.startedAt);
    const elapsed = Number.isFinite(startedMs) ? Math.max(0, Math.floor((input.now - startedMs) / 1000)) : 0;
    const callKind = call.direction === 'outbound' ? 'Llamada saliente' : call.direction === 'internal' ? 'Llamada interna' : 'Llamada entrante';
    const channelLabel = call.queueName ? `Cola ${call.queueName}` : call.destination ? `Ext. ${call.destination}` : '';
    const subtitle = [
      call.callerNumber,
      channelLabel,
      call.orderCode ? `Orden #${call.orderCode}` : '',
    ].filter(Boolean).join(' · ');

    const detailParts: string[] = [];
    if (call.context?.openClaim) {
      detailParts.push(
        `Reclamo abierto ${call.context.openClaim.id} · ${call.context.openClaim.status} · ${call.context.openClaim.assignedTo || 'Sin asignar'}`
      );
    } else if (call.context?.promisedDelivery && call.context.promisedDelivery.state !== 'none') {
      detailParts.push(call.context.promisedDelivery.label);
    }
    if (call.context?.lastConversation?.note) {
      detailParts.push(`Última nota (${call.context.lastConversation.author}): ${call.context.lastConversation.note}`);
    }

    const orderId = call.orderId;
    const action = orderId
      ? {
          actionLabel: `Ver orden${call.orderCode ? ` ${call.orderCode}` : ''}`,
          actionIcon: 'visibility',
          onAction: () => input.onOpenOrder(orderId),
        }
      : {
          actionLabel: 'Ver registro',
          actionIcon: 'history',
          onAction: () => input.onOpenCallLog?.(),
        };

    items.push({
      id: `call-${call.uniqueid}`,
      category: 'llamada',
      categoryLabel: 'Llamada',
      icon: 'call',
      title: `${callKind} · ${call.clientName || call.callerName || call.callerNumber}`,
      subtitle,
      detail: detailParts.join(' · ') || undefined,
      meta: `${callKind} · ${elapsed}s${call.ivrLanguage ? ` · ${call.ivrLanguage}` : ''}`,
      urgent: call.status === 'ringing',
      ...action,
      secondaryLabel: orderId && input.onOpenOrderConversation ? 'Documentar conversación' : undefined,
      secondaryIcon: orderId && input.onOpenOrderConversation ? 'note_add' : undefined,
      onSecondaryAction: orderId && input.onOpenOrderConversation ? () => input.onOpenOrderConversation?.(orderId) : undefined,
      dismissLabel: input.onDismissCall ? 'Ocultar alerta' : undefined,
      onDismiss: input.onDismissCall ? () => input.onDismissCall?.(call.uniqueid) : undefined,
    });
  }

  for (const order of input.yardReadyAlerts) {
    const minutes = yardReadyAgeMinutes(order, input.now);
    const dispatchTarget = order.deliveryType === 'envio_domicilio' ? 'Despacho' : 'Retiro';
    items.push({
      id: `yard-${order.id}`,
      category: 'yarda',
      categoryLabel: 'Yarda',
      icon: 'campaign',
      title: `Pieza lista en yarda · #${order.code}`,
      subtitle: `${customerNameFor(order)} · Lista para ${dispatchTarget}`,
      meta: `Lista ${formatYardReadyElapsed(minutes)}`,
      urgent: isYardReadyUrgent(minutes),
      actionLabel: 'Notificar cliente',
      actionIcon: 'notifications_active',
      onAction: () => input.onOpenYardReadyWorkflow(order.id),
      secondaryLabel: 'Ver orden',
      secondaryIcon: 'visibility',
      onSecondaryAction: () => input.onOpenOrder(order.id),
    });
  }

  for (const order of input.claimReadyAlerts) {
    const minutes = yardReadyAgeMinutes({ yardPieceReadyAt: order.claimPieceReadyAt }, input.now);
    items.push({
      id: `claim-${order.id}`,
      category: 'reclamo',
      categoryLabel: 'Reclamo',
      icon: 'build_circle',
      title: `Repuesto de reclamo listo en yarda · #${order.code}`,
      subtitle: `${customerNameFor(order)} · Pendiente de atender`,
      meta: `Lista ${formatYardReadyElapsed(minutes)}`,
      urgent: isYardReadyUrgent(minutes),
      actionLabel: 'Atender reclamo',
      actionIcon: 'fact_check',
      onAction: () => input.onOpenClaims(order.id),
      secondaryLabel: 'Ver orden',
      secondaryIcon: 'visibility',
      onSecondaryAction: () => input.onOpenOrder(order.id),
    });
  }

  const coveredOrderIds = new Set<string>([
    ...input.yardReadyAlerts.map((order) => order.id),
    ...input.claimReadyAlerts.map((order) => order.id),
  ]);

  const actionableTasks = input.workflowTasks
    .filter((task) =>
      isAllowedTodayTask(task)
      && (task.bucket === 'overdue' || task.bucket === 'today' || task.escalated)
      && !coveredOrderIds.has(task.order.id)
    )
    .sort((a, b) => {
      const rank = (task: WorkflowTask) => (task.bucket === 'overdue' || task.overdue ? 0 : task.bucket === 'today' ? 1 : 2);
      return rank(a) - rank(b) || (b.daysOverdue || 0) - (a.daysOverdue || 0);
    });

  for (const task of actionableTasks) {
    coveredOrderIds.add(task.order.id);
    const copy = taskCopy(task);
    const urgencyLabel = task.bucket === 'overdue' || task.overdue
      ? (task.daysOverdue ? `Vencida hace ${task.daysOverdue} ${task.daysOverdue === 1 ? 'día' : 'días'}` : 'Vencida')
      : task.bucket === 'today'
        ? 'Para hoy'
        : 'Pendiente';
    items.push({
      id: `task-${task.order.id}-${task.task}`,
      category: copy.category,
      categoryLabel: copy.categoryLabel,
      icon: copy.icon,
      title: `${task.title} · #${task.order.code}`,
      subtitle: `${task.order.customerName || 'Cliente sin nombre'} · ${task.order.advisor || 'Sin asesor'}`,
      detail: task.nextAction || task.requirement || undefined,
      meta: `${urgencyLabel}${task.escalated ? ' · Escalada' : ''} · Vence ${formatDueDate(task.dueDate)}`,
      urgent: false,
      actionLabel: copy.actionLabel,
      actionIcon: copy.actionIcon,
      onAction: () => input.onOpenWorkflowTask(task),
      secondaryLabel: 'Ver orden',
      secondaryIcon: 'visibility',
      onSecondaryAction: () => input.onOpenOrder(task.order.id),
    });
  }

  for (const item of input.legacyFollowups) {
    if (item.urgency === 'proxima' || coveredOrderIds.has(item.orderId)) continue;
    coveredOrderIds.add(item.orderId);
    items.push({
      id: `followup-${item.orderId}`,
      category: 'seguimiento',
      categoryLabel: 'Seguimiento',
      icon: 'phone_in_talk',
      title: `${item.milestoneLabel || 'Seguimiento'} · #${item.orderCode}`,
      subtitle: `${item.customerName || 'Cliente sin nombre'} · ${item.advisor || 'Sin asesor'}`,
      detail: item.lastFollowup?.notes || undefined,
      meta: `${item.urgency === 'atrasada' ? 'Atrasada' : 'Vence hoy'} · Día ${item.daysSinceDelivery}`,
      urgent: item.urgency === 'atrasada',
      actionLabel: 'Abrir orden',
      actionIcon: 'visibility',
      onAction: () => input.onOpenOrder(item.orderId),
    });
  }

  for (const record of input.payrollNotifications || []) {
    const amountLabel = formatPayrollMoney(record.amount);
    const isPenalty = record.kind === 'penalty';
    const sourceLabel = isPenalty
      ? (PAYROLL_SOURCE_LABELS[record.source || ''] || 'Amonestación automática')
      : (record.faultType || 'Falta manual');
    const subtitle = isPenalty
      ? `${sourceLabel}${record.orderCode ? ` · #${record.orderCode}` : ''}`
      : `${sourceLabel}${record.points ? ` · ${record.points} pts` : ''}`;
    const appeal = record.appeal;
    const deadlineLabel = formatPayrollDateTime(record.deadlineAt);
    const action = {
      actionLabel: 'Abrir mi perfil',
      actionIcon: 'badge',
      onAction: () => input.onOpenProfile?.(),
    };

    if (record.stage === 'open') {
      const deadlineMs = record.deadlineAt ? Date.parse(record.deadlineAt) : NaN;
      const urgent = Number.isFinite(deadlineMs) && deadlineMs > input.now && deadlineMs - input.now <= 48 * 60 * 60 * 1000;
      items.push({
        id: `payroll-${record.kind}-${record.id}-open`,
        category: 'nomina',
        categoryLabel: 'Nómina',
        icon: isPenalty ? 'receipt_long' : 'assignment_late',
        title: isPenalty
          ? `Amonestación pendiente de apelar · ${amountLabel}`
          : `Falta manual registrada · ${amountLabel}`,
        subtitle,
        detail: deadlineLabel
          ? `Puedes enviar una apelación hasta el ${deadlineLabel}.`
          : 'Revisa el detalle y el plazo en tu perfil.',
        meta: deadlineLabel ? `Apelar antes del ${deadlineLabel}` : 'Cargo activo',
        urgent,
        ...action,
      });
      continue;
    }

    if (record.stage === 'appeal_pending') {
      items.push({
        id: `payroll-${record.kind}-${record.id}-pending`,
        category: 'nomina',
        categoryLabel: 'Nómina',
        icon: 'hourglass_top',
        title: isPenalty
          ? `Apelación de amonestación en revisión · ${amountLabel}`
          : `Apelación de falta en revisión · ${amountLabel}`,
        subtitle,
        detail: 'El descuento queda en pausa cautelar hasta que administración resuelva.',
        meta: `Enviada ${formatPayrollDateTime(appeal?.createdAt || record.createdAt)}`.trim(),
        urgent: false,
        ...action,
      });
      continue;
    }

    const approved = appeal?.status === 'approved' || appeal?.status === 'aceptada';
    const creditCreated = appeal?.resolutionAction === 'credit_created';
    items.push({
      id: `payroll-${record.kind}-${record.id}-resolved`,
      category: 'nomina',
      categoryLabel: 'Nómina',
      icon: approved ? 'check_circle' : 'cancel',
      title: approved
        ? (creditCreated
          ? `Apelación aprobada · crédito para el próximo corte · ${amountLabel}`
          : `Apelación aprobada · ${isPenalty ? 'cargo exonerado' : 'falta anulada'} · ${amountLabel}`)
        : `Apelación rechazada · ${isPenalty ? 'cargo se mantiene' : 'falta se mantiene'} · ${amountLabel}`,
      subtitle,
      detail: appeal?.resolutionNote || undefined,
      meta: `Resuelta ${formatPayrollDateTime(appeal?.resolvedAt)}`.trim(),
      urgent: false,
      ...action,
    });
  }

  return items;
};
