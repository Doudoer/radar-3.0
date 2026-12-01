import { describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { isInventoryPortalUrl, stripInventoryPortalFromUrl } from '../src/utils/inventoryPortal';
import { canReadInventory, inventoryForRole } from '../src/server/inventory';
import { isAllowedLocalOrigin } from '../src/server/config';

describe('inventory portal routing and permissions', () => {
  it('detects and strips dedicated inventory portal URLs', () => {
    expect(isInventoryPortalUrl('https://inv.radar-rsy.store/')).toBe(true);
    expect(isInventoryPortalUrl('https://inv.dominio.store/')).toBe(true);
    expect(isInventoryPortalUrl('http://inv.localhost:3000/')).toBe(true);
    expect(isInventoryPortalUrl('http://inv.localhost/')).toBe(true);
    expect(isInventoryPortalUrl('https://radar-rsy.store/inv')).toBe(true);
    expect(isInventoryPortalUrl('https://radar-rsy.store/inv/')).toBe(true);
    expect(isInventoryPortalUrl('http://127.0.0.1:3000/inventario-portal')).toBe(true);
    expect(isInventoryPortalUrl('http://127.0.0.1:3000/?portal=inv')).toBe(true);

    expect(isInventoryPortalUrl('http://127.0.0.1:3000/')).toBe(false);
    expect(isInventoryPortalUrl('https://radar-rsy.store/inventario')).toBe(false);
    expect(isInventoryPortalUrl('https://calls.radar-rsy.store/')).toBe(false);
    expect(isInventoryPortalUrl('https://yard.radar-rsy.store/')).toBe(false);

    expect(stripInventoryPortalFromUrl('https://radar-rsy.store/inv')).toBe('/');
    expect(stripInventoryPortalFromUrl('http://127.0.0.1:3000/?portal=inv&foo=1')).toBe('/?foo=1');
  });

  it('allows inventory_portal role to read inventory while hiding internal cost', () => {
    expect(canReadInventory('inventory_portal')).toBe(true);

    const row = {
      id: 42,
      year: '2021',
      brand: 'Ford',
      model: 'F-150',
      part_type: 'Motor',
      vin: '1FTFW1E80MFA12345',
      pallet_number: 'P-14',
      engine_specs: '3.5L EcoBoost',
      status: 'disponible',
      notes: 'Probado',
      price: 3200,
      cost: 1950,
    } as unknown as RowDataPacket;

    const portalPart = inventoryForRole(row, 'inventory_portal');
    expect(portalPart.price).toBe(3200);
    expect(portalPart.cost).toBeUndefined();

    const adminPart = inventoryForRole(row, 'admin');
    expect(adminPart.cost).toBe(1950);
  });

  it('allows inv.localhost origins in local development', () => {
    expect(isAllowedLocalOrigin('http://inv.localhost:3000')).toBe(true);
    expect(isAllowedLocalOrigin('http://inv.localhost')).toBe(true);
  });
});
