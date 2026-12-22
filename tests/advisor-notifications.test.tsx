import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { NotificationCenter, NotificationPanel } from '../src/components/NotificationCenter';
import { buildAdvisorNotifications, type PayrollNotificationRecord } from '../src/utils/advisorNotifications';
import type { ActiveIncomingCall } from '../src/hooks/useIncomingCalls';
import type { WorkflowTask } from '../src/utils/orderWorkflow';
import type { Order, PendingFollowupItem } from '../src/types';

const now = Date.parse('2026-12-21T18:00:00.000Z');

const order = (overrides: Partial<Order> = {}) => ({
  id: 'ORD-1',
  code: 'ORD-1',
  status: 'pagado',
  customer: { name: 'Ana Torres' },
  deliveryType: 'retiro',
  yardPieceReady: true,
  yardPieceReadyAt: '2026-12-21T17:40:00.000Z',
  ...overrides,
} as Order);

const task = (overrides: Partial<WorkflowTask> = {}) => ({
  task: 'post_3',
  title: 'Seguimiento día 3',
  requirement: 'Llamar al cliente para confirmar instalación.',
  nextAction: 'Registrar resultado de la llamada.',
  dueDate: '2026-12-21',
  objectiveDueDate: '2026-12-21',
  bucket: 'today',
  overdue: false,
  escalated: false,
  regularization: false,
  needsIncident: false,
  blockedBy: null,
  order: {
    id: 'ORD-T',
    code: 'ORD-T',
    status: 'entregado',
    advisor: 'Luis Pérez',
    customerName: 'Carlos Díaz',
    version: 1,
    userId: 5,
    createdAt: '2026-12-18T15:00:00.000Z',
    deliveredAt: '2026-12-18T16:00:00.000Z',
    scheduledPickupAt: null,
    total: 100,
    paid: 100,
  },
  ...overrides,
} as WorkflowTask);

const legacyItem = (overrides: Partial<PendingFollowupItem> = {}) => ({
  orderId: 'ORD-L',
  orderCode: 'ORD-L',
  advisor: 'María Gómez',
  customerName: 'Rosa Ruiz',
  customerPhone: '555-0100',
  vehicle: '2010 Toyota Corolla',
  mainPart: 'Motor',
  deliveredAt: '2026-11-20T16:00:00.000Z',
  daysSinceDelivery: 30,
  currentMilestone: 'dia_14',
  milestoneLabel: 'Seguimiento día 14',
  urgency: 'atrasada',
  totalCalls: 1,
  lastFollowup: null,
  ...overrides,
} as PendingFollowupItem);

const activeCall = (overrides: Partial<ActiveIncomingCall> = {}) => ({
  id: 1,
  uniqueid: 'pbx-123',
  direction: 'inbound',
  status: 'ringing',
  callerNumber: '+584127307933',
  callerName: 'Cliente Llamada',
  destination: '501',
  queueName: 'Ventas',
  clientId: 8,
  clientName: 'Pedro López',
  orderId: 'ORD-CALL',
  orderCode: 'ORD-CALL',
  startedAt: '2026-12-21T17:59:30.000Z',
  context: {
    orderId: 'ORD-CALL',
    orderCode: 'ORD-CALL',
    orderStatus: 'pagado',
    promisedDelivery: { state: 'overdue', label: 'Entrega prometida vencida el 2026-12-20' },
    openClaim: null,
    lastConversation: { channel: 'llamada', note: 'Cliente consultó por retiro.', author: 'Luis Pérez', createdAt: '2026-12-20T15:00:00.000Z' },
  },
  ...overrides,
} as ActiveIncomingCall);

