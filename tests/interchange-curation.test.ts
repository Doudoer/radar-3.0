import { describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import {
  getInterchangeOrder,
  listInterchangeOrders,
  sanitizeInterchangeVehicles,
  saveInterchangeEntry,
} from '../src/server/interchangeCuration';

type QueryCall = { sql: string; values?: unknown[] };

const recorder = (resolve: (call: QueryCall) => RowDataPacket[]) => {
  const calls: QueryCall[] = [];
  const runQuery = async (sql: string, values?: unknown[]): Promise<[RowDataPacket[], unknown]> => {
    const call = { sql, values };
    calls.push(call);
    return [resolve(call), []];
  };
  return { runQuery, calls };
};

describe('sanitizeInterchangeVehicles', () => {
  it('une rangos duplicados por marca y modelo y conserva notas', () => {
    const vehicles = sanitizeInterchangeVehicles([
      { make: 'Chevrolet', model: 'Silverado', yearFrom: 2007, yearTo: 2010 },
      { make: 'chevrolet ', model: ' silverado', yearFrom: 2005, yearTo: 2013, notes: 'misma caja' },
      { make: 'GMC', model: 'Sierra', yearFrom: 2009, yearTo: 2008 },
    ]);
    expect(vehicles).toHaveLength(2);
    expect(vehicles[0]).toEqual({ make: 'Chevrolet', model: 'Silverado', yearFrom: 2005, yearTo: 2013, notes: 'misma caja' });
    expect(vehicles[1]).toEqual({ make: 'GMC', model: 'Sierra', yearFrom: 2008, yearTo: 2009 });
  });

  it('descarta filas sin marca, modelo o años válidos', () => {
    const vehicles = sanitizeInterchangeVehicles([
      { make: '', model: 'Tahoe', yearFrom: 2007, yearTo: 2010 },
      { make: 'Chevrolet', model: 'Tahoe', yearFrom: 'abc', yearTo: null },
      { make: 'Ford', model: 'F-150', yearFrom: 2001, yearTo: 2004 },
    ]);
    expect(vehicles).toEqual([{ make: 'Ford', model: 'F-150', yearFrom: 2001, yearTo: 2004 }]);
  });
});

describe('listInterchangeOrders', () => {
  const listRow = {
    id: 7,
    order_code: 'ORD-7',
    status: 'Entregado',
    year: '2008',
    brand: 'Chevrolet',
    model: 'Silverado',
    sub_model: 'LT',
    product_type: 'Engine',
    product_specs: '5.3L, AT, 4X4',
    entry_order_id: 7,
    compatible_vehicles: JSON.stringify([
      { make: 'GMC', model: 'Yukon', yearFrom: 2007, yearTo: 2013 },
      { make: 'Chevrolet', model: 'Tahoe', yearFrom: 2005, yearTo: 2015 },
    ]),
    entry_updated_at: '2026-12-08T12:00:00.000Z',
  } as unknown as RowDataPacket;
  const pendingRow = {
    ...listRow,
    id: 8,
    order_code: 'ORD-8',
    entry_order_id: null,
    compatible_vehicles: null,
    entry_updated_at: null,
  } as unknown as RowDataPacket;

  it('mapea filas capturadas y pendientes con conteos globales', async () => {
    const { runQuery, calls } = recorder((call) => {
      if (call.sql.includes('COUNT(*)')) return [{ total: 421, captured: 90 } as unknown as RowDataPacket];
      return [listRow, pendingRow];
    });
    const result = await listInterchangeOrders(runQuery, { filter: 'all', q: 'silverado' });

    expect(result.orders).toHaveLength(2);
    expect(result.orders[0]).toMatchObject({
      id: '7',
      code: 'ORD-7',
      captured: true,
      vehicleCount: 2,
      year: 2008,
      make: 'Chevrolet',
      model: 'Silverado',
      partType: 'Motor',
    });
    expect(result.orders[1]).toMatchObject({ id: '8', captured: false, vehicleCount: 0, updatedAt: null });
    expect(result.counts).toEqual({ total: 421, captured: 90 });
    expect(result.nextOffset).toBeNull();

    const listCall = calls.find((call) => call.sql.includes('LEFT JOIN interchange_entries'))!;
    expect(listCall.sql).toContain('o.order_code LIKE ?');
    expect(listCall.values).toEqual(expect.arrayContaining(['%silverado%']));
  });

  it('aplica filtros de pendientes y capturadas', async () => {
    const pending = recorder(() => []);
    await listInterchangeOrders(pending.runQuery, { filter: 'pending' });
    expect(pending.calls[0].sql).toContain('ie.order_id IS NULL');

    const captured = recorder(() => []);
    await listInterchangeOrders(captured.runQuery, { filter: 'captured' });
    expect(captured.calls[0].sql).toContain('ie.order_id IS NOT NULL');
  });

  it('indica la siguiente página cuando hay más filas', async () => {
    const extraRow = { ...pendingRow, id: 9, order_code: 'ORD-9' } as unknown as RowDataPacket;
    const { runQuery } = recorder(() => [listRow, pendingRow, extraRow]);
    const result = await listInterchangeOrders(runQuery, { limit: 2, offset: 0 });
    expect(result.orders).toHaveLength(2);
    expect(result.nextOffset).toBe(2);
  });
});

describe('getInterchangeOrder', () => {
  const detailRow = {
    id: 5,
    order_code: 'ORD-5',
    status: 'Pagado',
    created_at: '2026-11-01T10:00:00.000Z',
    year: 2006,
    brand: 'Ford',
    model: 'F-150',
    sub_model: '',
    vin_nr: '1FTRX12W06NA00000',
    color: 'Rojo',
    mileage: 150000,
    transmission_type: 'AT',
    product_type: 'Transmission',
    product_specs: '4R75E',
    stock_nr: 'STK-5',
    description: 'Caja completa',
    entry_order_id: null,
    compatible_vehicles: null,
    entry_updated_at: null,
  } as unknown as RowDataPacket;

  it('devuelve la orden sin captura cuando no existe entrada', async () => {
    const { runQuery } = recorder(() => [detailRow]);
    const detail = await getInterchangeOrder(runQuery, 'ORD-5');
    expect(detail).not.toBeNull();
    expect(detail!.captured).toBe(false);
    expect(detail!.entry).toBeNull();
    expect(detail!.vehicle).toMatchObject({
      vin: '1FTRX12W06NA00000',
      engineDigit: { digit: 'W', position: 8, family: 'Ford' },
      year: 2006,
      mileage: '150000',
    });
    expect(detail!.part).toMatchObject({ type: 'Transmisión', specs: '4R75E', stockNumber: 'STK-5' });
  });

  it('devuelve null cuando la orden no existe', async () => {
    const { runQuery } = recorder(() => []);
    expect(await getInterchangeOrder(runQuery, 'ORD-404')).toBeNull();
  });
});

describe('saveInterchangeEntry', () => {
  it('hace upsert con los vehículos saneados y devuelve la orden', async () => {
    const { runQuery, calls } = recorder((call) => {
      if (call.sql.startsWith('SELECT id, order_code')) return [{ id: 11, order_code: 'ORD-11' } as unknown as RowDataPacket];
      return [];
    });
    const saved = await saveInterchangeEntry(runQuery, 'ORD-11', [
      { make: 'Chevrolet', model: 'Silverado', yearFrom: 2010, yearTo: 2007 },
      { make: '', model: 'Ignorado', yearFrom: 2001, yearTo: 2002 },
    ], 3);

    expect(saved).toEqual({
      orderId: 11,
      orderCode: 'ORD-11',
      vehicles: [{ make: 'Chevrolet', model: 'Silverado', yearFrom: 2007, yearTo: 2010 }],
    });
    const insert = calls.find((call) => call.sql.includes('INSERT INTO interchange_entries'))!;
    expect(insert.sql).toContain('ON DUPLICATE KEY UPDATE');
    expect(insert.values).toEqual([11, JSON.stringify([{ make: 'Chevrolet', model: 'Silverado', yearFrom: 2007, yearTo: 2010 }]), 3, 3]);
  });

  it('devuelve null cuando la orden no existe', async () => {
    const { runQuery, calls } = recorder(() => []);
    expect(await saveInterchangeEntry(runQuery, 'ORD-404', [], 1)).toBeNull();
    expect(calls.some((call) => call.sql.includes('INSERT INTO interchange_entries'))).toBe(false);
  });
});
