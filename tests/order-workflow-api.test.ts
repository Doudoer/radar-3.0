import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import { enforceWorkflowUpdate, handleWorkflowRequest, recordWorkflowReopening, workflowActionSchema, workflowOrderFromRow } from '../src/server/orderWorkflow';
import { unlockFinanceVault } from '../src/server/financeVault';
import { preparationSchema } from '../src/utils/orderPreparation';

vi.mock('../src/server/config', () => ({ pool: {}, maxBodyBytes: 50000, jwtSecret: 'test-only', frontendRoot: '' }));
const pools: Pool[] = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await Promise.all(pools.splice(0).map(pool => pool.end())); });
const row = {
  id: 901, order_code: 'ORD-TEST', user_id: 7, advisor: 'Assigned operator', version: 1,
  created_at: new Date('2026-10-21T16:00:00Z'), status: 'Pagado', delivered_at: null as Date | string | null,
  scheduled_pickup_at: null, price: 100, core_fee: 0, shipping_cost: 0, down_payment: 100,
  workflow_step: 1, customer_id: 1, customer_first_name: 'Test', customer_phone: '555',
  yard_piece_ready: 0,
  yard_piece_ready_ack_at: null as Date | string | null,
  yard_ready_photos: null as string | null,
  claim_ready_photos: null as string | null,
  workflow_data: null as string | null,
  confirmation_policy: null as string | null, confirmation_policy_at: null as Date | null,
};
const setup = (overrides: Partial<typeof row> = {}, eventRows: Record<string, unknown>[] = []) => {
  const database = mysql.createPool({ host: '127.0.0.1', port: 1, user: 'test', connectTimeout: 1 });
  pools.push(database);
  const connection = Object.assign(database, {
    connection: database,
    beginTransaction: vi.fn().mockResolvedValue(undefined), commit: vi.fn().mockResolvedValue(undefined),
    rollback: vi.fn().mockResolvedValue(undefined), release: vi.fn(),
    query: vi.fn<Pool['query']>()
      .mockResolvedValue([[], []])
      .mockResolvedValueOnce([[{ ...row, ...overrides }] as RowDataPacket[], []])
      .mockResolvedValueOnce([eventRows as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ name: 'Authenticated actor' }] as RowDataPacket[], []]),
    execute: vi.fn<Pool['execute']>().mockResolvedValue([{ constructor: { name: 'ResultSetHeader' }, insertId: 21, affectedRows: 1, fieldCount: 0, info: '', serverStatus: 0, warningStatus: 0, changedRows: 0 }, []]),
  });
  vi.spyOn(database, 'getConnection').mockResolvedValue(connection);
  return { database, connection };
};
const request = (method = 'POST', action: Record<string, unknown> = {}) => {
  const req = new IncomingMessage(new Socket());
  req.method = method; req.headers = { 'content-type': 'application/json' };
  req.push(Buffer.from(JSON.stringify(action))); req.push(null);
  const res = new ServerResponse(req);
  const end = vi.spyOn(res, 'end').mockReturnValue(res);
  return { req, res, end };
};
const management = { notes: 'Cliente confirma', evidence: 'Conversation reference', confirmed: true };
const unlockVault = (req: IncomingMessage, res: ServerResponse, claims: { sub: string; role: string }) => {
  const token = 'test-session-token';
  req.headers.authorization = `Bearer ${token}`;
  unlockFinanceVault(res, claims as any, token);
  const header = res.getHeader('Set-Cookie');
  const cookies = Array.isArray(header) ? header : [String(header || '')];
  const finance = cookies.find(value => value.startsWith('radar_finance='));
  req.headers.cookie = finance ? finance.split(';')[0] : '';
};
const action = { version: 1, task: 'ack', outcome: 'completed', downpayment: [{ method: 'cash', amount: 100, receivedBy: 'Cash receiver', receipt: null }] };
const preparation = preparationSchema.parse({
  yardNotified: true, channel: 'call', failedCall: false, failedCallNotes: '', customerConfirmed: true,
  dateFrom: '2099-01-02', dateTo: '2099-01-04', balanceNotified: true, paymentMethodsNotified: true,
  corePlan: 'return_core', deliveryType: 'retiro_tienda', address: '', screenshots: [],
});
const acknowledged = [{ id: 1, order_id: 901, task: 'ack', outcome: 'completed', notes: 'Existing confirmation', evidence: '', actor_id: 7, created_at: new Date().toISOString() }];
const readyPhotos = ['/uploads/ready-1.jpg', '/uploads/ready-2.jpg', '/uploads/ready-3.jpg'];
const uploadedReadyPhotos = readyPhotos.map((photo) => ({ filename: photo.slice('/uploads/'.length), content_type: 'image/jpeg', user_id: 15 }));

