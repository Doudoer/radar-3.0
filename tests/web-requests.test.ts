import type { Pool, RowDataPacket } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import {
  createWebRequest,
  getWebRequest,
  listWebRequests,
  normalizePhone,
  readWebRequestCounts,
  updateWebRequest,
  validateWebRequestPayload,
  type WebRequestInput,
} from '../src/server/webRequests';

describe('web request validation', () => {
  it('accepts a valid part lookup and keeps contact data', () => {
    const result = validateWebRequestPayload({
      type: 'part_lookup',
      customerName: '  Marco Rivera ',
      customerPhone: '(555) 234-8910',
      vehicle: '2019 Ford F-150',
      part: 'Alternador',
      oem: 'BL3Z-10346-A',
      fulfillment: 'will_call',
    });

    expect(result.ok).toBe(true);
    if (!('value' in result)) throw new Error('expected valid payload');
    expect(result.value.customerName).toBe('Marco Rivera');
    expect(result.value.customerPhone).toBe('(555) 234-8910');
    expect(result.value.fulfillment).toBe('will_call');
    expect(result.value.items).toEqual([]);
  });

  it('rejects unknown types, short names and invalid phones', () => {
    expect(validateWebRequestPayload({ type: 'other' }).ok).toBe(false);
    expect(validateWebRequestPayload({
      type: 'part_lookup', customerName: 'M', customerPhone: '5551234567', vehicle: 'X', part: 'Y',
    }).ok).toBe(false);
    expect(validateWebRequestPayload({
      type: 'part_lookup', customerName: 'Marco', customerPhone: '55512345', vehicle: 'X', part: 'Y',
    }).ok).toBe(false);
    expect(normalizePhone('(555) 234-8910')).toBe('(555) 234-8910');
    expect(normalizePhone('12345')).toBe('');
  });

  it('requires vehicle and part for lookups and validates email', () => {
    expect(validateWebRequestPayload({
      type: 'part_lookup', customerName: 'Marco', customerPhone: '5552348910',
    }).ok).toBe(false);
    expect(validateWebRequestPayload({
      type: 'part_lookup', customerName: 'Marco', customerPhone: '5552348910',
      vehicle: 'Camry', part: 'Faro', customerEmail: 'no-es-correo',
    }).ok).toBe(false);
  });

  it('sanitizes reservation items and rejects empty carts', () => {
    expect(validateWebRequestPayload({
      type: 'cart_reservation', customerName: 'Taller Rivera', customerPhone: '5552348910', items: [],
    }).ok).toBe(false);

    const result = validateWebRequestPayload({
      type: 'cart_reservation',
      customerName: 'Taller Rivera',
      customerPhone: '5552348910',
      fulfillment: 'freight',
      shippingAddress: ' 100 Main St  ',
      items: [
        { partId: 'p1', name: 'Motor 5.3L', oem: 'ABC', quantity: 500, unitPrice: 1800 },
        { name: '   ', quantity: 2 },
        { name: 'Transmisión', quantity: 0, unitPrice: -5 },
      ],
    });

    expect(result.ok).toBe(true);
    if (!('value' in result)) throw new Error('expected valid payload');
    expect(result.value.shippingAddress).toBe('100 Main St');
    expect(result.value.items).toHaveLength(2);
    expect(result.value.items[0].quantity).toBe(99);
    expect(result.value.items[1].quantity).toBe(1);
    expect(result.value.items[1].unitPrice).toBe(0);
  });

  it('requires donor context for yard pulls and drops unknown fulfillments', () => {
    expect(validateWebRequestPayload({
      type: 'yard_pull', customerName: 'Marco', customerPhone: '5552348910', part: 'Puerta',
    }).ok).toBe(false);

    const result = validateWebRequestPayload({
      type: 'yard_pull',
      customerName: 'Marco',
      customerPhone: '5552348910',
      part: 'Puerta delantera',
      donorInfo: 'Fila 12 · 2018 Honda Civic · VIN 19XFC2F59JE000001',
      fulfillment: 'drone',
    });

    expect(result.ok).toBe(true);
    if (!('value' in result)) throw new Error('expected valid payload');
    expect(result.value.fulfillment).toBeNull();
    expect(result.value.donorInfo).toContain('Fila 12');
  });

  it('rejects non-object payloads and non-string phones', () => {
    expect(validateWebRequestPayload(null).ok).toBe(false);
    expect(validateWebRequestPayload('texto').ok).toBe(false);
    expect(normalizePhone(null)).toBe('');
    expect(normalizePhone(5512345678)).toBe('');
  });

  it('ignores non-object item entries and coerces bad quantities', () => {
    const result = validateWebRequestPayload({
      type: 'cart_reservation',
      customerName: 'Taller Rivera',
      customerPhone: '5552348910',
      items: [null, 'texto', { name: '' }, { name: 'Bomba', quantity: 'abc', unitPrice: 'n/a' }],
    });

    expect(result.ok).toBe(true);
    if (!('value' in result)) throw new Error('expected valid payload');
    expect(result.value.items).toEqual([{ partId: undefined, name: 'Bomba', oem: undefined, quantity: 1, unitPrice: undefined }]);
  });
});