describe('buildAdvisorNotifications', () => {
  it('lists every alert independently with its own navigation action', () => {
    const onOpenOrder = vi.fn();
    const onOpenYardReadyWorkflow = vi.fn();
    const onOpenClaims = vi.fn();
    const onOpenWorkflowTask = vi.fn();
    const onOpenOrderConversation = vi.fn();
    const onOpenCallLog = vi.fn();
    const onDismissCall = vi.fn();

    const items = buildAdvisorNotifications({
      now,
      yardReadyAlerts: [order({ id: 'ORD-Y', code: 'ORD-Y' })],
      claimReadyAlerts: [order({ id: 'ORD-C', code: 'ORD-C', status: 'reclamo', claimPieceReady: true, claimPieceReadyAt: '2026-12-21T17:50:00.000Z' })],
      workflowTasks: [
        task(),
        task({
          task: 'incident',
          title: 'Dar seguimiento a la incidencia',
          order: { ...task().order, id: 'ORD-R', code: 'ORD-R', status: 'solicitud_reembolso' },
        }),
        task({
          task: 'incident',
          title: 'Reclamo sin pieza lista',
          order: { ...task().order, id: 'ORD-R2', code: 'ORD-R2', status: 'reclamo' },
        }),
      ],
      legacyFollowups: [legacyItem()],
      incomingCalls: [activeCall()],
      onOpenOrder,
      onOpenYardReadyWorkflow,
      onOpenClaims,
      onOpenWorkflowTask,
      onOpenOrderConversation,
      onOpenCallLog,
      onDismissCall,
    });

    expect(items.map((item) => item.id)).toEqual([
      'call-pbx-123',
      'yard-ORD-Y',
      'claim-ORD-C',
      'task-ORD-T-post_3',
      'task-ORD-R-incident',
      'task-ORD-R2-incident',
      'followup-ORD-L',
    ]);

    const byId = (id: string) => items.find((item) => item.id === id)!;

    const call = byId('call-pbx-123');
    expect(call.urgent).toBe(true);
    expect(call.title).toContain('Llamada entrante');
    expect(call.subtitle).toContain('Cola Ventas');
    expect(call.detail).toContain('Última nota');
    call.onAction();
    expect(onOpenOrder).toHaveBeenLastCalledWith('ORD-CALL');
    call.onSecondaryAction?.();
    expect(onOpenOrderConversation).toHaveBeenLastCalledWith('ORD-CALL');
    call.onDismiss?.();
    expect(onDismissCall).toHaveBeenLastCalledWith('pbx-123');

    const yard = byId('yard-ORD-Y');
    expect(yard.urgent).toBe(true);
    expect(yard.meta).toContain('hace 20 min');
    yard.onAction();
    expect(onOpenYardReadyWorkflow).toHaveBeenLastCalledWith('ORD-Y');
    yard.onSecondaryAction?.();
    expect(onOpenOrder).toHaveBeenLastCalledWith('ORD-Y');

    const claim = byId('claim-ORD-C');
    expect(claim.meta).toContain('hace 10 min');
    claim.onAction();
    expect(onOpenClaims).toHaveBeenLastCalledWith('ORD-C');

    const followupTask = byId('task-ORD-T-post_3');
    expect(followupTask.category).toBe('seguimiento');
    expect(followupTask.title).toContain('#ORD-T');
    followupTask.onAction();
    expect(onOpenWorkflowTask).toHaveBeenCalledWith(expect.objectContaining({ task: 'post_3' }));

    const incidentRefund = byId('task-ORD-R-incident');
    expect(incidentRefund.categoryLabel).toBe('Reembolso');
    expect(incidentRefund.actionLabel).toBe('Gestionar reembolso');
    incidentRefund.onAction();
    expect(onOpenWorkflowTask).toHaveBeenLastCalledWith(expect.objectContaining({ task: 'incident' }));

    const claimNoPiece = byId('task-ORD-R2-incident');
    expect(claimNoPiece.categoryLabel).toBe('Reclamo');
    expect(claimNoPiece.actionLabel).toBe('Gestionar reclamo');

    const legacy = byId('followup-ORD-L');
    expect(legacy.urgent).toBe(true);
    legacy.onAction();
    expect(onOpenOrder).toHaveBeenLastCalledWith('ORD-L');

    expect(onOpenCallLog).not.toHaveBeenCalled();
  });

  it('omits upcoming legacy items, duplicates, and tasks that are not actionable today', () => {
    const items = buildAdvisorNotifications({
      now,
      yardReadyAlerts: [order({ id: 'ORD-Y', code: 'ORD-Y' })],
      claimReadyAlerts: [order({ id: 'ORD-C', code: 'ORD-C', status: 'reclamo', claimPieceReady: true, claimPieceReadyAt: '2026-12-21T17:50:00.000Z' })],
      workflowTasks: [
        task({
          task: 'prepare',
          title: 'Pieza lista en patio',
          order: { ...task().order, id: 'ORD-Y', code: 'ORD-Y', yardPieceReady: true },
        }),
        task({
          task: 'incident',
          order: { ...task().order, id: 'ORD-C', code: 'ORD-C', status: 'reclamo' },
        }),
        task({
          task: 'quote',
          title: 'Cotización',
          order: { ...task().order, id: 'ORD-Q', code: 'ORD-Q', status: 'cotizacion' },
        }),
        task({
          task: 'post_7',
          bucket: 'upcoming',
          overdue: false,
          escalated: false,
          order: { ...task().order, id: 'ORD-U', code: 'ORD-U' },
        }),
        task({
          task: 'post_3',
          bucket: 'waiting',
          order: { ...task().order, id: 'ORD-W', code: 'ORD-W' },
        }),
        task({
          task: 'post_14',
          bucket: 'blocked',
          order: { ...task().order, id: 'ORD-B', code: 'ORD-B' },
        }),
      ],
      legacyFollowups: [
        legacyItem({ orderId: 'ORD-Y', orderCode: 'ORD-Y' }),
        legacyItem({ orderId: 'ORD-P', orderCode: 'ORD-P', urgency: 'proxima' }),
      ],
      incomingCalls: [],
      onOpenOrder: vi.fn(),
      onOpenYardReadyWorkflow: vi.fn(),
      onOpenClaims: vi.fn(),
      onOpenWorkflowTask: vi.fn(),
    });

    expect(items.map((item) => item.id)).toEqual(['yard-ORD-Y', 'claim-ORD-C']);
  });
});

