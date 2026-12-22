import { describe, expect, it } from 'vitest';
import {
  addWorkingDays, completedWorkflowStages, workflowRequired, workflowTasks, validateWorkflowAction,
  workflowDate, shiftWorkflowDate, workflowTaskAssignee, type WorkflowOrder, type WorkflowEvent,
} from '../src/utils/orderWorkflow';
import { preparationSchema } from '../src/utils/orderPreparation';
import type { FollowupCallResult } from '../src/types';

const preparation = preparationSchema.parse({
  yardNotified: true, channel: 'call', failedCall: false, failedCallNotes: '', customerConfirmed: true,
  dateFrom: '2026-11-06', dateTo: '2026-11-09', balanceNotified: true, paymentMethodsNotified: true,
  corePlan: 'return_core', deliveryType: 'retiro_tienda', address: '', screenshots: [],
});

const order: WorkflowOrder = {
  id: '901', code: 'ORD-TEST', userId: 7, advisor: 'Operador', version: 1,
  createdAt: '2026-10-21T16:00:00Z', status: 'pagado', deliveredAt: null,
  scheduledPickupAt: null, total: 100, paid: 100,
};
const event = (task: WorkflowEvent['task'], overrides: Partial<WorkflowEvent> = {}): WorkflowEvent => ({
  id: '1', task, outcome: 'completed', notes: 'Confirmación documentada del cliente',
  evidence: 'Referencia verificable de la gestión', actorId: 7, actorName: 'Operador',
  createdAt: '2026-11-05T16:00:00Z', nextDueDate: null, nextAction: null,
  blockedBy: null, scheduledAt: null, contactResult: null, partStatus: null, ...overrides,
});
describe('verifiable order workflow', () => {
  it('completes followup with real responses and accepts written-only contacts for every channel', () => {
    const events = ['ack', 'prepare', 'delivery'].map(task => event(task as WorkflowEvent['task']));
    const delivered = { ...order, status: 'entregado' as const, deliveredAt: '2026-11-01T16:00:00Z' };
    for (const channel of ['call', 'sms', 'whatsapp'] as const) {
      expect(() => validateWorkflowAction(delivered, events, {
        task: 'post_3', outcome: 'completed', notes: 'Cliente confirmó instalación y funcionamiento.',
        confirmed: true, contactResult: channel === 'call' ? 'answered' : 'sms_replied',
        partStatus: 'installed_ok', communication: channel === 'call'
          ? { channel, warrantyWarningGiven: false, audio: ['/uploads/call.mp3'] }
          : { channel, warrantyWarningGiven: false, screenshots: ['/uploads/chat.png'] },
      }, '2026-11-05')).not.toThrow();
      expect(() => validateWorkflowAction(delivered, events, {
        task: 'post_3', outcome: 'completed', notes: 'Cliente confirmó instalación y funcionamiento.',
        confirmed: true, contactResult: channel === 'call' ? 'answered' : 'sms_replied',
        partStatus: 'installed_ok', communication: { channel, warrantyWarningGiven: false },
      }, '2026-11-05')).not.toThrow();
    }
  });
  it('keeps written-only post-delivery retries on the next business day and enforces response rules', () => {
    const delivered = { ...order, status: 'entregado' as const, deliveredAt: '2026-11-01T16:00:00Z' };
    const events = ['ack', 'prepare', 'delivery'].map(task => event(task as WorkflowEvent['task']));
    for (const channel of ['call', 'sms', 'whatsapp'] as const) {
      const contactResult: FollowupCallResult = channel === 'call' ? 'no_answer' : 'sms_no_reply';
      const retry = {
        task: 'post_3' as const, outcome: 'no_response' as const, notes: 'Contacté al cliente sin respuesta',
        nextAction: 'Reintentar contactar', nextDueDate: '2026-11-06', contactResult, partStatus: null,
        communication: { channel, warrantyWarningGiven: false },
      };
      expect(() => validateWorkflowAction(delivered, events, retry, '2026-11-05')).not.toThrow();
      expect(() => validateWorkflowAction(delivered, events, { ...retry, nextDueDate: '2026-11-07' }, '2026-11-05')).toThrow(/hábil/);
      expect(() => validateWorkflowAction(delivered, events, { ...retry, partStatus: 'installed_ok' }, '2026-11-05')).toThrow(/estado/);
      expect(() => validateWorkflowAction(delivered, events, { ...retry, communication: { ...retry.communication, warrantyWarningGiven: true } }, '2026-11-05')).toThrow(/advertencia/);
    }
    expect(() => validateWorkflowAction(delivered, events, {
      task: 'post_3', outcome: 'completed', notes: 'Cliente confirmó recepción e instalación pendiente',
      confirmed: true, contactResult: 'answered', partStatus: 'not_installed',
      communication: { channel: 'call', warrantyWarningGiven: true },
    }, '2026-11-05')).toThrow(/instalación/i);
    expect(() => validateWorkflowAction(delivered, events, {
      task: 'post_3', outcome: 'completed', notes: 'Cliente confirmó recepción e instalación pendiente',
      confirmed: true, contactResult: 'answered', partStatus: 'not_installed', scheduledAt: '2026-11-06T17:00:00Z',
      communication: { channel: 'call', warrantyWarningGiven: true },
    }, '2026-11-05')).not.toThrow();
    expect(() => validateWorkflowAction(delivered, events, {
      task: 'post_3', outcome: 'completed', notes: 'Cliente confirmó recepción e instalación pendiente',
      confirmed: true, contactResult: 'answered', partStatus: 'not_installed', scheduledAt: '2026-11-06T17:00:00Z',
      communication: { channel: 'call', warrantyWarningGiven: false },
    }, '2026-11-05')).toThrow(/garantía/);
    expect(() => validateWorkflowAction(delivered, events, {
      task: 'post_3', outcome: 'completed', notes: 'Cliente confirmó instalación',
      confirmed: true, contactResult: 'answered', partStatus: null,
      communication: { channel: 'whatsapp', warrantyWarningGiven: false },
    }, '2026-11-05')).toThrow(/canal|estado/);
  });
  it('keeps pending appointments in Preparation until confirmed', () => {
    const pendingPreparation = preparationSchema.parse({
      ...preparation, appointmentStatus: 'pending_confirmation', appointmentDate: '2026-11-10', appointmentTime: '10:30',
    });
    const events = [event('ack'), event('prepare', { preparation: pendingPreparation })];
    expect(completedWorkflowStages(events)).not.toContain('prepare');
    expect(workflowTasks(order, events, '2026-11-05')[0]).toMatchObject({ task: 'prepare' });
    const confirmedPreparation = preparationSchema.parse({
      ...preparation, appointmentStatus: 'confirmed', appointmentDate: '2026-11-10', appointmentTime: '10:30',
    });
    const confirmedEvents = [event('ack'), event('prepare', { preparation: confirmedPreparation })];
    expect(completedWorkflowStages(confirmedEvents)).toContain('prepare');
    expect(workflowTasks(order, confirmedEvents, '2026-11-05')[0]).toMatchObject({ task: 'delivery' });
  });
  it('covers October 21 inclusive, not earlier history', () => {
    expect(workflowRequired(order.createdAt)).toBe(true);
    expect(workflowRequired('2026-10-21T03:59:59Z')).toBe(false);
    expect(workflowRequired('2026-11-05T12:00:00Z')).toBe(true);
  });
  it('skips weekends for retries and escalations', () => {
    expect(addWorkingDays('2026-11-06', 1)).toBe('2026-11-09');
    expect(addWorkingDays('2026-11-07', 1)).toBe('2026-11-09');
    expect(addWorkingDays('2026-11-05', 2)).toBe('2026-11-09');
  });
  it('completes quotation at creation without completing later objectives from status', () => {
    expect(completedWorkflowStages([])).toEqual(['quote']);
    expect(workflowTasks({ ...order, status: 'cotizacion' }, [], '2026-10-21')[0]).toMatchObject({
      task: 'ack', dueDate: '2026-10-22',
    });
    const tasks = workflowTasks({ ...order, status: 'entregado', deliveredAt: '2026-11-01T12:00:00Z' }, [], '2026-11-05');
    expect(tasks[0].task).toBe('ack');
    expect(tasks[0].escalated).toBe(true);
    expect(tasks[0].regularization).toBe(true);
  });
  it('does not advance on no response, and retries the next business day', () => {
    const tasks = workflowTasks(order, [event('ack', {
      outcome: 'no_response', nextDueDate: '2026-11-09', nextAction: 'Llamar nuevamente',
    })], '2026-11-06');
    expect(tasks[0].task).toBe('ack');
    expect(tasks[0].bucket).toBe('waiting');
    expect(tasks[0].dueDate).toBe('2026-11-09');
  });
  it('separates external blocks from operator overdue escalation', () => {
    const tasks = workflowTasks(order, [event('ack', {
      outcome: 'blocked', blockedBy: 'Inventario', nextDueDate: '2026-11-06', nextAction: 'Verificar existencia',
    })], '2026-11-09');
    expect(tasks[0].bucket).toBe('blocked');
    expect(tasks[0].escalated).toBe(false);
    expect(tasks[0].overdue).toBe(true);
  });
  it('rejects skipping stages and missing evidence', () => {
    expect(() => validateWorkflowAction(order, [], { task: 'prepare', outcome: 'completed', notes: 'Confirmado', evidence: 'Referencia', confirmed: true }, '2026-11-05')).toThrow(/etapa/i);
    expect(() => validateWorkflowAction(order, [event('ack'), event('prepare')], { task: 'delivery', outcome: 'completed', notes: 'Confirmado', evidence: '', confirmed: true }, '2026-11-05')).toThrow(/evidencia/i);
    expect(() => validateWorkflowAction(order, [], { task: 'quote', outcome: 'completed', notes: 'Duplicada', evidence: 'Referencia', confirmed: true }, '2026-11-05')).toThrow(/etapa/i);
  });
  it('documents existing downpayment without extra manual fields and preserves old preparation commitments', () => {
    const downpayment = [{ method: 'cash' as const, amount: 100, receivedBy: 'Cash receiver', receipt: null }];
    expect(() => validateWorkflowAction(order, [], { task: 'ack', outcome: 'completed', notes: '', downpayment }, '2026-11-05')).not.toThrow();
    expect(() => validateWorkflowAction(order, [], { task: 'ack', outcome: 'completed', notes: '', downpayment, nextDueDate: '2026-11-06' }, '2026-11-05')).toThrow(/automáticamente/);
    expect(workflowTasks(order, [event('ack')], '2026-11-05')[0]).toMatchObject({ task: 'prepare', dueDate: '2026-11-06' });
    const tasks = workflowTasks(order, [event('quote'), event('ack', { nextDueDate: '2026-11-09' })], '2026-11-05');
    expect(tasks[0].task).toBe('prepare');
    expect(tasks[0].dueDate).toBe('2026-11-09');
  });
  it('keeps completion distinct from the fourth active step', () => {
    const events = ['quote', 'ack', 'prepare', 'delivery'].map(task => event(task as WorkflowEvent['task']));
    expect(workflowTasks({ ...order, status: 'entregado', deliveredAt: '2026-11-05T16:00:00Z' }, events, '2026-11-05')[0].task).toBe('post_3');
  });
  it('closes the post-delivery followup once the piece is installed and working', () => {
    const events = ['quote', 'ack', 'prepare', 'delivery', 'post_3'].map(task => event(task as WorkflowEvent['task'], { partStatus: 'installed_ok', contactResult: 'answered' }));
    expect(workflowTasks({ ...order, status: 'entregado', deliveredAt: '2026-11-05T16:00:00Z' }, events, '2026-11-06')).toEqual([]);
    expect(workflowTasks({ ...order, status: 'entregado', deliveredAt: '2026-11-05T16:00:00Z', followupClosedAt: '2026-11-06T00:00:00Z' }, events.slice(0, 4), '2026-11-06')).toEqual([]);
    const pending = workflowTasks({ ...order, status: 'entregado', deliveredAt: '2026-11-05T16:00:00Z' },
      events.map(item => item.task === 'post_3' ? { ...item, partStatus: 'not_installed' as const } : item), '2026-11-06');
    expect(pending[0].task).toBe('post_7');
  });
  it('does not permit delivered closure without liquidation or confirmed documentation', () => {
    const events = ['quote', 'ack', 'prepare'].map(task => event(task as WorkflowEvent['task']));
    expect(() => validateWorkflowAction({ ...order, paid: 20 }, events, { task: 'delivery', outcome: 'completed', notes: 'Entrega física confirmada', evidence: 'Comprobante registrado', confirmed: true }, '2026-11-05')).toThrow(/saldo/i);
    expect(() => validateWorkflowAction(order, events, { task: 'delivery', outcome: 'completed', notes: 'Entrega física confirmada', evidence: 'Comprobante registrado', confirmed: false }, '2026-11-05')).toThrow(/confirm/i);
  });
  it('never counts an unanswered message as customer confirmation', () => {
    const events = ['quote', 'ack', 'prepare', 'delivery'].map(task => event(task as WorkflowEvent['task']));
    expect(() => validateWorkflowAction({ ...order, status: 'entregado', deliveredAt: '2026-11-02T12:00:00Z' }, events, {
      task: 'post_3', outcome: 'completed', notes: 'Envié un mensaje', evidence: 'Mensaje enviado',
      confirmed: true, contactResult: 'sms_sent', communication: { channel: 'sms', warrantyWarningGiven: false },
    }, '2026-11-05')).toThrow(/respuesta/i);
  });
  it('keeps incidents in the queue and does not close them with a workflow checkbox', () => {
    expect(workflowTasks({ ...order, status: 'reclamo' }, [], '2026-11-05')[0].task).toBe('incident');
    expect(() => validateWorkflowAction({ ...order, status: 'reclamo' }, [], {
      task: 'incident', outcome: 'completed', notes: 'Caso revisado', evidence: 'Revisión', confirmed: true,
    }, '2026-11-05')).toThrow(/Reclamos|Reembolsos/);
  });
  it('does not forgive an overdue objective by recording another unanswered attempt', () => {
    const tasks = workflowTasks(order, [event('ack', { outcome: 'no_response', nextDueDate: '2026-11-06', nextAction: 'Reintentar' })], '2026-11-05');
    expect(tasks[0].bucket).toBe('waiting');
    expect(tasks[0].escalated).toBe(true);
  });
  it('reopens preparation and later milestones without erasing earlier audit evidence', () => {
    const events = ['quote', 'ack', 'prepare', 'delivery', 'post_3'].map(task => event(task as WorkflowEvent['task']));
    events.push(event('prepare', { outcome: 'reopened', nextDueDate: '2026-11-06', createdAt: '2026-11-05T16:00:00Z' }));
    const pending = workflowTasks({ ...order, status: 'en_preparacion', deliveredAt: '2026-11-01T16:00:00Z' }, events, '2026-11-05');
    expect(pending[0].task).toBe('prepare');
    expect(pending[0].dueDate).toBe('2026-11-06');
    expect(events).toHaveLength(6);
  });
  it('requires installation scheduling for the first customer receipt confirmation', () => {
    const stages = ['quote', 'ack', 'prepare', 'delivery'].map(task => event(task as WorkflowEvent['task']));
    expect(() => validateWorkflowAction({ ...order, status: 'entregado', deliveredAt: '2026-11-01T16:00:00Z' }, stages, {
      task: 'post_3', outcome: 'completed', notes: 'El cliente recibió la pieza', evidence: 'Respuesta del cliente',
      confirmed: true, contactResult: 'answered', partStatus: 'not_installed',
      communication: { channel: 'call', warrantyWarningGiven: true, audio: ['/uploads/call.mp3'] },
    }, '2026-11-05')).toThrow(/instalación/i);
  });
  it('requires confirmed operation by day 7 and day 14', () => {
    const stages = ['quote', 'ack', 'prepare', 'delivery', 'post_3'].map(task => event(task as WorkflowEvent['task']));
    expect(() => validateWorkflowAction({ ...order, status: 'entregado', deliveredAt: '2026-10-28T16:00:00Z' }, stages, {
      task: 'post_7', outcome: 'completed', notes: 'Continúa en montaje', evidence: 'Cliente confirma montaje',
      confirmed: true, contactResult: 'answered', partStatus: 'in_process',
      communication: { channel: 'call', warrantyWarningGiven: false, audio: ['/uploads/call.mp3'] },
    }, '2026-11-05')).toThrow(/objetivo|funcionamiento/i);
  });
  it('validates retry dates, next actions and external ownership without changing stages', () => {
    const action = { task: 'ack' as const, outcome: 'no_response' as const, notes: 'No contestó', nextAction: 'Llamar otra vez', nextDueDate: '2026-11-06' };
    expect(() => validateWorkflowAction(order, [], action, '2026-11-05')).not.toThrow();
    expect(() => validateWorkflowAction(order, [], { ...action, nextAction: '' }, '2026-11-05')).toThrow(/acción/);
    expect(() => validateWorkflowAction(order, [], { ...action, nextDueDate: null }, '2026-11-05')).toThrow(/fecha/);
    expect(() => validateWorkflowAction(order, [], { ...action, nextDueDate: '2026-11-05' }, '2026-11-05')).toThrow(/fecha/);
    expect(() => validateWorkflowAction(order, [], { ...action, nextDueDate: '2026-11-07' }, '2026-11-05')).toThrow(/hábil/);
    expect(() => validateWorkflowAction(order, [], { ...action, outcome: 'blocked' }, '2026-11-05')).toThrow(/bloqueo/);
    expect(() => validateWorkflowAction(order, [], { ...action, outcome: 'blocked', blockedBy: 'Cliente' }, '2026-11-05')).not.toThrow();
    expect(() => validateWorkflowAction(order, [], { ...action, notes: 'No' }, '2026-11-05')).toThrow(/detalle/);
  });
  it('requires a deposit and a verified preparation appointment while preserving delivered dates', () => {
    const base = { outcome: 'completed' as const, notes: 'Confirmed objective', evidence: 'Verified reference', confirmed: true };
    const stages = [event('quote'), event('ack')];
    expect(() => validateWorkflowAction({ ...order, paid: 0 }, [event('quote')], { ...base, task: 'ack', downpayment: [{ method: 'cash', amount: 100, receivedBy: 'Receiver', receipt: null }] }, '2026-11-05')).toThrow(/abono/);
    expect(() => validateWorkflowAction(order, stages, { ...base, task: 'prepare' }, '2026-11-05')).toThrow();
    for (const dateFrom of ['bad-date', '2026-11-04']) {
      expect(() => validateWorkflowAction(order, stages, { ...base, task: 'prepare', preparation: { ...preparation, dateFrom } }, '2026-11-05')).toThrow(/fecha/i);
    }
    const historical = { ...order, deliveredAt: '2026-11-01T16:00:00Z' };
    expect(() => validateWorkflowAction(historical, stages, { ...base, task: 'prepare', preparation }, '2026-11-05')).not.toThrow();
    expect(historical.deliveredAt).toBe('2026-11-01T16:00:00Z');
    expect(workflowTasks(order, [...stages, event('prepare', { preparation })], '2026-11-05')[0]).toMatchObject({ task: 'delivery', dueDate: '2026-11-06' });
  });
  it('completes all calendar checkpoints only with their objective and actual customer response', () => {
    const delivered = { ...order, status: 'entregado' as const, deliveredAt: '2026-10-21T16:00:00Z' };
    const stages = ['quote', 'ack', 'prepare', 'delivery', 'post_3', 'post_7'].map(task => event(task as WorkflowEvent['task']));
    const action = { task: 'post_14' as const, outcome: 'completed' as const, notes: 'Client confirms satisfaction', evidence: 'Conversation reference', confirmed: true, contactResult: 'answered' as const, partStatus: 'installed_ok' as const, communication: { channel: 'call' as const, warrantyWarningGiven: false, audio: ['/uploads/call.mp3'] } };
    expect(workflowTasks(delivered, stages, '2026-11-04')[0].bucket).toBe('today');
    expect(() => validateWorkflowAction(delivered, stages, action, '2026-11-04')).not.toThrow();
    expect(() => validateWorkflowAction(delivered, stages, { ...action, partStatus: 'has_issues' }, '2026-11-04')).toThrow(/objetivo/);
    expect(workflowTasks(delivered, [...stages, event('post_14')], '2026-11-05')).toEqual([]);
    expect(workflowTasks({ ...delivered, deliveredAt: null }, stages, '2026-11-05')).toEqual([]);
    expect(workflowTasks({ ...order, status: 'cancelado' }, [], '2026-11-05')).toEqual([]);
    expect(workflowTasks({ ...order, createdAt: '2026-10-20T16:00:00Z' }, [], '2026-11-05')).toEqual([]);
  });
  it('distinguishes business dates across DST and rejects invalid timestamps', () => {
    expect(workflowDate('2026-11-05T04:59:59Z')).toBe('2026-11-04');
    expect(workflowDate('2026-11-05T05:00:00Z')).toBe('2026-11-05');
    expect(() => workflowDate('invalid')).toThrow(/Fecha/);
    expect(() => shiftWorkflowDate('invalid', 1)).toThrow(/Fecha/);
  });
  it('does not allow a review date to pull a calendar checkpoint forward', () => {
    const delivered = { ...order, status: 'entregado' as const, deliveredAt: '2026-11-05T16:00:00Z' };
    const stages = ['quote', 'ack', 'prepare', 'delivery'].map(task => event(task as WorkflowEvent['task']));
    stages.push(event('post_3', { outcome: 'blocked', nextDueDate: '2026-11-06', blockedBy: 'Taller' }));
    expect(() => validateWorkflowAction(delivered, stages, {
      task: 'post_3', outcome: 'completed', notes: 'Customer confirmed reception', evidence: 'Conversation reference',
      confirmed: true, contactResult: 'answered', partStatus: 'installed_ok',
      communication: { channel: 'call', warrantyWarningGiven: false, audio: ['/uploads/call.mp3'] },
    }, '2026-11-06')).toThrow(/todavía/);
  });
  it('does not let callers postpone the initial confirmation SLA or contradict a no-response result', () => {
    expect(() => validateWorkflowAction(order, [event('ack')], {
      task: 'prepare', outcome: 'completed', notes: 'Preparación verificada', evidence: 'Referencia verificada',
      confirmed: true, nextDueDate: '2027-01-01', preparation,
    }, '2026-11-05')).toThrow(/fecha|plazo/);
    expect(() => validateWorkflowAction(order, [], {
      task: 'ack', outcome: 'no_response', notes: 'No respondió', nextDueDate: '2026-11-06', nextAction: 'Reintentar',
      contactResult: 'answered',
    }, '2026-11-05')).toThrow(/respuesta|contradictorio/);
  });
  it('keeps quotation automatic after reopening and ignores obsolete quotation retry deadlines', () => {
    const reopened = [event('ack'), event('quote', { outcome: 'reopened', nextDueDate: '2026-11-06' })];
    expect(completedWorkflowStages(reopened)).toEqual(['quote']);
    expect(workflowTasks(order, reopened, '2026-11-05')[0]).toMatchObject({ task: 'ack', dueDate: '2026-11-06' });
    expect(workflowTasks(order, [event('quote', { outcome: 'no_response', nextDueDate: '2027-01-01' })], '2026-11-05')[0])
      .toMatchObject({ task: 'ack', objectiveDueDate: '2026-10-22' });
    expect(workflowTasks(order, [event('quote', { createdAt: '2026-11-05T16:00:00Z' })], '2026-11-05')[0].objectiveDueDate).toBe('2026-10-22');
  });
  it('routes claims/incidents to the operator who registered them and calculates negative penalty points for overdue followups', () => {
    // 1. Assignee routing
    const claimOrder = {
      ...order,
      userId: 5,
      advisor: 'Vendedor Original',
      incidentAssignedUserId: 12,
      incidentAssignedAdvisor: 'Operador Que Registró Reclamo',
    };
    expect(workflowTaskAssignee(claimOrder, 'incident')).toEqual({
      userId: 12,
      name: 'Operador Que Registró Reclamo',
    });
    expect(workflowTaskAssignee(claimOrder, 'post_3')).toEqual({
      userId: 5,
      name: 'Vendedor Original',
    });

    // 2. Yard piece ready notifies advisor to contact customer and move to listo_para_retiro
    const yardReadyOrder = {
      ...order,
      yardPieceReady: true,
    };
    const prepareTasks = workflowTasks(yardReadyOrder, [event('quote'), event('ack')], '2026-11-05');
    expect(prepareTasks[0].task).toBe('prepare');
    expect(prepareTasks[0].title).toContain('Pieza lista en patio · Notificar cliente y pasar a Listo para Retiro');

    // 3. Penalty points calculation: -1 pt per day overdue
    const delivered = {
      ...order,
      status: 'entregado' as const,
      deliveredAt: '2026-10-21T16:00:00Z', // post_3 due 2026-10-24
    };
    const stages = ['quote', 'ack', 'prepare', 'delivery'].map(task => event(task as WorkflowEvent['task']));
    // Check on 2026-10-27 (3 days overdue)
    const overdueTasks = workflowTasks(delivered, stages, '2026-10-27');
    expect(overdueTasks[0].task).toBe('post_3');
    expect(overdueTasks[0].overdue).toBe(true);
    expect(overdueTasks[0].daysOverdue).toBe(3);
    expect(overdueTasks[0].penaltyPoints).toBe(-3);
  });

  it('keeps orders created after ACK_NOTIFICATION_CUTOFF in ack until customer notification screenshot is uploaded and accrues penalty points', () => {
    const newOrder = {
      ...order,
      createdAt: '2026-11-16T20:00:00Z',
      status: 'pagado' as const,
      downpaymentVerified: true,
      downpaymentVerifiedAt: '2026-11-16T20:05:00Z',
    };
    const ackOnlyPayment = event('ack', { downpayment: [{ method: 'cash', amount: 150, receivedBy: 'Yarda' }] });
    // Still in ack (due 2026-11-17), overdue on 2026-11-19 -> -2 pts
    const pendingNotify = workflowTasks(newOrder, [ackOnlyPayment], '2026-11-19');
    expect(pendingNotify[0].task).toBe('ack');
    expect(pendingNotify[0].overdue).toBe(true);
    expect(pendingNotify[0].daysOverdue).toBe(2);
    expect(pendingNotify[0].penaltyPoints).toBe(-2);

    // Requires notificationScreenshots when payment already verified
    expect(() => validateWorkflowAction(newOrder, [ackOnlyPayment], {
      task: 'ack', outcome: 'completed', notes: '',
    }, '2026-11-17')).toThrow(/notificación al cliente/);

    // Advances to prepare once notification screenshot is recorded
    const withNotification = event('ack', {
      evidence: JSON.stringify({ format: 'ack-notification-v1', screenshots: ['/uploads/notify.png'] }),
      notificationScreenshots: ['/uploads/notify.png'],
    });
    const nextTasks = workflowTasks(newOrder, [ackOnlyPayment, withNotification], '2026-11-17');
    expect(nextTasks[0].task).toBe('prepare');
  });
});