const rowFor = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 1,
    code: 'WEB-0001',
    type: 'part_lookup',
    customer_name: 'Marco Rivera',
    customer_phone: '5552348910',
    customer_email: null,
    vehicle: '2019 Ford F-150',
    part: 'Alternador',
    vin: null,
    oem: null,
    fulfillment: 'will_call',
    shipping_address: null,
    donor_info: null,
    message: null,
    items: null,
    status: 'nueva',
    admin_notes: null,
    assigned_user_id: null,
    order_id: null,
    created_at: new Date('2026-12-01T10:00:00Z'),
    updated_at: new Date('2026-12-02T10:00:00Z'),
    ...overrides,
  }) as RowDataPacket;

const sampleInput = (overrides: Partial<WebRequestInput> = {}): WebRequestInput => ({
  type: 'cart_reservation',
  customerName: 'Taller Rivera',
  customerPhone: '5552348910',
  customerEmail: null,
  vehicle: null,
  part: null,
  vin: null,
  oem: null,
  fulfillment: 'freight',
  shippingAddress: '100 Main St',
  donorInfo: null,
  message: 'Urgente',
  items: [{ name: 'Motor 5.3L', quantity: 1 }],
  ...overrides,
});

describe('web requests persistence', () => {
  it('maps rows with array, JSON string, invalid JSON and unusable items', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([[rowFor({ items: [{ name: 'Motor', quantity: 2 }] })], []])
      .mockResolvedValueOnce([[rowFor({ id: 2, items: JSON.stringify([{ name: 'Faro', quantity: 1 }]) })], []])
      .mockResolvedValueOnce([[rowFor({ id: 3, items: '{no-json' })], []])
      .mockResolvedValueOnce([[rowFor({ id: 4, items: { name: 'x' } })], []]);
    const pool = { query } as unknown as Pool;

    const first = await getWebRequest(pool, 1);
    expect(first?.items).toEqual([{ partId: undefined, name: 'Motor', oem: undefined, quantity: 2, unitPrice: undefined }]);
    expect(first?.createdAt).toBe('2026-12-01T10:00:00.000Z');

    const second = await getWebRequest(pool, 2);
    expect(second?.items).toHaveLength(1);
    expect(second?.items[0].name).toBe('Faro');

    const third = await getWebRequest(pool, 3);
    expect(third?.items).toEqual([]);

    const fourth = await getWebRequest(pool, 4);
    expect(fourth?.items).toEqual([]);
  });

  it('returns null when the request does not exist', async () => {
    const pool = { query: vi.fn().mockResolvedValue([[], []]) } as unknown as Pool;
    await expect(getWebRequest(pool, 99)).resolves.toBeNull();
  });

  it('tallies counts by status and ignores unknown statuses', async () => {
    const pool = {
      query: vi.fn().mockResolvedValue([[{ status: 'nueva', total: '2' }, { status: 'cerrada', total: 3 }, { status: 'archivada', total: '4' }], []]),
    } as unknown as Pool;

    await expect(readWebRequestCounts(pool)).resolves.toEqual({
      nueva: 2,
      contactada: 0,
      cotizada: 0,
      convertida: 0,
      cerrada: 3,
      total: 9,
    });
  });

  it('filters, clamps and paginates the request list', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([[rowFor()], []])
      .mockResolvedValueOnce([[{ status: 'nueva', total: 1 }], []]);
    const pool = { query } as unknown as Pool;

    const result = await listWebRequests(pool, {
      status: 'nueva',
      query: `  ${'x'.repeat(100)}  `,
      limit: 0,
      offset: -5,
    });

    expect(result.requests).toHaveLength(1);
    expect(result.counts.nueva).toBe(1);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('WHERE status = ? AND (code LIKE ?');
    expect(sql).toContain('LIMIT ? OFFSET ?');
    expect(params[0]).toBe('nueva');
    expect(String(params[1])).toBe(`%${'x'.repeat(80)}%`);
    expect(params[params.length - 2]).toBe(1);
    expect(params[params.length - 1]).toBe(0);
  });

  it('defaults to an unfiltered newest-first list', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([[rowFor()], []])
      .mockResolvedValueOnce([[{ status: 'nueva', total: 1 }], []]);
    const pool = { query } as unknown as Pool;

    await listWebRequests(pool, { status: 'all', query: '   ' });

    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain('WHERE');
    expect(params).toEqual([50, 0]);
  });

  it('creates a request inside a transaction and returns the stored row', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([{ insertId: 7 }, []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([[rowFor({ id: 7, code: 'WEB-0007', items: JSON.stringify([{ name: 'Motor 5.3L', quantity: 1 }]) })], []]);
    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      query,
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    };
    const pool = { getConnection: vi.fn().mockResolvedValue(connection) } as unknown as Pool;

    const created = await createWebRequest(pool, sampleInput());

    expect(created.id).toBe(7);
    expect(created.code).toBe('WEB-0007');
    expect(connection.beginTransaction).toHaveBeenCalledTimes(1);
    expect(connection.commit).toHaveBeenCalledTimes(1);
    expect(connection.release).toHaveBeenCalledTimes(1);
    expect(connection.rollback).not.toHaveBeenCalled();
    expect(query.mock.calls[0][1]).toContain(JSON.stringify([{ name: 'Motor 5.3L', quantity: 1 }]));
  });

  it('rolls back and releases the connection when the insert fails', async () => {
    const query = vi.fn().mockRejectedValueOnce(new Error('db down'));
    const connection = {
      beginTransaction: vi.fn().mockResolvedValue(undefined),
      query,
      commit: vi.fn().mockResolvedValue(undefined),
      rollback: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    };
    const pool = { getConnection: vi.fn().mockResolvedValue(connection) } as unknown as Pool;

    await expect(createWebRequest(pool, sampleInput({ items: [] }))).rejects.toThrow('db down');
    expect(connection.rollback).toHaveBeenCalledTimes(1);
    expect(connection.commit).not.toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toContain(null);
  });

  it('rejects updates for missing requests, invalid payloads and bad statuses', async () => {
    const missing = { query: vi.fn().mockResolvedValue([[], []]) } as unknown as Pool;
    await expect(updateWebRequest(missing, 42, { status: 'nueva' })).resolves.toEqual({
      ok: false,
      message: 'Solicitud no encontrada.',
      status: 404,
    });

    const found = { query: vi.fn().mockResolvedValue([[rowFor()], []]) } as unknown as Pool;
    await expect(updateWebRequest(found, 1, null)).resolves.toEqual({ ok: false, message: 'Datos inválidos.' });

    const badStatus = { query: vi.fn().mockResolvedValue([[rowFor()], []]) } as unknown as Pool;
    await expect(updateWebRequest(badStatus, 1, { status: 'perdida' })).resolves.toEqual({
      ok: false,
      message: 'Estatus inválido.',
    });
  });

  it('applies status, notes, assignee and order changes', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([[rowFor()], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([
        [
          rowFor({
            status: 'contactada',
            admin_notes: 'Llamar mañana',
            assigned_user_id: null,
            order_id: 'ORD-2026-0101',
            updated_at: new Date('2026-12-03T10:00:00Z'),
          }),
        ],
        [],
      ]);
    const pool = { query } as unknown as Pool;

    const result = await updateWebRequest(pool, 1, {
      status: 'contactada',
      adminNotes: '  Llamar mañana  ',
      assignedUserId: 'abc',
      orderId: 'ORD-2026-0101',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected update');
    expect(result.request.status).toBe('contactada');
    expect(result.request.adminNotes).toBe('Llamar mañana');
    expect(result.request.assignedUserId).toBeNull();
    expect(result.request.orderId).toBe('ORD-2026-0101');
    expect(result.previous.status).toBe('nueva');

    const [sql, params] = query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('status = ?, admin_notes = ?, assigned_user_id = ?, order_id = ?');
    expect(params).toEqual(['contactada', 'Llamar mañana', null, 'ORD-2026-0101', 1]);
  });

  it('keeps the current row when the patch has no known fields', async () => {
    const query = vi.fn().mockResolvedValueOnce([[rowFor({ status: 'cotizada' })], []]);
    const pool = { query } as unknown as Pool;

    const result = await updateWebRequest(pool, 1, { unknownField: true });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected update');
    expect(result.request.status).toBe('cotizada');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('falls back to the previous row when the reload comes back empty', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([[rowFor()], []])
      .mockResolvedValueOnce([{ affectedRows: 1 }, []])
      .mockResolvedValueOnce([[], []]);
    const pool = { query } as unknown as Pool;

    const result = await updateWebRequest(pool, 1, { status: 'cerrada' });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected update');
    expect(result.request.status).toBe('nueva');
  });
});