describe('payroll notifications', () => {
  const records: PayrollNotificationRecord[] = [
    {
      kind: 'penalty',
      id: 10,
      stage: 'open',
      amount: 10,
      units: 2,
      source: 'post_delivery',
      orderCode: 'ORD-10',
      deadlineAt: '2026-12-23T00:00:00.000Z',
    },
    {
      kind: 'fault',
      id: 20,
      stage: 'appeal_pending',
      amount: 25,
      points: 5,
      faultType: 'Retardo',
      createdAt: '2026-12-21T15:00:00.000Z',
      appeal: { id: 3, status: 'pendiente', createdAt: '2026-12-21T16:00:00.000Z' },
    },
    {
      kind: 'penalty',
      id: 30,
      stage: 'appeal_resolved',
      amount: 12.5,
      source: 'claim',
      appeal: {
        id: 4,
        status: 'approved',
        resolutionAction: 'credit_created',
        resolutionNote: 'Evidencia válida.',
        resolvedAt: '2026-12-21T12:00:00.000Z',
      },
    },
  ];

  it('builds open, pending and resolved payroll alerts with profile action', () => {
    const onOpenProfile = vi.fn();
    const items = buildAdvisorNotifications({
      now,
      yardReadyAlerts: [],
      claimReadyAlerts: [],
      workflowTasks: [],
      legacyFollowups: [],
      incomingCalls: [],
      payrollNotifications: records,
      onOpenOrder: vi.fn(),
      onOpenYardReadyWorkflow: vi.fn(),
      onOpenClaims: vi.fn(),
      onOpenWorkflowTask: vi.fn(),
      onOpenProfile,
    });

    expect(items.map((item) => item.id)).toEqual([
      'payroll-penalty-10-open',
      'payroll-fault-20-pending',
      'payroll-penalty-30-resolved',
    ]);
    expect(items.every((item) => item.category === 'nomina')).toBe(true);
    expect(items[0].title).toContain('Amonestación pendiente de apelar · $10.00');
    expect(items[0].urgent).toBe(true);
    expect(items[1].title).toContain('Apelación de falta en revisión');
    expect(items[1].detail).toContain('pausa cautelar');
    expect(items[2].title).toContain('crédito para el próximo corte');
    expect(items[2].detail).toBe('Evidencia válida.');
    items[0].onAction();
    expect(onOpenProfile).toHaveBeenCalledTimes(1);
  });

  it('renders the Nómina filter in the notification panel', () => {
    const items = buildAdvisorNotifications({
      now,
      yardReadyAlerts: [],
      claimReadyAlerts: [],
      workflowTasks: [],
      legacyFollowups: [],
      incomingCalls: [],
      payrollNotifications: [records[0]],
      onOpenOrder: vi.fn(),
      onOpenYardReadyWorkflow: vi.fn(),
      onOpenClaims: vi.fn(),
      onOpenWorkflowTask: vi.fn(),
      onOpenProfile: vi.fn(),
    });
    const html = renderToStaticMarkup(<NotificationPanel notifications={items} onClose={() => undefined} />);
    expect(html).toContain('Nómina');
    expect(html).toContain('Abrir mi perfil');
    expect(html).toContain('post-entrega');
  });
});

