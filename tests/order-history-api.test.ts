import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/server/config', () => ({
  pool: { query: vi.fn(), getConnection: vi.fn() },
  jwtSecret: 'test-signing-key-that-is-at-least-thirty-two-characters',
}));

import { handleOrderHistoryRequest, loadOrderHistory, normalizeHistoryDate, type QueryExecutor } from '../src/server/orderHistory';
import type { Claims } from '../src/server/auth';

const claimsFor = (role: string, sub = '8'): Claims => ({ sub, role });

const makeExecutor = (results: unknown[][]) => {
  const query = vi.fn();
  for (const rows of results) {
    query.mockResolvedValueOnce([rows, []]);
  }
  return { executor: { query } as unknown as QueryExecutor, query };
};

const makeResponse = () => {
  const request = new IncomingMessage(new Socket());
  request.method = 'GET';
  const response = new ServerResponse(request);
  let body = '';
  const originalEnd = response.end.bind(response);
  response.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (typeof chunk === 'string') body += chunk;
    else if (Buffer.isBuffer(chunk)) body += chunk.toString('utf8');
    return (originalEnd as (...args: unknown[]) => ServerResponse)(chunk, ...rest);
  }) as typeof response.end;
  return { request, response, body: () => body };
};

describe('normalizeHistoryDate', () => {
  it('treats MySQL datetime strings without timezone as UTC and preserves ISO timestamps', () => {
    expect(normalizeHistoryDate('2026-12-06 23:37:14')).toBe('2026-12-06T23:37:14.000Z');
    expect(normalizeHistoryDate(new Date('2026-12-21T21:51:18.119Z'))).toBe('2026-12-21T21:51:18.119Z');
    expect(normalizeHistoryDate('2026-12-21T21:51:18.119Z')).toBe('2026-12-21T21:51:18.119Z');
    expect(normalizeHistoryDate('invalida')).toBeUndefined();
    expect(normalizeHistoryDate(null)).toBeUndefined();
  });
});

