import { describe, expect, it } from 'vitest';
import { toCatalogPart } from '../landing/src/content/catalog';
import type { PublicCatalogPart } from '../landing/src/content/publicApi';

const base: PublicCatalogPart = {
  id: 7,
  partType: 'Motor',
  category: 'engines',
  year: '2017',
  brand: 'Ford',
  model: 'Edge',
  vin: '2FMPK4J90HBB12345',
  engineSpecs: '2.0L',
  palletNumber: '91',
  location: null,
  price: 0,
  photoUrl: null,
  yearFrom: null,
  yearTo: null,
  exactYearOnly: false,
  notes: null,
  updatedAt: '2026-12-08T12:00:00.000Z',
};

describe('landing catalog mapping', () => {
  it('builds a localized engine card from real inventory data', () => {
    const es = toCatalogPart(base, 'es');
    expect(es).toMatchObject({
      id: 'inv-7',
      name: 'Motor 2.0L',
      category: 'Engines',
      donorVehicle: '2017 Ford Edge',
      donorVin: '2FMPK4J90HBB12345',
      bayLocation: 'Tarima 91',
      price: 0,
      stockQty: 1,
    });
    const en = toCatalogPart(base, 'en');
    expect(en.name).toBe('Engine 2.0L');
    expect(en.bayLocation).toBe('Pallet 91');
  });

  it('falls back to the donor vehicle when specs are missing', () => {
    const part = toCatalogPart({ ...base, engineSpecs: null }, 'es');
    expect(part.name).toBe('Motor 2017 Ford Edge');
    expect(part.fitmentNotes).toBe('');
  });

  it('maps transmissions and derives fitment lines', () => {
    const part = toCatalogPart(
      { ...base, category: 'transmissions', partType: 'Transmisión', engineSpecs: '4x4', yearFrom: '2015', yearTo: '2019' },
      'es',
    );
    expect(part.category).toBe('Transmissions');
    expect(part.name).toBe('Transmisión 4x4');
    expect(part.compatibleModels).toEqual(['Ford Edge 2015–2019']);
  });

  it('marks exact-year-only fitment and keeps public photo urls', () => {
    const part = toCatalogPart({ ...base, exactYearOnly: true, photoUrl: 'https://cdn.example.com/p.jpg' }, 'en');
    expect(part.compatibleModels).toEqual(['Ford Edge 2017 only']);
    expect(part.imageUrl).toBe('https://cdn.example.com/p.jpg');
  });
});
