import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WorkflowActionForm } from '../src/components/OrderWorkflowPanel';
import { workflowTasks, type WorkflowEvent, type WorkflowOrder } from '../src/utils/orderWorkflow';

const delivered: WorkflowOrder = {
  id: '577', code: 'ORD-TEST', userId: 7, advisor: 'Test operator', version: 1,
  createdAt: '2026-10-22T16:00:00Z', status: 'entregado', deliveredAt: '2026-11-01T16:00:00Z',
  historicalDelivery: { paidAt: '2026-10-22T16:00:00Z', readyAt: null, deliveredAt: '2026-11-01T16:00:00Z' },
  scheduledPickupAt: null, total: 100, paid: 100,
};
describe('current post-delivery followup', () => {
  it('renders the verified pending milestone rather than the superseded contact-only timeline', () => {
    const task = workflowTasks(delivered, [], '2026-11-05')[0];
    const html = renderToStaticMarkup(<WorkflowActionForm task={task} onSaved={async () => {}} />);
    expect(html).toContain('Post-entrega · Día 3');
    expect(html).toContain('Canal de comunicación');
    expect(html).toContain('Detalle de la gestión');
    expect(html).toContain('Advertí verbalmente');
    expect(html).not.toContain('Evidencia o referencia verificable');
    expect(html).not.toContain('Audio de la llamada');
    expect(html).not.toContain('obligatorio para demostrar el contacto');
    expect(html).not.toContain('type="file"');
    expect(html).toContain('Notas rápidas');
    expect(html).not.toContain('14 DÍAS CLAVE');
  });
  it('does not invent milestones for orders outside the approved historical cutoff', () => {
    expect(workflowTasks({ ...delivered, createdAt: '2026-09-22T16:00:00Z' }, [], '2026-11-05')).toEqual([]);
  });
  it('excludes orders delivered prior to the post-delivery followup cutoff (postDeliveryFinalized)', () => {
    expect(workflowTasks({ ...delivered, postDeliveryFinalized: true }, [], '2026-11-05')).toEqual([]);
  });
  it('stops all remaining post-delivery milestones ONLY when partStatus is installed_ok', () => {
    const makeEvent = (task: WorkflowEvent['task'], overrides: Partial<WorkflowEvent> = {}): WorkflowEvent => ({
      id: task,
      task,
      outcome: 'completed',
      actorId: 7,
      actorName: 'Darrel Machado',
      createdAt: '2026-11-01T16:00:00Z',
      notes: 'OK',
      evidence: 'OK',
      nextDueDate: null,
      nextAction: null,
      blockedBy: null,
      scheduledAt: null,
      contactResult: null,
      partStatus: null,
      ...overrides,
    });
    const baseStages: WorkflowEvent[] = (['quote', 'ack', 'prepare', 'delivery'] as const).map((task) => makeEvent(task));

    // Day 3 verified installed_ok -> no Day 7, no Day 14
    const closedAtDay3: WorkflowEvent[] = [
      ...baseStages,
      makeEvent('post_3', {
        createdAt: '2026-11-05T16:00:00Z',
        notes: 'Pieza instalada y funcionando',
        contactResult: 'answered',
        partStatus: 'installed_ok',
      }),
    ];
    expect(workflowTasks(delivered, closedAtDay3, '2026-11-10')).toEqual([]);

    // Day 3 verified not_installed -> Day 7 is still required
    const notInstalledAtDay3: WorkflowEvent[] = closedAtDay3.map((e) =>
      e.task === 'post_3' ? { ...e, partStatus: 'not_installed' } : e,
    );
    expect(workflowTasks(delivered, notInstalledAtDay3, '2026-11-10')[0]?.task).toBe('post_7');

    // Day 7 verified installed_ok -> no Day 14
    const closedAtDay7: WorkflowEvent[] = [
      ...notInstalledAtDay3,
      makeEvent('post_7', {
        createdAt: '2026-11-09T16:00:00Z',
        notes: 'Ya quedó instalada y probada',
        contactResult: 'answered',
        partStatus: 'installed_ok',
      }),
    ];
    expect(workflowTasks(delivered, closedAtDay7, '2026-11-16')).toEqual([]);
  });
});
