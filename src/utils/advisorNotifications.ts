import type { Order, PendingFollowupItem } from '../types';
import type { ActiveIncomingCall } from '../hooks/useIncomingCalls';
import { isAllowedTodayTask, type WorkflowTask } from './orderWorkflow';
import { formatYardReadyElapsed, isYardReadyUrgent, yardReadyAgeMinutes } from './yardAlerts';

export type AdvisorNotificationCategory = 'yarda' | 'reclamo' | 'seguimiento' | 'llamada';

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

export interface BuildAdvisorNotificationsInput {
  now: number;
  yardReadyAlerts: Order[];
  claimReadyAlerts: Order[];
  workflowTasks: WorkflowTask[];
  legacyFollowups: PendingFollowupItem[];
  incomingCalls: ActiveIncomingCall[];
  onOpenOrder: (orderId: string) => void;
  onOpenYardReadyWorkflow: (orderId: string) => void;
  onOpenClaims: (orderId?: string) => void;
  onOpenWorkflowTask: (task: WorkflowTask) => void;
  onOpenOrderConversation?: (orderId: string) => void;
  onOpenCallLog?: () => void;
  onDismissCall?: (uniqueid: string) => void;
}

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

  return items;
};
