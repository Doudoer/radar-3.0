import { describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import {
  buildGroupKey,
  extractSpecs,
  getOrderInterchangeSuggestions,
  normalizeMake,
  normalizePartType,
  parseCompatVehicles,
} from '../src/server/interchange';

const makeQuery = (currentRows: RowDataPacket[], historyRows: RowDataPacket[]) => {
  const calls: string[] = [];
  const runQuery = async (sql: string): Promise<[RowDataPacket[], unknown]> => {
    calls.push(sql);
    return sql.includes('status IN') ? [historyRows, []] : [currentRows, []];
  };
  return { runQuery, calls };
};

describe('interchange extractSpecs', () => {
  it('lee cilindrada, caja y tracción desde la descripción de la venta', () => {
    const specs = extractSpecs('AT', 'AT', 'AT, 4.6L, 4R70W, 4X2');
    expect(specs.displacement).toBe('4.6L');
    expect(specs.transmissionCode).toBe('4R70W');
    expect(specs.drivetrain).toBe('4X2');
    expect(specs.transmission).toBe('AT');
  });

  it('prefiere el marcador explícito ID para el código de caja', () => {
    const specs = extractSpecs('AT', 'AT', 'AT, 4.8L, 4x2, ID 1LPD');
    expect(specs.transmissionCode).toBe('1LPD');
  });

  it('detecta códigos de motor en specs con VIN', () => {
    const specs = extractSpecs('(VIN A, 4th digit, QR25DE)', '', '');
    expect(specs.engineCode).toBe('QR25DE');
  });

  it('no confunde códigos de motor con códigos de caja', () => {
    const specs = extractSpecs('AT, 2.4L, 2AZ-FE', 'AT', '');
    expect(specs.transmissionCode).toBe('');
  });

  it('rechaza fragmentos sospechosos como 8TH', () => {
    const specs = extractSpecs('AT, 8TH', '', '');
    expect(specs.transmissionCode).toBe('');
  });
});

describe('interchange grouping rules', () => {
  it('agrupa motores por cilindrada + tracción + marca (confianza media)', () => {
    const specs = extractSpecs('5.3L, AT, 4X4', 'AT');
    const built = buildGroupKey('Chevrolet', 'Motor', specs);
    expect(built).not.toBeNull();
    expect(built!.label).toBe('Motor 5.3L AT 4X4 · Chevrolet');
    expect(built!.confidence).toBe('media');
  });

  it('agrupa motores por código de motor con confianza alta', () => {
    const specs = extractSpecs('(VIN A, 4th digit, QR25DE)', '');
    const built = buildGroupKey('Nissan', 'Motor', specs);
    expect(built!.label).toBe('Motor · código QR25DE');
    expect(built!.confidence).toBe('alta');
  });

  it('solo agrupa transmisiones cuando hay código de caja', () => {
    const withCode = buildGroupKey('Ford', 'Transmisión', extractSpecs('4R75E', 'AT'));
    expect(withCode!.label).toBe('Transmisión · código 4R75E');
    const withoutCode = buildGroupKey('Ford', 'Transmisión', extractSpecs('AT | 4x4', 'AT'));
    expect(withoutCode).toBeNull();
  });

  it('no inventa grupos sin motor identificable', () => {
    const built = buildGroupKey('Nissan', 'Motor', extractSpecs('AT | 4x4', 'AT'));
    expect(built).toBeNull();
  });
});

describe('interchange normalization', () => {
  it('normaliza tipos de pieza del catálogo', () => {
    expect(normalizePartType('Engine')).toBe('Motor');
    expect(normalizePartType('Transmission')).toBe('Transmisión');
    expect(normalizePartType('Transfer Case')).toBe('Transfer Case');
  });

  it('aplica alias de marca y título', () => {
    expect(normalizeMake('chevy')).toBe('Chevrolet');
    expect(normalizeMake('dodge ram')).toBe('Ram');
    expect(normalizeMake(' ford ')).toBe('Ford');
  });

  it('parsea compatibilidad de yarda desde JSON inválido o vacío', () => {
    expect(parseCompatVehicles(null)).toEqual([]);
    expect(parseCompatVehicles('no-json')).toEqual([]);
    expect(parseCompatVehicles('{}')).toEqual([]);
    expect(parseCompatVehicles({
      compatibleVehicles: [
        { make: 'chevy', model: 'tahoe', yearFrom: '2007', yearTo: 2014 },
        { make: '', model: 'Yukon' },
      ],
    })).toEqual([{ make: 'Chevrolet', model: 'Tahoe', yearFrom: 2007, yearTo: 2014 }]);
  });
});

describe('getOrderInterchangeSuggestions', () => {
  it('cruza ventas del mismo grupo y compatibilidad de yarda', async () => {
    const currentRow = {
      id: 1,
      order_code: 'ORD-1',
      brand: 'Chevrolet',
      model: 'Silverado',
      year: '2008',
      product_type: 'Engine',
      product_specs: '5.3L, AT, 4X4',
      transmission_type: 'AT',
      description: '',
    } as unknown as RowDataPacket;
    const historyRows = [
      {
        id: 2,
        brand: 'Chevrolet',
        model: 'Suburban',
        year: '2009',
        product_type: 'Engine',
        product_specs: '5.3L V8, AT, 4x4',
        transmission_type: 'AT',
        description: '',
        yard_compatibility: null,
      },
      {
        id: 3,
        brand: 'Chevrolet',
        model: 'Tahoe',
        year: '2005',
        product_type: 'Engine',
        product_specs: '5.3L V8 AT 4x4',
        transmission_type: 'AT',
        description: '',
        yard_compatibility: JSON.stringify({
          compatibleVehicles: [{ make: 'GMC', model: 'Yukon', yearFrom: 2007, yearTo: 2013 }],
        }),
      },
      {
        id: 4,
        brand: 'Chevrolet',
        model: 'Camaro',
        year: '2010',
        product_type: 'Engine',
        product_specs: '3.6L, AT, RWD',
        transmission_type: 'AT',
        description: '',
        yard_compatibility: null,
      },
      {
        id: 5,
        brand: 'Chevrolet',
        model: 'Silverado',
        year: '2012',
        product_type: 'Transmission',
        product_specs: '6L80',
        transmission_type: 'AT',
        description: '',
        yard_compatibility: null,
      },
    ] as unknown as RowDataPacket[];

    const { runQuery } = makeQuery([currentRow], historyRows);
    const result = await getOrderInterchangeSuggestions(runQuery, 'ORD-1');

    expect(result.partType).toBe('Motor');
    expect(result.groupLabel).toBe('Motor 5.3L AT 4X4 · Chevrolet');
    expect(result.historyCount).toBe(2);
    expect(result.confidence).toBe('alta');
    expect(result.vehicles.map((v) => `${v.make} ${v.model}`)).toEqual([
      'GMC Yukon',
      'Chevrolet Suburban',
      'Chevrolet Tahoe',
    ]);
    const yukon = result.vehicles[0];
    expect(yukon.yardConfirmed).toBe(true);
    expect(yukon.saleCount).toBe(0);
    const tahoe = result.vehicles.find((v) => v.model === 'Tahoe')!;
    expect(tahoe.saleCount).toBe(1);
    expect(tahoe.yearFrom).toBe(2005);
    expect(tahoe.yearTo).toBe(2005);
  });

  it('devuelve vacío cuando la orden no existe', async () => {
    const { runQuery } = makeQuery([], []);
    const result = await getOrderInterchangeSuggestions(runQuery, 'ORD-404');
    expect(result.vehicles).toEqual([]);
    expect(result.groupLabel).toBeNull();
  });

  it('devuelve vacío cuando la pieza no tiene identificador de motor o caja', async () => {
    const currentRow = {
      id: 1,
      order_code: 'ORD-9',
      brand: 'Nissan',
      model: 'Sentra',
      year: '2010',
      product_type: 'Transmission',
      product_specs: 'AT | 4x2',
      transmission_type: 'AT',
      description: '',
    } as unknown as RowDataPacket;
    const { runQuery, calls } = makeQuery([currentRow], []);
    const result = await getOrderInterchangeSuggestions(runQuery, 'ORD-9');
    expect(result.partType).toBe('Transmisión');
    expect(result.vehicles).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('mezcla rangos de años por vehículo cuando hay varias fuentes', async () => {
    const currentRow = {
      id: 1,
      order_code: 'ORD-2',
      brand: 'Ford',
      model: 'F-150',
      year: '2006',
      product_type: 'Transmission',
      product_specs: 'AT, 5.4L, 4R75E, 4X2',
      transmission_type: 'AT',
      description: '',
    } as unknown as RowDataPacket;
    const historyRows = [
      {
        id: 2,
        brand: 'Ford',
        model: 'E-250',
        year: '2007',
        product_type: 'Transmission',
        product_specs: 'AT, 5.4L, 4R75E',
        transmission_type: 'AT',
        description: '',
        yard_compatibility: JSON.stringify({
          compatibleVehicles: [{ make: 'Ford', model: 'E-250', yearFrom: 2003, yearTo: 2008 }],
        }),
      },
    ] as unknown as RowDataPacket[];

    const { runQuery } = makeQuery([currentRow], historyRows);
    const result = await getOrderInterchangeSuggestions(runQuery, 'ORD-2');

    expect(result.groupLabel).toBe('Transmisión · código 4R75E');
    expect(result.vehicles).toHaveLength(1);
    const e250 = result.vehicles[0];
    expect(e250.make).toBe('Ford');
    expect(e250.model).toBe('E-250');
    expect(e250.saleCount).toBe(1);
    expect(e250.yardConfirmed).toBe(true);
    expect(e250.yearFrom).toBe(2003);
    expect(e250.yearTo).toBe(2008);
  });
});
