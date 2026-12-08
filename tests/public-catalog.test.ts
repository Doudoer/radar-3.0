import { describe, expect, it } from 'vitest';
import { catalogCategory, mapPublicCatalogRow } from '../src/server/publicCatalog';

const baseRow = {
  id: 7,
  year: '2017',
  brand: 'Ford',
  model: 'Edge',
  part_type: 'Motor',
  vin: null,
  pallet_number: '91',
  engine_specs: '2.0L',
  location: null,
  price: '0.00',
  photo_url: null,
  year_from: null,
  year_to: null,
  is_exact_year_only: 0,
  notes: null,
  updated_at: new Date('2026-12-08T12:00:00Z'),
};

describe('public catalog mapping', () => {
  it('classifies part types into public categories', () => {
    expect(catalogCategory('Motor')).toBe('engines');
    expect(catalogCategory('Transmisión')).toBe('transmissions');
    expect(catalogCategory('Transmission')).toBe('transmissions');
    expect(catalogCategory(null)).toBe('other');
  });

  it('maps inventory rows without internal fields', () => {
    const part = mapPublicCatalogRow(baseRow as never);
    expect(part).toMatchObject({
      id: 7,
      category: 'engines',
      partType: 'Motor',
      brand: 'Ford',
      model: 'Edge',
      engineSpecs: '2.0L',
      palletNumber: '91',
      price: 0,
      photoUrl: null,
      exactYearOnly: false,
      updatedAt: '2026-12-08T12:00:00.000Z',
    });
    expect(part).not.toHaveProperty('cost');
  });

  it('only exposes absolute https photos publicly', () => {
    expect(mapPublicCatalogRow({ ...baseRow, photo_url: '/uploads/parts/1.jpg' } as never).photoUrl).toBeNull();
    expect(mapPublicCatalogRow({ ...baseRow, photo_url: 'https://cdn.example.com/1.jpg' } as never).photoUrl)
      .toBe('https://cdn.example.com/1.jpg');
  });

  it('keeps empty strings out and normalizes nullable fields', () => {
    const part = mapPublicCatalogRow({
      ...baseRow,
      vin: '',
      pallet_number: '',
      engine_specs: '',
      notes: '',
      year_from: '',
      is_exact_year_only: 1,
    } as never);
    expect(part.vin).toBeNull();
    expect(part.palletNumber).toBeNull();
    expect(part.engineSpecs).toBeNull();
    expect(part.notes).toBeNull();
    expect(part.yearFrom).toBeNull();
    expect(part.exactYearOnly).toBe(true);
  });
});
