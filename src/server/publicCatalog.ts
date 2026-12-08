import type { Pool, RowDataPacket } from 'mysql2/promise';

export type PublicCatalogCategory = 'engines' | 'transmissions' | 'other';

export interface PublicCatalogPart {
  id: number;
  partType: string;
  category: PublicCatalogCategory;
  year: string;
  brand: string;
  model: string;
  vin: string | null;
  engineSpecs: string | null;
  palletNumber: string | null;
  location: string | null;
  price: number;
  photoUrl: string | null;
  yearFrom: string | null;
  yearTo: string | null;
  exactYearOnly: boolean;
  notes: string | null;
  updatedAt: string;
}

export const catalogCategory = (partType?: string | null): PublicCatalogCategory => {
  const value = (partType || '').toLowerCase();
  if (value.includes('transmis')) return 'transmissions';
  if (value.includes('motor') || value.includes('engine')) return 'engines';
  return 'other';
};

// Solo URLs absolutas https son seguras de exponer sin sesión; /uploads/* queda interno.
const publicPhotoUrl = (raw?: string | null): string | null => {
  const value = (raw || '').trim();
  return /^https:\/\//i.test(value) ? value : null;
};

const toIso = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value || '');

export const mapPublicCatalogRow = (row: RowDataPacket): PublicCatalogPart => ({
  id: Number(row.id),
  partType: String(row.part_type || 'Motor'),
  category: catalogCategory(row.part_type),
  year: String(row.year || ''),
  brand: String(row.brand || ''),
  model: String(row.model || ''),
  vin: row.vin ? String(row.vin) : null,
  engineSpecs: row.engine_specs ? String(row.engine_specs) : null,
  palletNumber: row.pallet_number ? String(row.pallet_number) : null,
  location: row.location ? String(row.location) : null,
  price: Number(row.price || 0),
  photoUrl: publicPhotoUrl(row.photo_url),
  yearFrom: row.year_from ? String(row.year_from) : null,
  yearTo: row.year_to ? String(row.year_to) : null,
  exactYearOnly: Boolean(row.is_exact_year_only),
  notes: row.notes ? String(row.notes) : null,
  updatedAt: toIso(row.updated_at),
});

export const listPublicCatalog = async (pool: Pool, limit = 60): Promise<PublicCatalogPart[]> => {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit) || 60));
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT id, year, brand, model, part_type, vin, pallet_number, engine_specs, location, price,
            photo_url, year_from, year_to, is_exact_year_only, notes, updated_at
       FROM inventory_parts
      WHERE deleted_at IS NULL AND status = 'disponible' AND sold_at IS NULL
      ORDER BY updated_at DESC, id DESC
      LIMIT ?`,
    [safeLimit],
  );
  return rows.map(mapPublicCatalogRow);
};