describe('advisor notification center UI', () => {
  const sampleItems = buildAdvisorNotifications({
    now,
    yardReadyAlerts: [order()],
    claimReadyAlerts: [],
    workflowTasks: [],
    legacyFollowups: [],
    incomingCalls: [],
    onOpenOrder: vi.fn(),
    onOpenYardReadyWorkflow: vi.fn(),
    onOpenClaims: vi.fn(),
    onOpenWorkflowTask: vi.fn(),
  });

  it('renders the dropdown panel with each notification listed and independently actionable', () => {
    const html = renderToStaticMarkup(
      <NotificationPanel notifications={sampleItems} onClose={() => undefined} />
    );
    expect(html).toContain('data-testid="advisor-notification-panel"');
    expect(html).toContain('role="region"');
    expect(html).toContain('Pieza lista en yarda · #ORD-1');
    expect(html).toContain('Notificar cliente');
    expect(html).toContain('Ver orden');
    expect(html).toContain('Yarda');
    expect(html).toContain('Urgente');
    expect((html.match(/data-testid="advisor-notification-item"/g) || []).length).toBe(1);
  });

  it('shows categories and counts when there are several kinds of notifications', () => {
    const items = buildAdvisorNotifications({
      now,
      yardReadyAlerts: [order()],
      claimReadyAlerts: [order({ id: 'ORD-C', code: 'ORD-C', status: 'reclamo', claimPieceReady: true, claimPieceReadyAt: '2026-12-21T17:50:00.000Z' })],
      workflowTasks: [task()],
      legacyFollowups: [legacyItem()],
      incomingCalls: [activeCall()],
      onOpenOrder: vi.fn(),
      onOpenYardReadyWorkflow: vi.fn(),
      onOpenClaims: vi.fn(),
      onOpenWorkflowTask: vi.fn(),
      onOpenOrderConversation: vi.fn(),
      onOpenCallLog: vi.fn(),
      onDismissCall: vi.fn(),
    });
    const html = renderToStaticMarkup(<NotificationPanel notifications={items} onClose={() => undefined} />);
    expect((html.match(/data-testid="advisor-notification-item"/g) || []).length).toBe(5);
    expect(html).toContain('Todas');
    expect(html).toContain('Llamadas');
    expect(html).toContain('Seguimiento');
    expect(html).toContain('Reclamos');
    expect(html).toContain('Llamada entrante · Pedro López');
    expect(html).toContain('Documentar conversación');
  });

  it('renders the header trigger with total and urgent counts without opening invasively', () => {
    const html = renderToStaticMarkup(<NotificationCenter notifications={sampleItems} />);
    expect(html).toContain('data-testid="advisor-notification-trigger"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Notificaciones: 1 notificación pendiente, 1 urgente');
    expect(html).not.toContain('data-testid="advisor-notification-panel"');
  });

  it('renders an empty state when there are no pending notifications', () => {
    const html = renderToStaticMarkup(<NotificationPanel notifications={[]} onClose={() => undefined} />);
    expect(html).toContain('Sin notificaciones pendientes');
    expect(html).toContain('Aquí verás las alertas de yarda, reclamos, seguimiento, llamadas y nómina.');
  });
});