describe('workflow API transactional enforcement', () => {
  beforeEach(() => { process.env.JWT_SECRET = 'test-secret'; });
  afterEach(() => { delete process.env.JWT_SECRET; });
  it('routes delegated tasks without exposing the seller task to the assignee or unassigned yard followup to the seller', async () => {
    for (const [actor, extra, expected] of [
      ['8', { followup_user_id: 8, followup_advisor: 'Delegated', status: 'Entregado', delivered_at: '2026-11-01T16:00:00Z' }, 1],
      ['7', { followup_user_id: 8, followup_advisor: 'Delegated', status: 'Entregado', delivered_at: '2026-11-01T16:00:00Z' }, 0],
      ['7', { is_yard_sale: 1, status: 'Entregado', delivered_at: '2026-11-01T16:00:00Z' }, 0],
      ['8', { followup_user_id: 8, status: 'Pagado', delivered_at: null }, 0],
    ] as const) {
      const { database, connection } = setup();
      connection.query.mockReset().mockResolvedValue([[], []]).mockResolvedValueOnce([[{ ...row, ...extra }] as RowDataPacket[], []]);
      const { req, res, end } = request('GET');
      await handleWorkflowRequest(req, res, '/api/workflow/tasks', { sub: actor, role: 'operator' }, database, vi.fn());
      expect(JSON.parse(String(end.mock.calls[0][0])).tasks).toHaveLength(expected);
    }
  });
  it('scopes Mi Trabajo Hoy to post-entrega, yard piece ready, listo_retiro/listo_despacho and reclamos', async () => {
    for (const [claims, url, extra, expected] of [
      [{ sub: '7', role: 'operator' }, '/api/workflow/tasks?operatorId=7', {}, 0],
      [{ sub: '1', role: 'admin' }, '/api/workflow/tasks?operatorId=7', {}, 0],
      [{ sub: '1', role: 'admin' }, '/api/workflow/tasks', {}, 0],
      [{ sub: '1', role: 'admin' }, '/api/workflow/tasks', { yard_piece_ready: 1 }, 1],
      [{ sub: '1', role: 'admin' }, '/api/workflow/tasks', { status: 'Listo para Retiro' }, 1],
      [{ sub: '1', role: 'admin' }, '/api/workflow/tasks', { status: 'Listo para Despacho' }, 1],
      [{ sub: '7', role: 'operator' }, '/api/workflow/tasks', { status: 'Listo para Retiro' }, 1],
      [{ sub: '1', role: 'admin' }, '/api/workflow/tasks?operatorId=9', { status: 'Entregado', delivered_at: '2026-11-01T16:00:00Z', followup_user_id: 9 }, 1],
      [{ sub: '1', role: 'admin' }, '/api/workflow/tasks?operatorId=7', { status: 'Entregado', delivered_at: '2026-11-01T16:00:00Z', followup_user_id: 9 }, 0],
      [{ sub: '7', role: 'operator' }, '/api/workflow/tasks?operatorId=9', { status: 'Entregado', delivered_at: '2026-11-01T16:00:00Z', followup_user_id: 9 }, 0],
      [{ sub: '7', role: 'operator' }, '/api/workflow/tasks', { status: 'Reclamo' }, 1],
    ] as const) {
      const { database, connection } = setup();
      connection.query.mockReset().mockResolvedValue([[], []]).mockResolvedValueOnce([[{ ...row, ...extra }] as RowDataPacket[], []]);
      const { req, res, end } = request('GET');
      req.url = url;
      await handleWorkflowRequest(req, res, '/api/workflow/tasks', claims, database, vi.fn());
      expect(JSON.parse(String(end.mock.calls[0][0])).tasks).toHaveLength(expected);
    }
  });
  it('allows only admin to assign an active advisor, with version lock and no commercial or milestone writes', async () => {
    const { database, connection } = setup();
    connection.query.mockReset().mockResolvedValue([[], []])
      .mockResolvedValueOnce([[{ ...row }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ id: 8 }] as RowDataPacket[], []]);
    const { req, res, end } = request('POST', { version: 1, advisorId: 8 });
    const broadcast = vi.fn();
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow/assignee', { sub: '1', role: 'admin' }, database, broadcast);
    expect(JSON.parse(String(end.mock.calls[0][0]))).toEqual({ ok: true, version: 2 });
    expect(connection.query.mock.calls[0][0]).toContain('FOR UPDATE');
    expect(connection.query.mock.calls[1][0]).toContain("role='operator' AND active=1 AND deleted_at IS NULL");
    expect(connection.execute.mock.calls.map(call => String(call[0]))).toEqual([
      expect.stringContaining('INSERT INTO order_followup_assignments'),
      expect.stringContaining('INSERT INTO audit_logs'),
      'UPDATE orders SET version=version+1 WHERE id=?',
    ]);
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledOnce();
  });
  it('rejects missing orders, stale assignment versions and inactive/invalid advisors without writes', async () => {
    for (const variant of [
      { orders: [], version: 1, message: /encontrada/ },
      { orders: [row], version: 2, message: /cambió/ },
      { orders: [row], version: 1, message: /activo/ },
    ]) {
      const { database, connection } = setup();
      connection.query.mockReset().mockResolvedValue([[], []]).mockResolvedValueOnce([variant.orders as RowDataPacket[], []]);
      const { req, res } = request('POST', { version: variant.version, advisorId: 8 });
      const broadcast = vi.fn();
      await expect(handleWorkflowRequest(req, res, '/api/orders/901/workflow/assignee', { sub: '1', role: 'admin' }, database, broadcast)).rejects.toThrow(variant.message);
      expect(connection.execute).not.toHaveBeenCalled();
      expect(connection.rollback).toHaveBeenCalledOnce();
      expect(broadcast).not.toHaveBeenCalled();
    }
  });
  it('blocks advisor assignment requests and restores the default using an audited reset', async () => {
    for (const role of ['operator', 'vendedor_yarda']) {
      const { database, connection } = setup();
      const { req, res } = request('POST', { version: 1, advisorId: 8 });
      await handleWorkflowRequest(req, res, '/api/orders/901/workflow/assignee', { sub: '7', role }, database, vi.fn());
      expect(res.statusCode).toBe(403);
      expect(connection.beginTransaction).not.toHaveBeenCalled();
    }
    const { database, connection } = setup();
    const { req, res } = request('POST', { version: 1, advisorId: null });
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow/assignee', { sub: '1', role: 'admin' }, database, vi.fn());
    expect(connection.execute.mock.calls[0]).toEqual(['DELETE FROM order_followup_assignments WHERE order_id=?', [901]]);
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('retains completed event credit for its actual actor after reassignment', async () => {
    const { database, connection } = setup();
    connection.query.mockReset().mockResolvedValue([[], []])
      .mockResolvedValueOnce([[{ ...row, status: 'Entregado', delivered_at: '2026-11-01T16:00:00Z', followup_user_id: 8, followup_advisor: 'Delegated' }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ ...acknowledged[0], order_id: '901', actor_name: 'Original seller' }] as RowDataPacket[], []]);
    const { req, res, end } = request('GET');
    await handleWorkflowRequest(req, res, '/api/workflow/tasks', { sub: '1', role: 'admin' }, database, vi.fn());
    const result = JSON.parse(String(end.mock.calls[0][0]));
    expect(result.operators.find((value: { userId: number }) => value.userId === 7)).toMatchObject({ completed: 1 });
    expect(result.operators.find((value: { userId: number }) => value.userId === 8)).toMatchObject({ completed: 0 });
  });
  it('stores optional conversation screenshots only after checking order ownership and image type', async () => {
    vi.setSystemTime(new Date('2026-11-05T16:00:00Z'));
    const events = ['ack', 'prepare', 'delivery'].map((task, i) => ({
      id: i + 1, task, outcome: 'completed', actor_id: 7, created_at: row.created_at, notes: 'Confirmed', evidence: 'Reference',
    }));
    for (const file of [null, { content_type: 'image/png', user_id: 8 }, { content_type: 'application/pdf', user_id: 7 }, { content_type: 'image/png', user_id: 7 }]) {
      const { database, connection } = setup({ status: 'Entregado', delivered_at: new Date('2026-11-01T16:00:00Z') }, events);
      connection.query.mockReset()
        .mockResolvedValueOnce([[{ ...row, status: 'Entregado', delivered_at: new Date('2026-11-01T16:00:00Z') }] as RowDataPacket[], []])
        .mockResolvedValueOnce([events as RowDataPacket[], []])
        .mockResolvedValueOnce([file ? [file] as RowDataPacket[] : [], []])
        .mockResolvedValue([[{ name: 'Authenticated actor' }] as RowDataPacket[], []]);
      const communication = { channel: 'whatsapp', warrantyWarningGiven: false, screenshots: ['/uploads/conversation.png'] };
      const { req, res } = request('POST', { version: 1, task: 'post_3', outcome: 'completed', notes: 'Cliente confirmó funcionamiento', confirmed: true,
        contactResult: 'sms_replied', partStatus: 'installed_ok', communication });
      const result = handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
      if (file?.content_type === 'image/png' && file.user_id === 7) {
        await result;
        expect(connection.query.mock.calls).toContainEqual([
          'SELECT content_type,user_id FROM uploaded_files WHERE filename=? AND order_id=?', ['conversation.png', '901'],
        ]);
        const insert = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_workflow_events'));
        expect(insert?.[1]).toContain(JSON.stringify({ format: 'followup-contact-v1', reference: '', communication }));
        expect(connection.commit).toHaveBeenCalledOnce();
      } else {
        await expect(result).rejects.toThrow(/imagen/);
        expect(connection.execute).not.toHaveBeenCalled();
        expect(connection.rollback).toHaveBeenCalledOnce();
      }
    }
  });
  it('persists written-only follow-up contacts as v2 without requiring uploaded audio or screenshots', async () => {
    vi.setSystemTime(new Date('2026-11-05T16:00:00Z'));
    const events = ['quote', 'ack', 'prepare', 'delivery'].map((task, i) => ({
      id: i + 1, order_id: 901, task, outcome: 'completed', actor_id: 7, actor_name: 'Actor',
      created_at: row.created_at, notes: 'Confirmed', evidence: 'Reference',
    }));
    const { database, connection } = setup({ status: 'Entregado', delivered_at: new Date('2026-11-01T16:00:00Z') }, events);
    const communication = { channel: 'call', warrantyWarningGiven: true };
    const { req, res, end } = request('POST', {
      version: 1, task: 'post_3', outcome: 'completed', notes: 'Cliente confirmó instalación por llamada',
      confirmed: true, contactResult: 'answered', partStatus: 'installed_ok', communication,
    });
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ version: 2, eventId: '21' });
    expect(connection.query.mock.calls.some(call => String(call[0]).includes('uploaded_files'))).toBe(false);
    expect(connection.query.mock.calls.every(call => !String(call[0]).includes('audio'))).toBe(true);
    const insert = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_workflow_events'));
    expect(insert?.[1]).toContain(JSON.stringify({ format: 'followup-contact-v2', reference: '', communication }));
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('INSERT INTO followup_evidence'))).toBe(false);
    const contact = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_delivery_followups'));
    expect(contact?.[1]).toEqual(expect.arrayContaining(['901', 'Authenticated actor', 'call', 'answered', 'installed_ok', 1, null]));
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('INSERT INTO call_register'))).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('followup_closed_at'))).toBe(true);
    for (const call of connection.execute.mock.calls) {
      if (Array.isArray(call[1])) expect(call[1]).not.toContain(undefined);
    }
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('rejects forged actors, impossible dates, invalid task and stale input shapes', () => {
    expect(workflowActionSchema.safeParse({ ...action, actorId: 8 }).success).toBe(false);
    expect(workflowActionSchema.safeParse({ ...action, nextDueDate: '2026-02-31' }).success).toBe(false);
    expect(workflowActionSchema.safeParse({ ...action, task: 'arbitrary' }).success).toBe(false);
    expect(workflowActionSchema.safeParse({ ...action, version: 0 }).success).toBe(false);
    expect(workflowActionSchema.safeParse({ ...action, confirmationPolicy: 'preapproved' }).success).toBe(false);
  });
  it('records the authenticated actor and commits only after evidence and version are checked', async () => {
    const { database, connection } = setup();
    const { req, res, end } = request('POST', action);
    const broadcast = vi.fn();
    expect(await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, broadcast)).toBe(true);
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ version: 2, eventId: '21' });
    const insert = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_workflow_events'));
    expect(insert?.[1]).toContain('Authenticated actor');
    expect(insert?.[1]).not.toContain('Assigned operator');
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(connection.rollback).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledOnce();
    for (const call of connection.execute.mock.calls) {
      if (Array.isArray(call[1])) expect(call[1]).not.toContain(undefined);
    }
  });
  it('rolls back ownership, version and evidence failures without writes or success notifications', async () => {
    for (const variant of [
      { user: 8, body: action }, { user: 7, body: { ...action, version: 2 } },
      { user: 7, body: { ...action, downpayment: [{ ...action.downpayment[0], amount: 99 }] } }, { user: 7, body: { ...action, task: 'prepare', downpayment: undefined, ...management } },
    ]) {
      const { database, connection } = setup();
      const { req, res } = request('POST', variant.body);
      const broadcast = vi.fn();
      await expect(handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: String(variant.user), role: 'operator' }, database, broadcast)).rejects.toThrow();
      expect(connection.execute).not.toHaveBeenCalled();
      expect(connection.rollback).toHaveBeenCalledOnce();
      expect(connection.release).toHaveBeenCalledOnce();
      expect(broadcast).not.toHaveBeenCalled();
    }
  });
  it('surfaces storage failures and never acknowledges uncommitted actions', async () => {
    const { database, connection } = setup();
    connection.execute.mockRejectedValueOnce(new Error('Database write failed'));
    const { req, res } = request('POST', action);
    const broadcast = vi.fn();
    await expect(handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'admin' }, database, broadcast)).rejects.toThrow('Database write failed');
    expect(connection.commit).not.toHaveBeenCalled();
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(broadcast).not.toHaveBeenCalled();
  });
  it('filters the operator queue by authenticated ID, not an advisor name', async () => {
    const { database, connection } = setup({ status: 'En Preparación', workflow_step: 2, yard_piece_ready: 1 }, acknowledged);
    const { req, res, end } = request('GET');
    await handleWorkflowRequest(req, res, '/api/workflow/tasks', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(connection.query.mock.calls[0][0]).toContain('o.user_id=?');
    expect(connection.query.mock.calls[0][1]).toEqual([7, 7, 7]);
    const result = JSON.parse(String(end.mock.calls[0][0]));
    expect(result.tasks[0].order.userId).toBe(7);
    expect(result.operators).toEqual([]);
  });
  it('blocks direct workflow and delivery edits while preserving unrelated edits and old orders', async () => {
    const { connection } = setup();
    const prev = row as RowDataPacket;
    await expect(enforceWorkflowUpdate(connection as PoolConnection, prev, { status: 'pagado', workflowStep: 2 })).rejects.toThrow(/etapas/);
    await expect(enforceWorkflowUpdate(connection as PoolConnection, prev, { status: 'entregado', workflowStep: 1 })).rejects.toThrow(/flujo/);
    await expect(enforceWorkflowUpdate(connection as PoolConnection, prev, { status: 'pagado', workflowStep: 1 })).resolves.toBeUndefined();
    await expect(enforceWorkflowUpdate(connection as PoolConnection, { ...prev, created_at: new Date('2026-10-20T12:00:00Z') } as RowDataPacket, { status: 'entregado', workflowStep: 4 })).rejects.toThrow(/flujo/);
  });
  it('exposes supervisor objectives separately from attempts and external blocks', async () => {
    vi.setSystemTime(new Date('2026-11-05T16:00:00Z'));
    const { database } = setup({ yard_piece_ready: 1 }, [{
      id: 1, order_id: 901, task: 'quote', outcome: 'completed', actor_id: 7, actor_name: 'Actor',
      created_at: new Date('2026-10-22T16:00:00Z'), task_due_date: new Date('2026-10-22T00:00:00Z'),
      notes: 'Confirmed', evidence: 'Reference',
    }, {
      id: 2, order_id: 901, task: 'ack', outcome: 'blocked', actor_id: 7, actor_name: 'Actor',
      created_at: new Date('2026-11-05T16:00:00Z'), next_due_date: new Date('2026-11-06T00:00:00Z'), blocked_by: 'Inventario',
      notes: 'Waiting', evidence: '', next_action: 'Revisar pieza',
    }]);
    const { req, res, end } = request('GET');
    await handleWorkflowRequest(req, res, '/api/workflow/tasks', { sub: '7', role: 'admin' }, database, vi.fn());
    const data = JSON.parse(String(end.mock.calls[0][0]));
    expect(data.operators[0]).toMatchObject({ completed: 1, onTime: 1, blocked: 1, escalated: 0, overdue: 0 });
    expect(data.tasks[0].bucket).toBe('blocked');
  });
  it('preserves historical contacts without fabricating their stage evidence', async () => {
    const { database, connection } = setup();
    connection.query.mockReset().mockResolvedValueOnce([[row] as RowDataPacket[], []]).mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([[{ id: 1, operator_name: 'Historical actor', notes: 'Historical contact', created_at: row.created_at }] as RowDataPacket[], []]);
    const { req, res, end } = request('GET');
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'admin' }, database, vi.fn());
    const data = JSON.parse(String(end.mock.calls[0][0]));
    expect(data.events).toEqual([]);
    expect(data.contacts[0].actor).toBe('Historical actor');
    expect(data.tasks[0].task).toBe('ack');
  });
  it('requires all earlier objectives before preparation and ready states', async () => {
    for (const status of ['en_preparacion', 'listo_retiro', 'en_camino']) {
      const { connection } = setup();
      connection.query.mockReset().mockResolvedValue([[], []]);
      await expect(enforceWorkflowUpdate(connection, { ...row, status: 'Cotización' } as RowDataPacket, { status })).rejects.toThrow(/flujo/);
    }
  });
  it('records status reactivation and case-resolution reopenings with a new review date', async () => {
    for (const status of ['Entregado', 'Reclamo', 'Cancelado']) {
      const { connection } = setup();
      connection.query.mockReset().mockResolvedValue([[{ name: 'Authenticated actor' }] as RowDataPacket[], []]);
      await recordWorkflowReopening(connection, { ...row, status } as RowDataPacket, 'en_preparacion', { sub: '7', role: 'admin' });
      expect(connection.execute).toHaveBeenCalledOnce();
      expect(connection.execute.mock.calls[0][0]).toContain("'reopened'");
      expect(connection.execute.mock.calls[0][1]).toContain(status === 'Cancelado' ? 'ack' : 'prepare');
    }
  });
  it('completes delivery in the same transaction and never changes an existing original warranty date', async () => {
    const deliveredAt = new Date('2026-11-01T16:00:00Z');
    const events = ['quote', 'ack', 'prepare'].map((task, i) => ({
      id: i + 1, order_id: 901, task, outcome: 'completed', actor_id: 7, actor_name: 'Actor',
      created_at: row.created_at, notes: 'Confirmed', evidence: 'Reference',
    }));
    const { database, connection } = setup({ status: 'Listo para Retiro', delivered_at: deliveredAt }, events);
    const { req, res } = request('POST', { ...action, task: 'delivery', downpayment: undefined, ...management });
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'admin' }, database, vi.fn());
    const delivery = connection.execute.mock.calls.find(call => String(call[0]).includes('warranty_started=1'));
    expect(delivery?.[1]).toContain('2026-11-01 16:00:00');
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('mirrors verified post-delivery actions to existing contact reporting without claiming a WhatsApp send', async () => {
    vi.setSystemTime(new Date('2026-11-05T16:00:00Z'));
    const events = ['quote', 'ack', 'prepare', 'delivery'].map((task, i) => ({
      id: i + 1, order_id: 901, task, outcome: 'completed', actor_id: 7, actor_name: 'Actor',
      created_at: row.created_at, notes: 'Confirmed', evidence: 'Reference',
    }));
    const { database, connection } = setup({ status: 'Entregado', delivered_at: new Date('2026-11-01T16:00:00Z') }, events);
    connection.query.mockReset().mockResolvedValue([[], []])
      .mockResolvedValueOnce([[{ ...row, status: 'Entregado', delivered_at: new Date('2026-11-01T16:00:00Z') }] as RowDataPacket[], []])
      .mockResolvedValueOnce([events as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ content_type: 'image/png', user_id: 7 }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ name: 'Authenticated actor' }] as RowDataPacket[], []]);
    const { req, res } = request('POST', { ...action, task: 'post_3', downpayment: undefined, ...management, evidence: undefined, contactResult: 'sms_replied', partStatus: 'installed_ok', communication: { channel: 'whatsapp', warrantyWarningGiven: false, screenshots: ['/uploads/chat.png'] } });
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('INSERT INTO order_delivery_followups'))).toBe(true);
    const contact = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_delivery_followups'));
    expect(contact?.[1]).toContain('whatsapp');
    const recorded = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_workflow_events'));
    expect(Array.isArray(recorded?.[1]) && recorded[1].some((value: unknown) => typeof value === 'string' && value.includes('followup-contact-v1'))).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('whatsapp_dispatched)') && String(call[0]).includes('0)'))).toBe(true);
    const evidence = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO followup_evidence'));
    expect(evidence?.[1]).toEqual(expect.arrayContaining(['901', 'post_3', 21, 'whatsapp', 'message_screenshot', '/uploads/chat.png', 7]));
    const closure = connection.execute.mock.calls.find(call => String(call[0]).includes('followup_closed_at'));
    expect(String(closure?.[0])).toContain('followup_closed_reason');
    expect(closure?.[1]).toEqual([7, '901']);
    const voidPenalty = connection.execute.mock.calls.find(call => String(call[0]).includes("UPDATE order_penalties") && String(call[0]).includes("status='void'"));
    expect(voidPenalty).toBeDefined();
    expect(voidPenalty?.[1]).toEqual(['901']);
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('rejects missing channel, contradictory message results and missing warning before writing', async () => {
    vi.setSystemTime(new Date('2026-11-05T16:00:00Z'));
    const events = ['ack', 'prepare', 'delivery'].map((task, i) => ({
      id: i + 1, task, outcome: 'completed', actor_id: 7, actor_name: 'Actor', created_at: row.created_at, notes: 'Confirmed', evidence: 'Reference',
    }));
    for (const communication of [undefined, { channel: 'sms', warrantyWarningGiven: false }, { channel: 'call', warrantyWarningGiven: false }]) {
      const { database, connection } = setup({ status: 'Entregado', delivered_at: new Date('2026-11-01T16:00:00Z') }, events);
      const { req, res } = request('POST', { version: 1, task: 'post_3', outcome: 'completed', ...management,
        contactResult: 'answered', partStatus: 'not_installed', scheduledAt: '2026-11-06T18:00:00Z', communication });
      await expect(handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn())).rejects.toThrow();
      expect(connection.execute).not.toHaveBeenCalled();
      expect(connection.rollback).toHaveBeenCalledOnce();
    }
  });
  it('records unanswered WhatsApp without overwriting the previously confirmed piece state', async () => {
    vi.setSystemTime(new Date('2026-11-05T16:00:00Z'));
    const events = ['ack', 'prepare', 'delivery'].map((task, i) => ({
      id: i + 1, task, outcome: 'completed', actor_id: 7, created_at: row.created_at, notes: 'Confirmed', evidence: 'Reference',
    }));
    const { database, connection } = setup({ status: 'Entregado', delivered_at: new Date('2026-11-01T16:00:00Z') }, events);
    connection.query.mockResolvedValueOnce([[{ part_status: 'installed_ok' }] as RowDataPacket[], []]);
    const { req, res } = request('POST', { version: 1, task: 'post_3', outcome: 'no_response', notes: 'Sent actual WhatsApp without reply',
      nextAction: 'Contact again', nextDueDate: '2026-11-06', contactResult: 'sms_sent', communication: { channel: 'whatsapp', warrantyWarningGiven: false } });
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    const contact = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_delivery_followups'));
    expect(contact?.[1]).toContain('installed_ok');
    expect(contact?.[1]).toContain('whatsapp');
  });
  it('rejects unknown persisted statuses, unavailable orders and inappropriate methods', async () => {
    expect(() => workflowOrderFromRow({ ...row, status: 'bad' } as RowDataPacket)).toThrow();
    const { database, connection } = setup();
    connection.query.mockReset().mockResolvedValue([[], []]);
    const missing = request('GET');
    await expect(handleWorkflowRequest(missing.req, missing.res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn())).rejects.toThrow(/no encontrada/);
    const unsupported = request('DELETE');
    await handleWorkflowRequest(unsupported.req, unsupported.res, '/api/workflow/tasks', { sub: '7', role: 'admin' }, database, vi.fn());
    expect(unsupported.res.statusCode).toBe(405);
    const unrelated = request('GET');
    expect(await handleWorkflowRequest(unrelated.req, unrelated.res, '/api/customers', { sub: '7', role: 'admin' }, database, vi.fn())).toBe(false);
  });
  it('does not let an administrator reactivate a terminal order through the generic editor', async () => {
    const { connection } = setup();
    connection.query.mockReset().mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([[{ name: 'Authenticated actor' }] as RowDataPacket[], []]);
    await expect(enforceWorkflowUpdate(connection, { ...row, status: 'Cancelado' } as RowDataPacket, { status: 'pagado', workflowStep: 1 }, { sub: '7', role: 'admin' })).rejects.toThrow(/flujo/);
    expect(connection.execute).not.toHaveBeenCalled();
  });
  it('allows deposit status without manual quotation evidence, but rejects duplicate quotation management', async () => {
    const { connection } = setup();
    connection.query.mockReset().mockResolvedValue([[], []]);
    await expect(enforceWorkflowUpdate(connection, { ...row, status: 'Cotización' } as RowDataPacket, { status: 'pagado' })).rejects.toThrow(/flujo/);
    const { database, connection: mutation } = setup();
    const { req, res } = request('POST', { ...action, task: 'quote', downpayment: undefined, ...management });
    await expect(handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn())).rejects.toThrow(/etapa/);
    expect(mutation.execute).not.toHaveBeenCalled();
  });
  it('maps the original quotation agent separately from the current assignee', () => {
    expect(workflowOrderFromRow({ ...row, quote_created_by: 'Original agent' } as RowDataPacket)).toMatchObject({
      advisor: 'Assigned operator', quoteCreatedBy: 'Original agent', createdAt: row.created_at.toISOString(),
    });
    expect(workflowOrderFromRow(row as RowDataPacket)).toHaveProperty('quoteCreatedBy', null);
  });
  it('documents downpayment with actor/date only and never modifies cash balances or ledger', async () => {
    const { database, connection } = setup();
    const { req, res } = request('POST', action);
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    const statements = connection.execute.mock.calls.map(call => String(call[0])).join('\n');
    expect(statements).toContain('downpayment_details');
    expect(statements).not.toMatch(/INSERT INTO finance_movements|down_payment=|effective_at=/);
    expect(statements).not.toContain('created_at');
    expect(connection.execute.mock.calls[0][1]).toContain(JSON.stringify(action.downpayment));
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('preapproves a snapshotted Paid confirmation without inventing evidence or an authenticated actor', async () => {
    const policy = { confirmation_policy: 'preapproved', confirmation_policy_at: new Date('2026-11-05T16:00:00Z') };
    const { database, connection } = setup(policy);
    connection.query.mockReset().mockResolvedValueOnce([[{ ...row, ...policy }] as RowDataPacket[], []]).mockResolvedValue([[], []]);
    const { req, res, end } = request('GET');
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    const body = JSON.parse(String(end.mock.calls[0][0]));
    expect(body.order).toMatchObject({ status: 'pagado', paid: 100, confirmationPolicy: 'preapproved' });
    expect(body.tasks[0].task).toBe('prepare'); expect(body.events).toEqual([]);
    expect(connection.execute).not.toHaveBeenCalled();
    const attempt = setup(policy);
    const post = request('POST', action);
    await expect(handleWorkflowRequest(post.req, post.res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, attempt.database, vi.fn())).rejects.toThrow(/etapa/);
    expect(attempt.connection.execute).not.toHaveBeenCalled();
  });
  it('documents pending historical confirmation with the same deposit payload without duplicating money or changing rollout history', async () => {
    const { database, connection } = setup({ confirmation_policy: 'legacy', confirmation_policy_at: new Date('2026-11-05T16:00:00Z') });
    const { req, res } = request('POST', action);
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(res.statusCode).toBe(201);
    expect(connection.execute.mock.calls[0][1]).toContain(JSON.stringify(action.downpayment));
    expect(connection.execute.mock.calls[0][1]).toContain('Downpayment existente documentado; no se agregó dinero al acumulado.');
    expect(connection.execute.mock.calls.map(call => call[0]).join('\n')).not.toMatch(/finance_movements|down_payment=|order_confirmation_rollout|scheduled_pickup_at=/);
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('rejects the outdated pending historical confirmation payload without fabricating a completed step', async () => {
    const { database, connection } = setup({ confirmation_policy: 'legacy' });
    const { req, res } = request('POST', { version: 1, task: 'ack', outcome: 'completed', ...management, nextDueDate: '2099-01-01' });
    await expect(handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn())).rejects.toThrow();
    expect(connection.execute).not.toHaveBeenCalled();
    expect(connection.rollback).toHaveBeenCalledOnce();
  });
  it('validates receipt scope/type/owner before committing, without inventing trusted uploads', async () => {
    for (const file of [null, { content_type: 'application/pdf', user_id: 7 }, { content_type: 'image/png', user_id: 8 }]) {
      const { database, connection } = setup();
      connection.query.mockReset()
        .mockResolvedValueOnce([[row] as RowDataPacket[], []]).mockResolvedValueOnce([[], []])
        .mockResolvedValueOnce([file ? [file] as RowDataPacket[] : [], []]);
      const { req, res } = request('POST', { ...action, downpayment: [{ ...action.downpayment[0], method: 'zelle', receipt: '/uploads/receipt.png' }] });
      await expect(handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn())).rejects.toThrow(/comprobante/);
      expect(connection.execute).not.toHaveBeenCalled();
      expect(connection.rollback).toHaveBeenCalledOnce();
      expect(connection.query.mock.calls[2][1]).toEqual(['receipt.png', '901']);
    }
    const { database, connection } = setup();
    connection.query.mockReset().mockResolvedValueOnce([[row] as RowDataPacket[], []]).mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([[{ content_type: 'image/png', user_id: 7 }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ name: 'Actor' }] as RowDataPacket[], []]);
    const { req, res } = request('POST', { ...action, downpayment: [{ amount: 100, method: 'card', receipt: '/uploads/receipt.png' }] });
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('moves quotation to Paid atomically when its existing advance is documented, without collecting it twice', async () => {
    const { database, connection } = setup({ status: 'Cotización' });
    const { req, res } = request('POST', action);
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(connection.execute.mock.calls.find(call => String(call[0]) === 'UPDATE orders SET status=? WHERE id=?')?.[1]).toEqual(['Pagado', '901']);
    expect(connection.execute.mock.calls.filter(call => String(call[0]).includes('INSERT INTO status_orders'))).toHaveLength(1);
    expect(connection.execute.mock.calls.map(call => call[0]).join('\n')).not.toMatch(/finance_movements|down_payment=|core_fee=/);
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('requires verified preparation and synchronizes pickup or delivery status, date range and address in one transaction', async () => {
    for (const deliveryType of ['retiro_tienda', 'envio_domicilio'] as const) {
      const { database, connection } = setup({}, acknowledged);
      const ready = { ...preparation, deliveryType, address: deliveryType === 'envio_domicilio' ? '123 Test Street, Test City' : '' };
      const { req, res } = request('POST', { version: 1, task: 'prepare', outcome: 'completed', preparation: ready });
      await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
      expect(connection.execute.mock.calls.find(call => String(call[0]) === 'UPDATE orders SET status=? WHERE id=?')?.[1])
        .toEqual([deliveryType === 'envio_domicilio' ? 'Listo para Despacho' : 'Listo para Retiro', '901']);
      expect(connection.execute.mock.calls.find(call => String(call[0]).includes('SET preparation_details='))?.[1])
        .toEqual([JSON.stringify(ready), deliveryType === 'envio_domicilio', deliveryType === 'envio_domicilio', ready.address, '2099-01-02 16:00:00', '901']);
      expect(connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_workflow_events'))?.[1]).toContain(JSON.stringify(ready));
      expect(connection.execute.mock.calls.map(call => call[0]).join('\n')).not.toMatch(/finance_movements|core_receipts|warranty_started|down_payment=/);
      expect(connection.commit).toHaveBeenCalledOnce();
    }
  });
  it('validates every SMS screenshot belongs to the order and authenticated uploader before changing status', async () => {
    const sms = { ...preparation, channel: 'sms', failedCall: true, failedCallNotes: 'No respondió la llamada', screenshots: ['/uploads/first.png', '/uploads/second.png'] };
    for (const valid of [false, true]) {
      const { database, connection } = setup({}, acknowledged);
      connection.query.mockReset().mockResolvedValueOnce([[row] as RowDataPacket[], []]).mockResolvedValueOnce([acknowledged as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ content_type: 'image/png', user_id: 7 }] as RowDataPacket[], []])
        .mockResolvedValueOnce([valid ? [{ content_type: 'image/png', user_id: 7 }] as RowDataPacket[] : [], []])
        .mockResolvedValueOnce([[{ name: 'Actor' }] as RowDataPacket[], []]);
      const { req, res } = request('POST', { version: 1, task: 'prepare', outcome: 'completed', preparation: sms });
      const run = handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
      if (valid) { await run; expect(connection.commit).toHaveBeenCalledOnce(); }
      else { await expect(run).rejects.toThrow(/comprobante/); expect(connection.execute).not.toHaveBeenCalled(); expect(connection.rollback).toHaveBeenCalledOnce(); }
      expect(connection.query.mock.calls[3][1]).toEqual(['second.png', '901']);
    }
  });
  it('persists confirmed new-style appointments without the artificial 16:00 pickup time and records schedule history', async () => {
    const confirmedPrep = preparationSchema.parse({
      ...preparation, appointmentStatus: 'confirmed', appointmentDate: '2099-01-05', appointmentTime: '10:30',
      customerNotes: 'Cliente confirmó hora por llamada',
    });
    const { database, connection } = setup({}, acknowledged);
    const { req, res } = request('POST', { version: 1, task: 'prepare', outcome: 'completed', preparation: confirmedPrep });
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(connection.execute.mock.calls.find(call => String(call[0]) === 'UPDATE orders SET status=? WHERE id=?')?.[1])
      .toEqual(['Listo para Retiro', '901']);
    const update = connection.execute.mock.calls.find(call => String(call[0]).includes('appointment_status=?'));
    expect(String(update?.[0])).toContain('scheduled_pickup_at=NULL');
    expect(String(update?.[0])).toContain('scheduled_pickup_date=?');
    expect(String(update?.[0])).toContain('scheduled_pickup_time=?');
    expect(String(update?.[0])).toContain('appointment_confirmed_at=CURRENT_TIMESTAMP');
    expect(String(update?.[0])).toContain('appointment_confirmed_by=?');
    expect(String(update?.[0])).toContain('appointment_change_reason=?');
    expect(update?.[1]).toEqual([
      JSON.stringify(confirmedPrep), false, false, '', '2099-01-05', '10:30', 'confirmed',
      7, 'Cliente confirmó hora por llamada', '901',
    ]);
    expect(JSON.stringify(update?.[1])).not.toContain('16:00:00');
    const history = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_schedule_history'));
    expect(String(history?.[0])).toContain("'workflow'");
    expect(history?.[1]).toEqual([
      '901', 'confirmed', null, null, null, '2099-01-05', null, '10:30',
      'retiro_tienda', 'Cliente confirmó hora por llamada', 7, 'Authenticated actor',
    ]);
    const event = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_workflow_events'));
    expect(event?.[1]).toContain(JSON.stringify(confirmedPrep));
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('keeps pending new-style appointments in preparation with pending_confirmation audit history', async () => {
    const pendingPrep = preparationSchema.parse({
      ...preparation, appointmentStatus: 'pending_confirmation', appointmentDate: '2099-01-07', appointmentTime: '11:00',
    });
    const { database, connection } = setup({}, acknowledged);
    const { req, res } = request('POST', { version: 1, task: 'prepare', outcome: 'completed', preparation: pendingPrep });
    await handleWorkflowRequest(req, res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(connection.execute.mock.calls.some(call => String(call[0]) === 'UPDATE orders SET status=? WHERE id=?')).toBe(false);
    const update = connection.execute.mock.calls.find(call => String(call[0]).includes('appointment_status=?'));
    expect(String(update?.[0])).toContain('scheduled_pickup_at=NULL');
    expect(String(update?.[0])).toContain('appointment_confirmed_at=NULL');
    expect(String(update?.[0])).toContain('appointment_confirmed_by=NULL');
    expect(update?.[1]).toEqual([
      JSON.stringify(pendingPrep), false, false, '', '2099-01-07', '11:00', 'pending_confirmation',
      null, '901',
    ]);
    const history = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT INTO order_schedule_history'));
    expect(history?.[1]).toEqual([
      '901', 'pending_confirmation', null, null, null, '2099-01-07', null, '11:00',
      'retiro_tienda', null, 7, 'Authenticated actor',
    ]);
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('never promotes an unanswered/blocked preparation or downgrades an already delivered historical order', async () => {
    const blocked = setup({}, acknowledged);
    const post = request('POST', { version: 1, task: 'prepare', outcome: 'blocked', notes: 'Esperar al cliente', nextAction: 'Volver a contactar', blockedBy: 'Cliente', nextDueDate: '2099-01-01' });
    await handleWorkflowRequest(post.req, post.res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, blocked.database, vi.fn());
    expect(blocked.connection.execute.mock.calls.map(call => call[0]).join('\n')).not.toContain('SET status=');
    const delivered = setup({ status: 'Entregado', delivered_at: '2026-10-25T16:00:00Z' }, acknowledged);
    const prepare = request('POST', { version: 1, task: 'prepare', outcome: 'completed', preparation });
    await expect(handleWorkflowRequest(prepare.req, prepare.res, '/api/orders/901/workflow', { sub: '7', role: 'operator' }, delivered.database, vi.fn())).rejects.toThrow(/etapa/);
    expect(delivered.connection.execute).not.toHaveBeenCalled();
  });
  it('allows only admin to mark yard piece ready, notifies advisor and admins and records audit', async () => {
    const { database, connection } = setup();
    connection.query.mockReset()
      .mockResolvedValueOnce([[{
        id: 901, version: 1, order_code: 'ORD-901', status: 'Pagado', yard_piece_ready: 0,
        user_id: 12, product_type: 'Engine', stock_nr: 'A-12', year: 2020, brand: 'Toyota', model: 'Camry',
        customer_name: 'Test Customer',
      }] as RowDataPacket[], []])
      .mockResolvedValueOnce([uploadedReadyPhotos as RowDataPacket[], []])
      .mockResolvedValueOnce([[
        { phone: '+15550001', is_admin: 1 },
        { phone: '+15550002', is_admin: 0 },
        { phone: '+15550001', is_admin: 0 },
      ] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ name: 'Admin Uno' }] as RowDataPacket[], []]);
    const op = request('POST');
    const opDenied = await handleWorkflowRequest(op.req, op.res, '/api/orders/901/yard-ready', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(opDenied).toBe(true);
    expect(op.res.statusCode).toBe(403);
    expect(connection.execute).not.toHaveBeenCalled();

    const admin = request('POST', { version: 1, photos: readyPhotos });
    const adminAllowed = await handleWorkflowRequest(admin.req, admin.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, database, vi.fn());
    expect(adminAllowed).toBe(true);
    expect(admin.res.statusCode).toBe(200);
    const readyUpdate = connection.execute.mock.calls.find(call => String(call[0]).includes('SET yard_piece_ready=1'));
    expect(String(readyUpdate?.[0])).toContain('yard_ready_photos=?');
    expect(JSON.parse(String(readyUpdate?.[1]?.[1]))).toEqual(readyPhotos);
    const outbox = connection.execute.mock.calls.filter(call => String(call[0]).includes('notification_outbox'));
    expect(outbox).toHaveLength(5);
    const payloads = outbox.map(call => JSON.parse(String(call[1]?.[0])));
    expect(payloads.filter(payload => payload.mediaType === 'image')).toHaveLength(3);
    expect(payloads.filter(payload => payload.mediaType === 'image').every(payload =>
      payload.to === '+15550001' && payload.text === '' && String(payload.mediaUrl).includes('/media/patio/')
    )).toBe(true);
    expect(payloads.filter(payload => !payload.mediaType).map(payload => payload.to).sort()).toEqual(['+15550001', '+15550002']);
    expect(payloads.find(payload => payload.mediaType !== 'image' && payload.to === '+15550002')?.text).toContain('PIEZA LISTA EN YARDA');
    expect(outbox.every(call => String(call[0]).includes('dedupe_key'))).toBe(true);
    expect(JSON.parse(String(admin.end.mock.calls[0][0]))).toMatchObject({
      yardPieceReady: true, notifiedRecipients: 2, photosQueued: 3, yardReadyPhotos: readyPhotos,
    });
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('lets an admin mark a yard piece ready without photos using the owner notification', async () => {
    const { database, connection } = setup();
    connection.query.mockReset()
      .mockResolvedValueOnce([[{
        id: 901, version: 1, order_code: 'ORD-901', status: 'Pagado', yard_piece_ready: 0,
        user_id: 12, product_type: 'Engine', stock_nr: 'A-12', year: 2020, brand: 'Toyota', model: 'Camry',
        customer_name: 'Test Customer',
      }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[
        { phone: '+15550001', is_admin: 1 },
        { phone: '+15550002', is_admin: 0 },
      ] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ name: 'Admin Uno' }] as RowDataPacket[], []]);
    const admin = request('POST', { version: 1, photos: [], ownerNotifiedReady: true });
    const handled = await handleWorkflowRequest(admin.req, admin.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, database, vi.fn());
    expect(handled).toBe(true);
    expect(admin.res.statusCode).toBe(200);
    expect(JSON.parse(String(admin.end.mock.calls[0][0]))).toMatchObject({
      yardPieceReady: true, notifiedRecipients: 2, photosQueued: 0, yardReadyPhotos: [], ownerNotifiedReady: true,
    });
    const readyUpdate = connection.execute.mock.calls.find(call => String(call[0]).includes('SET yard_piece_ready=1'));
    expect(JSON.parse(String(readyUpdate?.[1]?.[1]))).toEqual([]);
    const audits = connection.execute.mock.calls.filter(call => String(call[0]).includes('INSERT INTO audit_logs'));
    const ownerAudit = audits.find(call => String(call[0]).includes('YARD_PIECE_READY_OWNER_AUTHORIZED'));
    expect(ownerAudit).toBeTruthy();
    expect(JSON.parse(String(ownerAudit?.[1]?.[3]))).toMatchObject({
      orderCode: 'ORD-901', ownerName: 'José Rodríguez', ownerNotificationConfirmed: true, photosCount: 0,
    });
    const outbox = connection.execute.mock.calls.filter(call => String(call[0]).includes('notification_outbox'));
    expect(outbox).toHaveLength(2);
    const payloads = outbox.map(call => JSON.parse(String(call[1]?.[0])));
    expect(payloads.some(payload => payload.mediaType === 'image')).toBe(false);
    const adminText = payloads.find(payload => payload.to === '+15550001')?.text || '';
    expect(adminText).toContain('notificación del dueño (José Rodríguez)');
    expect(adminText).not.toContain('verificada con fotos');
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('rejects owner-notification photo bypass for non-admins and invalid flags', async () => {
    const nonAdmin = setup();
    const nonAdminReq = request('POST', { version: 1, photos: [], ownerNotifiedReady: true });
    await expect(handleWorkflowRequest(nonAdminReq.req, nonAdminReq.res, '/api/orders/901/yard-ready', { sub: '15', role: 'vendedor_yarda' }, nonAdmin.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(nonAdmin.connection.query).not.toHaveBeenCalled();
    expect(nonAdmin.connection.execute).not.toHaveBeenCalled();

    const invalidFlag = setup();
    const invalidReq = request('POST', { version: 1, photos: [], ownerNotifiedReady: 'yes' });
    await expect(handleWorkflowRequest(invalidReq.req, invalidReq.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, invalidFlag.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(invalidFlag.connection.query).not.toHaveBeenCalled();

    const invalidPhotos = setup();
    invalidPhotos.connection.query.mockReset()
      .mockResolvedValueOnce([[{
        id: 901, version: 1, order_code: 'ORD-901', status: 'Pagado', yard_piece_ready: 0,
        user_id: 12, product_type: 'Engine', year: 2020, brand: 'Toyota', model: 'Camry',
        customer_name: 'Test Customer',
      }] as RowDataPacket[], []]);
    const invalidPhotosReq = request('POST', { version: 1, photos: ['/uploads/a.jpg', '/uploads/a.jpg'], ownerNotifiedReady: true });
    await expect(handleWorkflowRequest(invalidPhotosReq.req, invalidPhotosReq.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, invalidPhotos.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(invalidPhotos.connection.execute).not.toHaveBeenCalled();
  });
  it('requires 3 to 10 valid uploaded photos before confirming a yard piece ready', async () => {
    for (const photos of [undefined, readyPhotos.slice(0, 2), [...readyPhotos, readyPhotos[0]], Array.from({ length: 11 }, (_, i) => `/uploads/photo-${i}.jpg`)]) {
      const { database, connection } = setup();
      connection.query.mockReset().mockResolvedValue([[], []]).mockResolvedValueOnce([[{
        id: 901, version: 1, order_code: 'ORD-901', status: 'Pagado', yard_piece_ready: 0,
        user_id: 12, product_type: 'Engine', year: 2020, brand: 'Toyota', model: 'Camry',
        customer_name: 'Test Customer',
      }] as RowDataPacket[], []]);
      const req = request('POST', photos === undefined ? { version: 1 } : { version: 1, photos });
      await expect(handleWorkflowRequest(req.req, req.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, database, vi.fn()))
        .rejects.toMatchObject({ statusCode: 400 });
      expect(connection.execute).not.toHaveBeenCalled();
      expect(connection.commit).not.toHaveBeenCalled();
    }

    const forgedSetup = setup();
    forgedSetup.connection.query.mockReset().mockResolvedValue([[], []])
      .mockResolvedValueOnce([[{
        id: 901, version: 1, order_code: 'ORD-901', status: 'Pagado', yard_piece_ready: 0,
        user_id: 12, product_type: 'Engine', year: 2020, brand: 'Toyota', model: 'Camry',
        customer_name: 'Test Customer',
      }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ filename: 'ready-1.jpg', content_type: 'image/jpeg', user_id: 7 }] as RowDataPacket[], []]);
    const forged = request('POST', { version: 1, photos: readyPhotos });
    await expect(handleWorkflowRequest(forged.req, forged.res, '/api/orders/901/yard-ready', { sub: '15', role: 'vendedor_yarda' }, forgedSetup.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(forgedSetup.connection.execute).not.toHaveBeenCalled();
  });
  it('clears an active auction search when the piece is found and marked ready', async () => {
    const { database, connection } = setup();
    connection.query.mockReset()
      .mockResolvedValueOnce([[{
        id: 901, version: 1, order_code: 'ORD-901', status: 'Pagado', yard_piece_ready: 0,
        user_id: 12, product_type: 'Engine', stock_nr: 'B-04', year: 2020, brand: 'Toyota', model: 'Camry',
        customer_name: 'Test Customer',
        workflow_data: JSON.stringify({
          yardPieceUnavailable: true,
          yardPieceUnavailableReason: 'No encontrada en patio',
          yardPieceUnavailableAt: '2026-11-10T10:00:00.000Z',
        }),
      }] as RowDataPacket[], []])
      .mockResolvedValueOnce([uploadedReadyPhotos as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ phone: '+15550001', is_admin: 1 }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ name: 'Admin Uno' }] as RowDataPacket[], []]);

    const admin = request('POST', { version: 1, photos: readyPhotos });
    const broadcast = vi.fn();
    await handleWorkflowRequest(admin.req, admin.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, database, broadcast);

    expect(admin.res.statusCode).toBe(200);
    const readyUpdate = connection.execute.mock.calls.find(call => String(call[0]).includes('SET yard_piece_ready=1'));
    expect(String(readyUpdate?.[0])).toContain('auction_search_active=0');
    expect(String(readyUpdate?.[0])).toContain('yard_ready_photos=?');
    const savedWorkflow = JSON.parse(String(readyUpdate?.[1]?.[2]));
    expect(savedWorkflow).toMatchObject({
      yardPieceUnavailable: false,
      yardPieceUnavailableReason: 'No encontrada en patio',
      yardPieceUnavailableResolvedBy: 1,
    });
    expect(connection.execute.mock.calls.some(call =>
      String(call[0]).includes('status_orders') && String(call[1]?.[2]).includes('Pieza localizada')
    )).toBe(true);
    expect(JSON.parse(String(admin.end.mock.calls[0][0]))).toMatchObject({ resolvedUnavailable: true });
    expect(broadcast).toHaveBeenCalledWith('order:updated', expect.objectContaining({
      action: 'YARD_PIECE_READY',
      auctionActive: false,
      yardPieceUnavailable: false,
    }));
  });
  it('allows only admin to revert a yard-ready piece and records timeline and audit', async () => {
    const { database, connection } = setup();
    connection.query.mockReset().mockResolvedValueOnce([[{
      id: 901,
      version: 2,
      order_code: 'ORD-901',
      status: 'Pagado',
      yard_piece_ready: 1,
      yard_piece_ready_at: '2026-11-13T00:00:00.000Z',
    }] as RowDataPacket[], []]);

    for (const role of ['operator', 'vendedor_yarda']) {
      const denied = request('POST', { version: 2 });
      await handleWorkflowRequest(denied.req, denied.res, '/api/orders/901/revert-yard-ready', { sub: '7', role }, database, vi.fn());
      expect(denied.res.statusCode).toBe(403);
    }
    expect(connection.execute).not.toHaveBeenCalled();

    const admin = request('POST', { version: 2 });
    const broadcast = vi.fn();
    const allowed = await handleWorkflowRequest(admin.req, admin.res, '/api/orders/901/revert-yard-ready', { sub: '1', role: 'admin' }, database, broadcast);
    expect(allowed).toBe(true);
    expect(admin.res.statusCode).toBe(200);
    expect(JSON.parse(String(admin.end.mock.calls[0][0]))).toEqual({ ok: true, yardPieceReady: false, alreadyPending: false });
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('SET yard_piece_ready=0'))).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('status_orders'))).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('YARD_PIECE_READY_REVERTED'))).toBe(true);
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledWith('order:updated', expect.objectContaining({
      orderId: 901,
      action: 'YARD_PIECE_READY_REVERTED',
      yardPieceReady: false,
    }));
  });
  it('lets an admin clear a legacy yard-ready piece without moving an order out of preparation', async () => {
    const { database, connection } = setup();
    connection.query.mockReset().mockResolvedValueOnce([[{
      id: 901,
      version: 2,
      order_code: 'ORD-901',
      status: 'En Preparación',
      yard_piece_ready: 1,
      yard_piece_ready_at: '2026-11-13T00:00:00.000Z',
    }] as RowDataPacket[], []]);

    const denied = request('POST', { version: 2 });
    await handleWorkflowRequest(denied.req, denied.res, '/api/orders/901/revert-yard-ready', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(denied.res.statusCode).toBe(403);
    expect(connection.execute).not.toHaveBeenCalled();

    const admin = request('POST', { version: 2 });
    const broadcast = vi.fn();
    await handleWorkflowRequest(admin.req, admin.res, '/api/orders/901/revert-yard-ready', { sub: '1', role: 'admin' }, database, broadcast);
    expect(admin.res.statusCode).toBe(200);
    expect(JSON.parse(String(admin.end.mock.calls[0][0]))).toEqual({ ok: true, yardPieceReady: false, alreadyPending: false });
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('SET yard_piece_ready=0'))).toBe(true);
    expect(connection.execute.mock.calls.some(call =>
      String(call[0]).includes('status_orders') && String(call[1]?.[2]).includes('permanece en preparación')
    )).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('YARD_PIECE_READY_REVERTED'))).toBe(true);
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledWith('order:updated', expect.objectContaining({
      action: 'YARD_PIECE_READY_REVERTED',
      yardPieceReady: false,
    }));
  });
  it('allows office roles to acknowledge a yard-ready piece and records audit', async () => {
    const notReady = setup({ status: 'Pagado', yard_piece_ready: 0 });
    const notReadyReq = request('POST');
    await expect(handleWorkflowRequest(notReadyReq.req, notReadyReq.res, '/api/orders/901/yard-ready-ack', { sub: '7', role: 'operator' }, notReady.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(notReady.connection.execute).not.toHaveBeenCalled();

    const denied = setup({ status: 'Pagado', yard_piece_ready: 1 });
    const deniedReq = request('POST');
    await handleWorkflowRequest(deniedReq.req, deniedReq.res, '/api/orders/901/yard-ready-ack', { sub: '7', role: 'vendedor_yarda' }, denied.database, vi.fn());
    expect(deniedReq.res.statusCode).toBe(403);
    expect(denied.connection.beginTransaction).not.toHaveBeenCalled();

    for (const role of ['admin', 'operator']) {
      const { database, connection } = setup({ status: 'Pagado', yard_piece_ready: 1 });
      const { req, res, end } = request('POST');
      const broadcast = vi.fn();
      await handleWorkflowRequest(req, res, '/api/orders/901/yard-ready-ack', { sub: '7', role }, database, broadcast);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ ok: true, alreadyAcknowledged: false });
      expect(connection.execute.mock.calls.some(call =>
        String(call[0]).includes('yard_piece_ready_ack_at=?') && String(call[0]).includes('yard_piece_ready_ack_by=?')
      )).toBe(true);
      expect(connection.execute.mock.calls.some(call => String(call[0]).includes('YARD_PIECE_READY_ACKNOWLEDGED'))).toBe(true);
      expect(connection.commit).toHaveBeenCalledOnce();
      expect(broadcast).toHaveBeenCalledWith('order:updated', expect.objectContaining({
        action: 'YARD_PIECE_READY_ACKNOWLEDGED',
      }));
    }
  });
  it('returns an existing yard-ready acknowledgement without writing again', async () => {
    const { database, connection } = setup({
      status: 'Pagado',
      yard_piece_ready: 1,
      yard_piece_ready_ack_at: '2026-11-12T10:00:00Z',
    });
    const { req, res, end } = request('POST');
    const broadcast = vi.fn();
    await handleWorkflowRequest(req, res, '/api/orders/901/yard-ready-ack', { sub: '7', role: 'operator' }, database, broadcast);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ ok: true, alreadyAcknowledged: true });
    expect(connection.execute).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  });
  it('rejects stale, out-of-stage or already-pending yard reverts without writing', async () => {
    const stale = setup({ status: 'Pagado', yard_piece_ready: 1, version: 3 });
    const staleReq = request('POST', { version: 2 });
    await expect(handleWorkflowRequest(staleReq.req, staleReq.res, '/api/orders/901/revert-yard-ready', { sub: '1', role: 'admin' }, stale.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(stale.connection.execute).not.toHaveBeenCalled();
    expect(stale.connection.rollback).toHaveBeenCalledOnce();

    const delivered = setup({ status: 'Entregado', yard_piece_ready: 1 });
    const deliveredReq = request('POST', { version: 1 });
    await expect(handleWorkflowRequest(deliveredReq.req, deliveredReq.res, '/api/orders/901/revert-yard-ready', { sub: '1', role: 'admin' }, delivered.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(delivered.connection.execute).not.toHaveBeenCalled();

    const pending = setup({ status: 'Pagado', yard_piece_ready: 0 });
    const pendingReq = request('POST', { version: 1 });
    await handleWorkflowRequest(pendingReq.req, pendingReq.res, '/api/orders/901/revert-yard-ready', { sub: '1', role: 'admin' }, pending.database, vi.fn());
    expect(pendingReq.res.statusCode).toBe(200);
    expect(JSON.parse(String(pendingReq.end.mock.calls[0][0]))).toMatchObject({ yardPieceReady: false, alreadyPending: true });
    expect(pending.connection.execute).not.toHaveBeenCalled();
  });
  it('requires both operator confirmations before marking a piece unavailable', async () => {
    for (const body of [
      { reason: 'No encontrada en anaqueles', version: 1, searchedAndNotFound: true },
      { reason: 'No encontrada en anaqueles', version: 1, consultedJoseRodriguez: true },
      { reason: 'No encontrada en anaqueles', version: 1, consultedJoseRodriguez: 'true', searchedAndNotFound: 1 },
    ]) {
      const { database, connection } = setup();
      const missing = request('POST', body);
      await expect(handleWorkflowRequest(missing.req, missing.res, '/api/orders/901/yard-unavailable', { sub: '15', role: 'vendedor_yarda' }, database, vi.fn()))
        .rejects.toMatchObject({ statusCode: 400 });
      expect(connection.query).not.toHaveBeenCalled();
      expect(connection.execute).not.toHaveBeenCalled();
    }
  });
  it('allows vendedor_yarda and admin to mark yard piece unavailable with both confirmations, activates auction search and notifies admins directly', async () => {
    const { database, connection } = setup();
    connection.query.mockReset()
      .mockResolvedValueOnce([[{
        id: 901,
        version: 1,
        order_code: 'ORD-901',
        status: 'Pagado',
        user_id: 12,
        workflow_data: null,
        product_type: 'Motor',
        year: 2012,
        brand: 'Toyota',
        model: 'Camry',
        customer_name: 'Ana Ruiz',
      }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ phone: '04141234567' }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ name: 'Luis Pérez' }] as RowDataPacket[], []]);

    const op = request('POST', { reason: 'No encontrada en anaqueles', version: 1 });
    const opDenied = await handleWorkflowRequest(op.req, op.res, '/api/orders/901/yard-unavailable', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(opDenied).toBe(true);
    expect(op.res.statusCode).toBe(403);
    expect(connection.execute).not.toHaveBeenCalled();

    const yardWorker = request('POST', {
      reason: 'No encontrada en inventario físico',
      version: 1,
      consultedJoseRodriguez: true,
      searchedAndNotFound: true,
    });
    const broadcastMock = vi.fn();
    const yardAllowed = await handleWorkflowRequest(yardWorker.req, yardWorker.res, '/api/orders/901/yard-unavailable', { sub: '15', role: 'vendedor_yarda' }, database, broadcastMock);
    expect(yardAllowed).toBe(true);
    expect(yardWorker.res.statusCode).toBe(200);
    const responseBody = JSON.parse(String(yardWorker.end.mock.calls[0][0]));
    expect(responseBody).toMatchObject({
      ok: true,
      auctionActive: true,
      yardPieceUnavailable: true,
      reason: 'No encontrada en inventario físico',
      notifiedRecipients: 1,
      textQueued: 1,
    });
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('auction_search_active=1'))).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('status_orders'))).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('YARD_PIECE_UNAVAILABLE'))).toBe(true);

    const updateCall = connection.execute.mock.calls.find(call => String(call[0]).includes('auction_search_active=1'));
    expect(JSON.parse(String(updateCall?.[1]?.[0]))).toMatchObject({
      yardPieceUnavailable: true,
      yardPieceUnavailableConsultedJoseRodriguez: true,
      yardPieceUnavailableSearchedAndNotFound: true,
    });
    const auditCall = connection.execute.mock.calls.find(call => String(call[0]).includes('YARD_PIECE_UNAVAILABLE'));
    expect(JSON.parse(String(auditCall?.[1]?.[3]))).toMatchObject({
      confirmations: { consultedJoseRodriguez: true, searchedAndNotFound: true },
    });

    const directAdminCall = connection.execute.mock.calls.find(call =>
      String(call[0]).includes('INSERT IGNORE INTO notification_outbox') && String(call[1]?.[0]).includes('+584141234567')
    );
    expect(directAdminCall).toBeTruthy();
    const adminPayload = JSON.parse(String(directAdminCall?.[1]?.[0]));
    expect(adminPayload.to).toBe('+584141234567');
    expect(adminPayload.text).toContain('José Rodríguez');
    expect(adminPayload.text).toContain('Buscó la pieza en el patio y no la encontró');
    expect(adminPayload.text).toContain('Orden: #ORD-901');
    expect(String(directAdminCall?.[1]?.[1])).toMatch(/^yard-unavailable:901:v1:admin:/);

    const channelCall = connection.execute.mock.calls.find(call =>
      String(call[0]).includes('INSERT INTO notification_outbox (payload) VALUES (?)')
    );
    const channelEvent = JSON.parse(String(channelCall?.[1]?.[0]));
    expect(channelEvent).toMatchObject({ kind: 'event', eventKey: 'BUSQUEDA_SUBASTAS' });
    expect(channelEvent.messageText).toContain('José Rodríguez');
    expect(connection.query.mock.calls.some(call => String(call[0]).includes("role='admin'"))).toBe(true);
    expect(connection.query.mock.calls.some(call => String(call[0]).includes('phone, name FROM users WHERE id=?'))).toBe(false);
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(broadcastMock).toHaveBeenCalledWith('order:updated', expect.objectContaining({
      orderId: 901,
      action: 'YARD_PIECE_UNAVAILABLE',
      auctionActive: true,
      yardPieceUnavailable: true,
      consultedJoseRodriguez: true,
      searchedAndNotFound: true,
    }));
  });
  it('rejects stale or out-of-stage yard confirmations without writing', async () => {
    const stale = setup({ status: 'Pagado', yard_piece_ready: 0, version: 2 });
    const staleReq = request('POST', { version: 1 });
    await expect(handleWorkflowRequest(staleReq.req, staleReq.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, stale.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(stale.connection.execute).not.toHaveBeenCalled();
    expect(stale.connection.rollback).toHaveBeenCalledOnce();

    const delivered = setup({ status: 'Entregado', yard_piece_ready: 0 });
    const deliveredReq = request('POST', { version: 1 });
    await expect(handleWorkflowRequest(deliveredReq.req, deliveredReq.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, delivered.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(delivered.connection.execute).not.toHaveBeenCalled();

    for (const status of ['En Preparación', 'Reclamo']) {
      const legacy = setup({ status, yard_piece_ready: 0 });
      const legacyReq = request('POST', { version: 1 });
      await expect(handleWorkflowRequest(legacyReq.req, legacyReq.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, legacy.database, vi.fn()))
        .rejects.toMatchObject({ statusCode: 409 });
      expect(legacy.connection.execute).not.toHaveBeenCalled();
    }
  });
  it('treats an already-ready piece as an idempotent success and caps the unavailable reason', async () => {
    const ready = setup({ status: 'Pagado', yard_piece_ready: 1 });
    const readyReq = request('POST', { version: 1 });
    await handleWorkflowRequest(readyReq.req, readyReq.res, '/api/orders/901/yard-ready', { sub: '1', role: 'admin' }, ready.database, vi.fn());
    expect(readyReq.res.statusCode).toBe(200);
    expect(JSON.parse(String(readyReq.end.mock.calls[0][0]))).toMatchObject({ yardPieceReady: true, alreadyReady: true });
    expect(ready.connection.execute).not.toHaveBeenCalled();

    const longReason = setup({ status: 'Pagado', yard_piece_ready: 0 });
    const longReq = request('POST', { version: 1, reason: 'x'.repeat(501), consultedJoseRodriguez: true, searchedAndNotFound: true });
    await expect(handleWorkflowRequest(longReq.req, longReq.res, '/api/orders/901/yard-unavailable', { sub: '15', role: 'vendedor_yarda' }, longReason.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(longReason.connection.execute).not.toHaveBeenCalled();
  });
  it('notifies active advisors and admins when a claim replacement piece is ready', async () => {
    const { database, connection } = setup();
    connection.query.mockReset().mockResolvedValue([[], []])
      .mockResolvedValueOnce([[{
        id: 901,
        version: 1,
        order_code: 'ORD-901',
        status: 'Reclamo',
        user_id: 9,
        customer_id: 3,
        product_type: 'Motor',
        stock_nr: 'TST-01',
        brand: 'Nissan',
        model: 'Altima',
        year: 2012,
        claim_reason: 'Consumo de aceite',
        workflow_data: JSON.stringify({}),
      }] as RowDataPacket[], []])
      .mockResolvedValueOnce([uploadedReadyPhotos as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ first_name: 'Ana', last_name: 'Torres' }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ assigned_user_id: 6 }] as RowDataPacket[], []])
      .mockResolvedValueOnce([[
        { name: 'Admin Uno', phone: '584100000001', is_admin: 1 },
        { name: 'Asesor Dos', phone: '584100000003', is_admin: 0 },
      ] as RowDataPacket[], []])
      .mockResolvedValueOnce([[{ name: 'Operador Yarda' }] as RowDataPacket[], []]);

    const { req, res, end } = request('POST', { version: 1, photos: readyPhotos });
    const broadcast = vi.fn();
    await handleWorkflowRequest(req, res, '/api/orders/901/claim-ready', { sub: '15', role: 'vendedor_yarda' }, database, broadcast);

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({
      claimPieceReady: true, notifiedRecipients: 2, photosQueued: 3, claimReadyPhotos: readyPhotos,
    });
    const updateCall = connection.execute.mock.calls.find(call => String(call[0]).includes('UPDATE orders SET workflow_data=?, claim_ready_photos=?, version=version+1'));
    expect(updateCall).toBeDefined();
    expect(JSON.parse(String((updateCall?.[1] as unknown[])[1]))).toEqual(readyPhotos);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('INSERT INTO status_orders'))).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('CLAIM_REPLACEMENT_READY'))).toBe(true);
    const outbox = connection.execute.mock.calls.filter(call => String(call[0]).includes('notification_outbox'));
    expect(outbox).toHaveLength(5);
    const payloads = outbox.map(call => JSON.parse(String((call[1] as unknown[])[0])));
    expect(payloads.filter(payload => payload.mediaType === 'image')).toHaveLength(3);
    expect(payloads.filter(payload => payload.mediaType === 'image').every(payload =>
      payload.to === '+584100000001' && payload.text === '' && String(payload.mediaUrl).includes('/media/patio/')
    )).toBe(true);
    expect(payloads.filter(payload => !payload.mediaType).map(payload => payload.to).sort()).toEqual(['+584100000001', '+584100000003']);
    expect(payloads.find(payload => payload.mediaType !== 'image' && payload.to === '+584100000003')?.text).toContain('PIEZA DE CAMBIO LISTA');
    expect(broadcast).toHaveBeenCalledWith('order:updated', expect.objectContaining({ action: 'CLAIM_REPLACEMENT_READY', claimPieceReady: true }));
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('rejects claim replacement notifications for non-claims, stale versions and repeats without writing', async () => {
    const pagado = setup({ status: 'Pagado' });
    const wrongStatus = request('POST', { version: 1 });
    await expect(handleWorkflowRequest(wrongStatus.req, wrongStatus.res, '/api/orders/901/claim-ready', { sub: '15', role: 'vendedor_yarda' }, pagado.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(pagado.connection.execute).not.toHaveBeenCalled();

    const stale = setup({ status: 'Reclamo', version: 2 });
    const staleReq = request('POST', { version: 1 });
    await expect(handleWorkflowRequest(staleReq.req, staleReq.res, '/api/orders/901/claim-ready', { sub: '15', role: 'vendedor_yarda' }, stale.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(stale.connection.execute).not.toHaveBeenCalled();

    const ready = setup({ status: 'Reclamo', workflow_data: JSON.stringify({ claimPieceReady: true, claimPieceReadyAt: '2026-11-12T10:00:00.000Z' }) });
    const readyReq = request('POST', { version: 1 });
    await handleWorkflowRequest(readyReq.req, readyReq.res, '/api/orders/901/claim-ready', { sub: '15', role: 'vendedor_yarda' }, ready.database, vi.fn());
    expect(readyReq.res.statusCode).toBe(200);
    expect(JSON.parse(String(readyReq.end.mock.calls[0][0]))).toMatchObject({ alreadyReady: true, claimPieceReadyAt: '2026-11-12T10:00:00.000Z' });
    expect(ready.connection.execute).not.toHaveBeenCalled();
  });
  it('allows only admin to revert a claim replacement notification and records timeline and audit', async () => {
    const { database, connection } = setup({
      status: 'Reclamo',
      workflow_data: JSON.stringify({ claimPieceReady: true, claimPieceReadyAt: '2026-11-12T10:00:00.000Z', claimPieceReadyBy: 15 }),
      claim_ready_photos: JSON.stringify(readyPhotos),
    });

    for (const role of ['operator', 'vendedor_yarda']) {
      const denied = request('POST', { version: 1 });
      await handleWorkflowRequest(denied.req, denied.res, '/api/orders/901/revert-claim-ready', { sub: '7', role }, database, vi.fn());
      expect(denied.res.statusCode).toBe(403);
    }
    expect(connection.execute).not.toHaveBeenCalled();

    const admin = request('POST', { version: 1 });
    const broadcast = vi.fn();
    const allowed = await handleWorkflowRequest(admin.req, admin.res, '/api/orders/901/revert-claim-ready', { sub: '1', role: 'admin' }, database, broadcast);
    expect(allowed).toBe(true);
    expect(admin.res.statusCode).toBe(200);
    expect(JSON.parse(String(admin.end.mock.calls[0][0]))).toEqual({ ok: true, claimPieceReady: false, alreadyPending: false });
    const savedWorkflowCall = connection.execute.mock.calls.find(call => String(call[0]).includes('UPDATE orders SET workflow_data=?, claim_ready_photos=NULL, version=version+1'));
    expect(savedWorkflowCall).toBeDefined();
    const savedWorkflow = JSON.parse(String((savedWorkflowCall![1] as unknown[])[0]));
    expect(savedWorkflow.claimPieceReady).toBeUndefined();
    expect(savedWorkflow.claimPieceReadyAt).toBeUndefined();
    expect(savedWorkflow.claimPieceReadyRevertedBy).toBe(1);
    const auditCall = connection.execute.mock.calls.find(call => String(call[0]).includes('CLAIM_REPLACEMENT_READY_REVERTED'));
    expect(JSON.parse(String((auditCall?.[1] as unknown[])[3])).previousPhotos).toEqual(readyPhotos);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('INSERT INTO status_orders'))).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('CLAIM_REPLACEMENT_READY_REVERTED'))).toBe(true);
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(broadcast).toHaveBeenCalledWith('order:updated', expect.objectContaining({
      orderId: 901,
      action: 'CLAIM_REPLACEMENT_READY_REVERTED',
      claimPieceReady: false,
    }));
  });
  it('rejects claim replacement reverts for non-claims, stale versions and already-pending claims without writing', async () => {
    const pagado = setup({ status: 'Pagado', workflow_data: JSON.stringify({ claimPieceReady: true }) });
    const wrongStatus = request('POST', { version: 1 });
    await expect(handleWorkflowRequest(wrongStatus.req, wrongStatus.res, '/api/orders/901/revert-claim-ready', { sub: '1', role: 'admin' }, pagado.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(pagado.connection.execute).not.toHaveBeenCalled();
    expect(pagado.connection.rollback).toHaveBeenCalledOnce();

    const stale = setup({ status: 'Reclamo', version: 2, workflow_data: JSON.stringify({ claimPieceReady: true }) });
    const staleReq = request('POST', { version: 1 });
    await expect(handleWorkflowRequest(staleReq.req, staleReq.res, '/api/orders/901/revert-claim-ready', { sub: '1', role: 'admin' }, stale.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(stale.connection.execute).not.toHaveBeenCalled();

    const pending = setup({ status: 'Reclamo', workflow_data: JSON.stringify({}) });
    const pendingReq = request('POST', { version: 1 });
    await handleWorkflowRequest(pendingReq.req, pendingReq.res, '/api/orders/901/revert-claim-ready', { sub: '1', role: 'admin' }, pending.database, vi.fn());
    expect(pendingReq.res.statusCode).toBe(200);
    expect(JSON.parse(String(pendingReq.end.mock.calls[0][0]))).toMatchObject({ claimPieceReady: false, alreadyPending: true });
    expect(pending.connection.execute).not.toHaveBeenCalled();
  });
  it('allows only admin to verify downpayment and transitions order to Pagado', async () => {
    const { database, connection } = setup();
    connection.query.mockReset().mockResolvedValueOnce([[{ id: 901, version: 1, order_code: 'ORD-901', status: 'En Espera Confirmación' }] as RowDataPacket[], []]);
    const op = request('POST');
    const opDenied = await handleWorkflowRequest(op.req, op.res, '/api/orders/901/verify-downpayment', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(opDenied).toBe(true);
    expect(op.res.statusCode).toBe(403);

    const admin = request('POST');
    const adminClaims = { sub: '1', role: 'admin' };
    const adminLocked = await handleWorkflowRequest(admin.req, admin.res, '/api/orders/901/verify-downpayment', adminClaims, database, vi.fn());
    expect(adminLocked).toBe(true);
    expect(admin.res.statusCode).toBe(403);
    expect(JSON.parse(String(admin.end.mock.calls[0][0]))).toMatchObject({ code: 'FINANCE_LOCKED' });
    expect(connection.execute).not.toHaveBeenCalled();

    const adminUnlocked = request('POST');
    unlockVault(adminUnlocked.req, adminUnlocked.res, adminClaims);
    const adminAllowed = await handleWorkflowRequest(adminUnlocked.req, adminUnlocked.res, '/api/orders/901/verify-downpayment', adminClaims, database, vi.fn());
    expect(adminAllowed).toBe(true);
    expect(adminUnlocked.res.statusCode).toBe(200);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('downpayment_verified=1'))).toBe(true);
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes("status='Pagado'"))).toBe(true);
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it('returns bounded PBX metadata by order/phone suffix without exposing audio and allows every reader role', async () => {
    for (const role of ['admin', 'operator', 'marketing', 'dispatcher', 'rct']) {
      const { database, connection } = setup();
      connection.query.mockReset()
        .mockResolvedValueOnce([[{ id: 901, order_code: 'ORD-TEST', customer_id: 1, contact_phone: '555-123-4567', customer_phone: null }] as RowDataPacket[], []])
        .mockResolvedValueOnce([[
          { id: 5, direction: 'inbound', status: 'answered', started_at: '2026-11-05T15:00:00Z', duration_seconds: 42, answered_by_ext: '202', agent_name: 'Ana' },
          { id: 4, direction: 'outbound', status: 'missed', started_at: '2026-11-04T15:00:00Z', duration_seconds: 0, answered_by_ext: null, agent_name: null },
        ] as RowDataPacket[], []]);
      const { req, res, end } = request('GET');
      const broadcast = vi.fn();
      expect(await handleWorkflowRequest(req, res, '/api/orders/901/pbx-context', { sub: '3', role }, database, broadcast)).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(String(end.mock.calls[0][0]))).toEqual({
        calls: [
          { id: 5, direction: 'inbound', status: 'answered', startedAt: '2026-11-05T15:00:00.000Z', durationSeconds: 42, attendedBy: 'Ana', agentName: 'Ana' },
          { id: 4, direction: 'outbound', status: 'missed', startedAt: '2026-11-04T15:00:00.000Z', durationSeconds: 0, attendedBy: null, agentName: null },
        ],
        totalCalls: 2,
        lastCallAt: '2026-11-05T15:00:00.000Z',
        isRepeatCaller: true,
      });
      expect(broadcast).not.toHaveBeenCalled();
      const pbxQuery = String(connection.query.mock.calls[1][0]);
      expect(pbxQuery).toContain('FROM pbx_call_logs');
      expect(pbxQuery).toContain('LIMIT 10');
      expect(pbxQuery).not.toMatch(/recording_url|recording_mime_type|qa_result|transcript/);
      expect(connection.query.mock.calls[1][1]).toEqual(['901', 'ORD-TEST', 1, '%51234567']);
    }
  });
  it('denies PBX context to yard and unknown roles without querying and validates method/order', async () => {
    for (const role of ['vendedor_yarda', 'guest']) {
      const { database, connection } = setup();
      const { req, res } = request('GET');
      expect(await handleWorkflowRequest(req, res, '/api/orders/901/pbx-context', { sub: '15', role }, database, vi.fn())).toBe(true);
      expect(res.statusCode).toBe(403);
      expect(connection.query).not.toHaveBeenCalled();
    }
    const method = setup();
    const post = request('POST', {});
    await handleWorkflowRequest(post.req, post.res, '/api/orders/901/pbx-context', { sub: '3', role: 'marketing' }, method.database, vi.fn());
    expect(post.res.statusCode).toBe(405);
    expect(method.connection.query).not.toHaveBeenCalled();
    const missing = setup();
    missing.connection.query.mockReset().mockResolvedValueOnce([[], []]);
    const empty = request('GET');
    await expect(handleWorkflowRequest(empty.req, empty.res, '/api/orders/901/pbx-context', { sub: '3', role: 'marketing' }, missing.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 404 });
  });
  it('degrades PBX context to an empty safe payload when metadata is unavailable or times out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failed = setup();
    const orderRow = { id: 901, order_code: 'ORD-TEST', customer_id: 1, contact_phone: '555-123-4567', customer_phone: null };
    failed.connection.query.mockReset()
      .mockResolvedValueOnce([[orderRow] as RowDataPacket[], []])
      .mockRejectedValueOnce(new Error('Table pbx_call_logs missing'));
    const first = request('GET');
    await handleWorkflowRequest(first.req, first.res, '/api/orders/901/pbx-context', { sub: '3', role: 'marketing' }, failed.database, vi.fn());
    expect(first.res.statusCode).toBe(200);
    expect(JSON.parse(String(first.end.mock.calls[0][0]))).toEqual({ calls: [], totalCalls: 0, lastCallAt: null, isRepeatCaller: false });

    vi.useFakeTimers();
    const hanging = setup();
    hanging.connection.query.mockReset()
      .mockResolvedValueOnce([[orderRow] as RowDataPacket[], []])
      .mockImplementationOnce(() => new Promise(() => {}));
    const second = request('GET');
    const run = handleWorkflowRequest(second.req, second.res, '/api/orders/901/pbx-context', { sub: '3', role: 'marketing' }, hanging.database, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await run).toBe(true);
    expect(second.res.statusCode).toBe(200);
    expect(JSON.parse(String(second.end.mock.calls[0][0]))).toEqual({ calls: [], totalCalls: 0, lastCallAt: null, isRepeatCaller: false });
    expect(warn).toHaveBeenCalled();
  });
});

describe('patio resend (Yard safety button)', () => {
  const SECRET = 'unit-test-secret-for-patio-resend-0123456789abcdef';
  const patioRow = {
    ...row,
    status: 'Pagado',
    year: 2007,
    brand: 'Nissan',
    model: 'Altima',
    product_type: 'Motor',
    product_specs: '2.5L',
    yard_compatibility: JSON.stringify({
      compatibilityList: 'Nissan Altima: 2007 y 2012',
      referenceImages: ['/uploads/uno.jpg', '/uploads/dos.png'],
    }),
  };
  beforeEach(() => { process.env.JWT_SECRET = SECRET; });
  afterEach(() => { delete process.env.JWT_SECRET; });
  const mockResendQueries = (connection: ReturnType<typeof setup>['connection'], orderRow: Record<string, unknown> | null, recent: Record<string, unknown>[] = []) => {
    connection.query.mockReset().mockResolvedValue([[], []])
      .mockResolvedValueOnce([(orderRow ? [orderRow] : []) as RowDataPacket[], []])
      .mockResolvedValueOnce([recent as RowDataPacket[], []]);
  };

  it('lets yard staff resend the patio message with fresh keys and an audit entry', async () => {
    const { database, connection } = setup();
    mockResendQueries(connection, patioRow);
    const { req, res, end } = request('POST');
    const handled = await handleWorkflowRequest(req, res, '/api/orders/901/resend-patio', { sub: '15', role: 'vendedor_yarda' }, database, vi.fn());

    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ ok: true, queued: true, textQueued: 1, photosQueued: 2 });

    const outbox = connection.execute.mock.calls.filter(call => String(call[0]).includes('INSERT IGNORE INTO notification_outbox'));
    expect(outbox).toHaveLength(3);
    outbox.forEach(call => expect(String((call[1] as unknown[])[1])).toMatch(/^patio:901:resend:[a-z0-9]+:(text|img):[a-f0-9]{32}$/));
    expect(connection.execute.mock.calls.some(call => String(call[0]).includes('YARD_PATIO_RESENT'))).toBe(true);
    expect(connection.commit).toHaveBeenCalledOnce();
  });

  it('rejects missing orders, out-of-stage orders, recent resends and orders without photos', async () => {
    const missing = setup();
    mockResendQueries(missing.connection, null);
    const missingReq = request('POST');
    await expect(handleWorkflowRequest(missingReq.req, missingReq.res, '/api/orders/901/resend-patio', { sub: '15', role: 'vendedor_yarda' }, missing.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(missing.connection.execute).not.toHaveBeenCalled();

    const delivered = setup();
    mockResendQueries(delivered.connection, { ...patioRow, status: 'Entregado' });
    const deliveredReq = request('POST');
    await expect(handleWorkflowRequest(deliveredReq.req, deliveredReq.res, '/api/orders/901/resend-patio', { sub: '1', role: 'admin' }, delivered.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(delivered.connection.execute).not.toHaveBeenCalled();

    const throttled = setup();
    mockResendQueries(throttled.connection, patioRow, [{ id: 5 }]);
    const throttledReq = request('POST');
    await expect(handleWorkflowRequest(throttledReq.req, throttledReq.res, '/api/orders/901/resend-patio', { sub: '15', role: 'vendedor_yarda' }, throttled.database, vi.fn()))
      .rejects.toMatchObject({ statusCode: 429 });
    expect(throttled.connection.execute).not.toHaveBeenCalled();

    const noPhotos = setup();
    mockResendQueries(noPhotos.connection, { ...patioRow, yard_compatibility: JSON.stringify({ compatibilityList: 'Nissan Altima', referenceImages: [] }) });
    const noPhotosReq = request('POST');
    await handleWorkflowRequest(noPhotosReq.req, noPhotosReq.res, '/api/orders/901/resend-patio', { sub: '15', role: 'vendedor_yarda' }, noPhotos.database, vi.fn());
    expect(noPhotosReq.res.statusCode).toBe(400);
    expect(JSON.parse(String(noPhotosReq.end.mock.calls[0][0])).message).toMatch(/fotos/i);
    expect(noPhotos.connection.execute).not.toHaveBeenCalled();
    expect(noPhotos.connection.rollback).toHaveBeenCalledOnce();
  });

  it('denies patio resends to office roles without touching the database', async () => {
    const { database, connection } = setup();
    const { req, res } = request('POST');
    const handled = await handleWorkflowRequest(req, res, '/api/orders/901/resend-patio', { sub: '7', role: 'operator' }, database, vi.fn());
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(403);
    expect(connection.beginTransaction).not.toHaveBeenCalled();
    expect(connection.execute).not.toHaveBeenCalled();
  });

  describe('shared yard session actor normalization', () => {
    const globalClaims = { sub: 'yard-global', role: 'vendedor_yarda', scope: 'yard_global' };
    const canonicalHash = (payload: unknown) => crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const globalUploadedPhotos = uploadedReadyPhotos.map(photo => ({ ...photo, user_id: 0 }));
    const assertNoNaN = (connection: ReturnType<typeof setup>['connection']) => {
      const args = connection.execute.mock.calls.flatMap(call => (call[1] as unknown[]) || []);
      expect(args.some(value => typeof value === 'number' && Number.isNaN(value))).toBe(false);
    };

    it('confirms yard-ready photos uploaded by the global session', async () => {
      const payload = { orderId: 901, version: 1 };
      const hash = canonicalHash(payload);
      const { database, connection } = setup();
      connection.query.mockReset()
        .mockResolvedValueOnce([[{
          id: 901, version: 1, order_code: 'ORD-2026-8232', status: 'Pagado', yard_piece_ready: 0,
          user_id: 12, product_type: 'Engine', stock_nr: '24MOO2', year: 2014, brand: 'Ford', model: 'Explorer',
          customer_name: 'Cliente Prueba',
        }] as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ user_id: 0, request_hash: hash, resource_id: null }] as RowDataPacket[], []])
        .mockResolvedValueOnce([globalUploadedPhotos as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ phone: '+15550001', is_admin: 1 }] as RowDataPacket[], []]);

      const { req, res, end } = request('POST', { version: 1, photos: readyPhotos, idempotencyKey: 'global-ready-1' });
      await handleWorkflowRequest(req, res, '/api/orders/901/yard-ready', globalClaims, database, vi.fn());

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ yardPieceReady: true, photosQueued: 3 });
      const idempotency = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT IGNORE INTO api_idempotency'));
      expect(idempotency?.[1]).toEqual(['yard-ready', 'global-ready-1', 0, hash]);
      const readyUpdate = connection.execute.mock.calls.find(call => String(call[0]).includes('SET yard_piece_ready=1'));
      expect(readyUpdate?.[1]?.[0]).toBeNull();
      const audit = connection.execute.mock.calls.find(call => String(call[0]).includes("'YARD_PIECE_READY'"));
      expect(audit?.[1]?.[0]).toBeNull();
      expect(audit?.[1]?.[1]).toBe('Personal de Patio');
      const outbox = connection.execute.mock.calls.find(call => String(call[0]).includes('notification_outbox'));
      expect(JSON.parse(String(outbox?.[1]?.[0])).text).toContain('Confirmada por: Personal de Patio');
      expect(connection.query.mock.calls.some(call => String(call[0]).includes('SELECT name FROM users'))).toBe(false);
      assertNoNaN(connection);
      expect(connection.commit).toHaveBeenCalledOnce();
    });

    it('reports a yard piece unavailable from the global session', async () => {
      const payload = { orderId: 901, version: 1 };
      const hash = canonicalHash(payload);
      const { database, connection } = setup();
      connection.query.mockReset()
        .mockResolvedValueOnce([[{
          id: 901, version: 1, order_code: 'ORD-901', status: 'Pagado', user_id: 12, workflow_data: null,
          product_type: 'Engine', year: 2014, brand: 'Ford', model: 'Explorer', customer_name: 'Cliente Prueba',
        }] as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ user_id: 0, request_hash: hash, resource_id: null }] as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ phone: '04141234567' }] as RowDataPacket[], []]);

      const { req, res, end } = request('POST', {
        version: 1,
        reason: 'No encontrada en patio',
        consultedJoseRodriguez: true,
        searchedAndNotFound: true,
        idempotencyKey: 'global-unavailable-1',
      });
      await handleWorkflowRequest(req, res, '/api/orders/901/yard-unavailable', globalClaims, database, vi.fn());

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ yardPieceUnavailable: true, notifiedRecipients: 1 });
      const idempotency = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT IGNORE INTO api_idempotency'));
      expect(idempotency?.[1]).toEqual(['yard-unavailable', 'global-unavailable-1', 0, hash]);
      const updateCall = connection.execute.mock.calls.find(call => String(call[0]).includes('auction_search_active=1'));
      expect(JSON.parse(String(updateCall?.[1]?.[0]))).toMatchObject({ yardPieceUnavailableBy: null });
      const audit = connection.execute.mock.calls.find(call => String(call[0]).includes("'YARD_PIECE_UNAVAILABLE'"));
      expect(audit?.[1]?.[0]).toBeNull();
      expect(audit?.[1]?.[1]).toBe('Personal de Patio');
      const directAdmin = connection.execute.mock.calls.find(call =>
        String(call[0]).includes('notification_outbox') && String(call[1]?.[0] ?? '').includes('+584141234567')
      );
      expect(JSON.parse(String(directAdmin?.[1]?.[0])).text).toContain('Reportada por: Personal de Patio');
      expect(connection.query.mock.calls.some(call => String(call[0]).includes('SELECT name FROM users WHERE id = ?'))).toBe(false);
      assertNoNaN(connection);
      expect(connection.commit).toHaveBeenCalledOnce();
    });

    it('notifies a claim replacement ready from the global session', async () => {
      const payload = { orderId: 901, version: 1 };
      const hash = canonicalHash(payload);
      const { database, connection } = setup();
      connection.query.mockReset()
        .mockResolvedValueOnce([[{
          id: 901, version: 1, order_code: 'ORD-901', status: 'Reclamo', user_id: 9, customer_id: 3,
          product_type: 'Motor', stock_nr: '24MOO2', brand: 'Ford', model: 'Explorer', year: 2014,
          claim_reason: 'Consumo de aceite', workflow_data: JSON.stringify({}),
        }] as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ user_id: 0, request_hash: hash, resource_id: null }] as RowDataPacket[], []])
        .mockResolvedValueOnce([globalUploadedPhotos as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ first_name: 'Ana', last_name: 'Torres' }] as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ assigned_user_id: 6 }] as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ name: 'Admin Uno', phone: '584100000001', is_admin: 1 }] as RowDataPacket[], []]);

      const { req, res, end } = request('POST', { version: 1, photos: readyPhotos, idempotencyKey: 'global-claim-1' });
      await handleWorkflowRequest(req, res, '/api/orders/901/claim-ready', globalClaims, database, vi.fn());

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(String(end.mock.calls[0][0]))).toMatchObject({ claimPieceReady: true, photosQueued: 3 });
      const idempotency = connection.execute.mock.calls.find(call => String(call[0]).includes('INSERT IGNORE INTO api_idempotency'));
      expect(idempotency?.[1]).toEqual(['claim-ready', 'global-claim-1', 0, hash]);
      const updateCall = connection.execute.mock.calls.find(call => String(call[0]).includes('SET workflow_data=?, claim_ready_photos=?'));
      expect(JSON.parse(String(updateCall?.[1]?.[0]))).toMatchObject({ claimPieceReady: true, claimPieceReadyBy: null });
      const audit = connection.execute.mock.calls.find(call => String(call[0]).includes("'CLAIM_REPLACEMENT_READY'"));
      expect(audit?.[1]?.[0]).toBeNull();
      expect(audit?.[1]?.[1]).toBe('Personal de Patio');
      const outbox = connection.execute.mock.calls.find(call => String(call[0]).includes('notification_outbox'));
      expect(JSON.parse(String(outbox?.[1]?.[0])).text).toContain('Confirmada por: Personal de Patio');
      expect(connection.query.mock.calls.some(call => String(call[0]).includes('SELECT name FROM users'))).toBe(false);
      assertNoNaN(connection);
      expect(connection.commit).toHaveBeenCalledOnce();
    });

    it('still rejects photos uploaded by a different numeric user', async () => {
      const payload = { orderId: 901, version: 1 };
      const { database, connection } = setup();
      connection.query.mockReset()
        .mockResolvedValueOnce([[{
          id: 901, version: 1, order_code: 'ORD-901', status: 'Pagado', yard_piece_ready: 0,
          user_id: 12, product_type: 'Engine', year: 2014, brand: 'Ford', model: 'Explorer', customer_name: 'Cliente Prueba',
        }] as RowDataPacket[], []])
        .mockResolvedValueOnce([[{ user_id: 0, request_hash: canonicalHash(payload), resource_id: null }] as RowDataPacket[], []])
        .mockResolvedValueOnce([uploadedReadyPhotos as RowDataPacket[], []]);

      const { req, res } = request('POST', { version: 1, photos: readyPhotos, idempotencyKey: 'global-ready-forged' });
      await expect(handleWorkflowRequest(req, res, '/api/orders/901/yard-ready', globalClaims, database, vi.fn()))
        .rejects.toMatchObject({ statusCode: 409 });
      expect(connection.execute.mock.calls.some(call => String(call[0]).includes('SET yard_piece_ready=1'))).toBe(false);
    });
  });
});