describe('loadOrderHistory', () => {
  it('maps cancellation, claims, completed refunds and yard unavailable events with date/time, reason and actor', async () => {
    const { executor } = makeExecutor([
      [{
        id: 700,
        workflow_data: JSON.stringify({
          yardPieceUnavailable: true,
          yardPieceUnavailableAt: '2026-12-21T21:51:18.119Z',
          yardPieceUnavailableBy: 7,
          yardPieceUnavailableReason: 'Pieza no encontrada en inventario físico',
        }),
      }],
      [
        {
          id: 11,
          status: 'Cancelado',
          description: 'Cancelada por el Administrador Douglas Villalobos con código OTP verificado. Motivo: cliente desistió. Devolución automática de $200.00 procesada (Tarjeta).',
          created_at: '2026-12-06 23:37:14',
          user_id: 1,
          user_name: 'Douglas Villalobos',
        },
        {
          id: 12,
          status: 'Cancelado',
          description: 'Orden actualizada desde RADAR 3.0',
          created_at: '2026-12-06 23:37:16',
          user_id: 1,
          user_name: 'Douglas Villalobos',
        },
        {
          id: 13,
          status: 'Pagado',
          description: '⚠️ Pieza NO disponible en patio reportada por Yarda. Búsqueda en subasta activada. Motivo: Pieza no encontrada en inventario físico',
          created_at: '2026-12-21 21:51:18',
          user_id: 7,
          user_name: 'Alejandro Palacio',
        },
      ],
      [
        {
          id: 31,
          action: 'ORDER_CANCELLED_ADMIN',
          details: JSON.stringify({ reason: 'cliente desistió', netPaidRefunded: 200, paymentMethod: 'Tarjeta' }),
          created_at: '2026-12-06 23:37:14',
          user_id: 1,
          actor_name: 'Douglas Villalobos',
        },
        {
          id: 32,
          action: 'YARD_PIECE_UNAVAILABLE',
          details: JSON.stringify({ reason: 'Pieza no encontrada en inventario físico' }),
          created_at: '2026-12-21 21:51:18',
          user_id: 7,
          actor_name: 'Alejandro Palacio',
        },
      ],
      [
        {
          id: 120,
          description: 'La pieza no encaja',
          status: 'Pending',
          created_at: '2026-12-04 17:05:06',
        },
      ],
      [
        {
          id: 32,
          amount: '200.00',
          payment_method: 'Tarjeta',
          reason: 'Devolución automática por cancelación de orden por Administrador. Motivo: cliente desistió',
          completed_at: '2026-12-06 23:37:14',
          created_at: '2026-12-06 23:37:14',
          updated_at: '2026-12-06 23:37:14',
          completed_by_name: 'Douglas Villalobos',
        },
      ],
    ]);

    const history = await loadOrderHistory(executor, 700);
    expect(history).not.toBeNull();
    expect(history!.orderId).toBe(700);
    expect(history!.events.map((event) => event.type)).toEqual([
      'yard_unavailable',
      'order_cancelled',
      'refund_completed',
      'claim_requested',
    ]);

    const [yardEvent, cancelEvent, refundEvent, claimEvent] = history!.events;
    expect(yardEvent).toMatchObject({
      type: 'yard_unavailable',
      title: 'Pieza marcada como no disponible en patio',
      occurredAt: '2026-12-21T21:51:18.119Z',
      actorName: 'Alejandro Palacio',
      reason: 'Pieza no encontrada en inventario físico',
      detail: 'Búsqueda en subasta activada.',
    });
    expect(cancelEvent).toMatchObject({
      type: 'order_cancelled',
      title: 'Orden cancelada',
      occurredAt: '2026-12-06T23:37:14.000Z',
      actorName: 'Douglas Villalobos',
      reason: 'cliente desistió',
      detail: 'Devolución automática de $200.00 procesada (Tarjeta).',
    });
    expect(refundEvent).toMatchObject({
      type: 'refund_completed',
      title: 'Reembolso completado',
      occurredAt: '2026-12-06T23:37:14.000Z',
      reference: 'REF-32',
      actorName: 'Douglas Villalobos',
      amount: 200,
      paymentMethod: 'Tarjeta',
    });
    expect(claimEvent).toMatchObject({
      type: 'claim_requested',
      title: 'Solicitud de reclamo registrada',
      occurredAt: '2026-12-04T17:05:06.000Z',
      reference: 'REC-120',
      reason: 'La pieza no encaja',
      detail: 'Estado: Pendiente',
    });
  });

  it('falls back to status timeline descriptions when audit logs are absent', async () => {
    const { executor } = makeExecutor([
      [{ id: 701, workflow_data: '{}' }],
      [
        {
          id: 1,
          status: 'Cancelado',
          description: 'Cancelada por el Administrador Douglas Villalobos con código OTP verificado. Motivo: cliente desistió. Devolución automática de $150.50 procesada (Zelle).',
          created_at: '2026-12-01 10:20:30',
          user_id: 1,
          user_name: 'Douglas Villalobos',
        },
        {
          id: 2,
          status: 'Pagado',
          description: '⚠️ Pieza NO disponible en patio reportada por Yarda. Motivo: Dañada en patio',
          created_at: '2026-12-02 11:00:00',
          user_id: 7,
          user_name: 'Alejandro Palacio',
        },
      ],
      [],
      [],
      [{
        id: 9,
        amount: '50.00',
        payment_method: 'Zelle',
        reason: 'Ajuste manual',
        completed_at: null,
        updated_at: '2026-12-03 12:00:00',
        created_at: '2026-12-01 09:00:00',
        completed_by_name: null,
      }],
    ]);

    const history = await loadOrderHistory(executor, 701);
    expect(history).not.toBeNull();
    expect(history!.events.map((event) => event.type)).toEqual([
      'refund_completed',
      'yard_unavailable',
      'order_cancelled',
    ]);
    expect(history!.events.find((event) => event.type === 'order_cancelled')).toMatchObject({
      occurredAt: '2026-12-01T10:20:30.000Z',
      actorName: 'Douglas Villalobos',
      reason: 'cliente desistió',
      detail: 'Devolución automática de $150.50 procesada (Zelle).',
    });
    expect(history!.events.find((event) => event.type === 'yard_unavailable')).toMatchObject({
      occurredAt: '2026-12-02T11:00:00.000Z',
      actorName: 'Alejandro Palacio',
      reason: 'Dañada en patio',
    });
    expect(history!.events.find((event) => event.type === 'refund_completed')).toMatchObject({
      occurredAt: '2026-12-03T12:00:00.000Z',
      reference: 'REF-9',
      amount: 50,
      paymentMethod: 'Zelle',
      reason: 'Ajuste manual',
    });
  });

  it('records an admin yard-ready confirmation authorized by the owner notification', async () => {
    const { executor, query } = makeExecutor([
      [{ id: 702, workflow_data: '{}' }],
      [],
      [{
        id: 41,
        action: 'YARD_PIECE_READY_OWNER_AUTHORIZED',
        details: JSON.stringify({ ownerName: 'José Rodríguez', ownerNotificationConfirmed: true, photosCount: 0 }),
        created_at: '2026-12-21 22:10:00',
        user_id: 1,
        actor_name: 'Douglas Villalobos',
      }],
      [],
      [],
    ]);

    const history = await loadOrderHistory(executor, 702);
    expect(history).not.toBeNull();
    expect(history!.events).toEqual([{
      id: 'yard-ready-admin:audit:41',
      type: 'yard_ready_admin',
      title: 'Pieza marcada lista en yarda por administración',
      occurredAt: '2026-12-21T22:10:00.000Z',
      actorName: 'Douglas Villalobos',
      reason: 'Confirmación del dueño: José Rodríguez notificó que la pieza está lista.',
      detail: 'Sin fotos de evidencia; autorización registrada por notificación del dueño.',
    }]);
    expect(String(query.mock.calls[2]?.[0])).toContain('YARD_PIECE_READY_OWNER_AUTHORIZED');
  });

  it('records a normal yard-ready event with its date/time and operator photos', async () => {
    const photos = ['/uploads/yard-ready-1.jpg', '/uploads/yard-ready-2.jpg'];
    const { executor, query } = makeExecutor([
      [{
        id: 703,
        workflow_data: '{}',
        yard_piece_ready: 1,
        yard_piece_ready_at: '2026-12-22 14:30:00',
        yard_piece_ready_by: null,
        yard_ready_photos: JSON.stringify(photos),
      }],
      [],
      [{
        id: 51,
        action: 'YARD_PIECE_READY',
        details: JSON.stringify({
          orderCode: 'ORD-2026-9001',
          resolvedUnavailable: false,
          resolvedAuction: false,
          photosCount: photos.length,
          photos,
        }),
        created_at: '2026-12-22 14:30:00',
        user_id: null,
        actor_name: 'Personal de Patio',
      }],
      [],
      [],
    ]);

    const history = await loadOrderHistory(executor, 703);
    expect(history!.events).toEqual([{
      id: 'yard-ready:audit:51',
      type: 'yard_ready',
      title: 'Pieza marcada lista en yarda',
      occurredAt: '2026-12-22T14:30:00.000Z',
      actorName: 'Personal de Patio',
      detail: 'Se adjuntaron 2 fotos de evidencia.',
      photos,
    }]);
    expect(String(query.mock.calls[2]?.[0])).toContain("'YARD_PIECE_READY'");
  });

  it('keeps a single admin yard-ready event and attaches photos from the paired normal audit', async () => {
    const photos = ['/uploads/yard-admin-1.jpg', '/uploads/yard-admin-2.jpg', '/uploads/yard-admin-3.jpg'];
    const { executor } = makeExecutor([
      [{
        id: 704,
        workflow_data: '{}',
        yard_piece_ready: 1,
        yard_piece_ready_at: '2026-12-22 15:00:00',
        yard_piece_ready_by: 1,
        yard_ready_photos: JSON.stringify(photos),
      }],
      [],
      [
        {
          id: 62,
          action: 'YARD_PIECE_READY_OWNER_AUTHORIZED',
          details: JSON.stringify({ ownerName: 'José Rodríguez', ownerNotificationConfirmed: true, photosCount: photos.length }),
          created_at: '2026-12-22 15:00:00',
          user_id: 1,
          actor_name: 'Douglas Villalobos',
        },
        {
          id: 61,
          action: 'YARD_PIECE_READY',
          details: JSON.stringify({ orderCode: 'ORD-2026-9002', photosCount: photos.length, photos }),
          created_at: '2026-12-22 15:00:00',
          user_id: 1,
          actor_name: 'Douglas Villalobos',
        },
      ],
      [],
      [],
    ]);

    const history = await loadOrderHistory(executor, 704);
    expect(history!.events).toHaveLength(1);
    expect(history!.events[0]).toMatchObject({
      id: 'yard-ready-admin:audit:62',
      type: 'yard_ready_admin',
      occurredAt: '2026-12-22T15:00:00.000Z',
      actorName: 'Douglas Villalobos',
      detail: 'Se adjuntaron 3 fotos de evidencia.',
      photos,
    });
    expect(history!.events.some((event) => event.type === 'yard_ready')).toBe(false);
  });

  it('falls back to the order ready timestamp and photos when the audit log is missing', async () => {
    const photos = ['/uploads/legacy-ready-1.jpg', '/uploads/legacy-ready-2.jpg', '/uploads/legacy-ready-3.jpg'];
    const { executor } = makeExecutor([
      [{
        id: 705,
        workflow_data: '{}',
        yard_piece_ready: 1,
        yard_piece_ready_at: '2026-12-20 09:15:00',
        yard_piece_ready_by: 7,
        yard_ready_photos: JSON.stringify(photos),
      }],
      [],
      [],
      [],
      [],
    ]);

    const history = await loadOrderHistory(executor, 705);
    expect(history!.events).toEqual([{
      id: 'yard-ready',
      type: 'yard_ready',
      title: 'Pieza marcada lista en yarda',
      occurredAt: '2026-12-20T09:15:00.000Z',
      actorName: 'Usuario #7',
      detail: 'Se adjuntaron 3 fotos de evidencia.',
      photos,
    }]);
  });

  it('returns null when the order does not exist', async () => {
    const { executor, query } = makeExecutor([[]]);
    expect(await loadOrderHistory(executor, 9999)).toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/orders/:id/history authorization', () => {
  const path = '/api/orders/700/history';

  it('rejects sessions without a valid token before touching the database', async () => {
    const { request, response } = makeResponse();
    const { executor, query } = makeExecutor([]);
    expect(await handleOrderHistoryRequest(request, response, path, null, executor)).toBe(true);
    expect(response.statusCode).toBe(401);
    expect(query).not.toHaveBeenCalled();
  });

  it('denies yard sellers with 403', async () => {
    const { request, response } = makeResponse();
    const { executor, query } = makeExecutor([]);
    expect(await handleOrderHistoryRequest(request, response, path, claimsFor('vendedor_yarda', '7'), executor)).toBe(true);
    expect(response.statusCode).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });

  it('serves history to operators and admins', async () => {
    for (const role of ['operator', 'admin']) {
      const { request, response, body } = makeResponse();
      const { executor } = makeExecutor([
        [{ id: 700, workflow_data: '{}' }],
        [],
        [],
        [],
        [],
      ]);
      expect(await handleOrderHistoryRequest(request, response, path, claimsFor(role), executor)).toBe(true);
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(body())).toEqual({ orderId: 700, events: [] });
    }
  });

  it('returns 404 when the order is missing', async () => {
    const { request, response, body } = makeResponse();
    const { executor } = makeExecutor([[]]);
    expect(await handleOrderHistoryRequest(request, response, path, claimsFor('admin', '1'), executor)).toBe(true);
    expect(response.statusCode).toBe(404);
    expect(JSON.parse(body())).toMatchObject({ message: 'Orden no encontrada' });
  });

  it('ignores other routes and methods', async () => {
    const { request, response } = makeResponse();
    const { executor, query } = makeExecutor([]);
    expect(await handleOrderHistoryRequest(request, response, '/api/orders/700', claimsFor('admin'), executor)).toBe(false);
    const post = makeResponse();
    post.request.method = 'POST';
    expect(await handleOrderHistoryRequest(post.request, post.response, path, claimsFor('admin'), executor)).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });
});
