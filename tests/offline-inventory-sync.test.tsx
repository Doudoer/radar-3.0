import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { InventoryPart } from '../src/types';
import {
  computeEffectiveInventory,
  createOfflineInventoryEngine,
  formatInventoryDisplayId,
  isLocalInventoryId,
  readRememberedInvPortalSession,
  readRememberedInvPortalUser,
  writeRememberedInvPortalSession,
  type OfflineStorageAdapter,
  type OfflineSyncApiAdapter,
  type OfflineSyncSnapshot,
} from '../src/services/offlineInventoryStore';
import { FeedbackProvider } from '../src/components/FeedbackProvider';
import { OfflineSyncBanner } from '../src/components/OfflineSyncBanner';

const createMapStorage = (): OfflineStorageAdapter & { data: Map<string, unknown> } => {
  const data = new Map<string, unknown>();
  return {
    data,
    async get<T>(key: string): Promise<T | null> {
      return data.has(key) ? (structuredClone(data.get(key)) as T) : null;
    },
    async set<T>(key: string, value: T): Promise<void> {
      data.set(key, structuredClone(value));
    },
  };
};

const samplePart = (overrides: Partial<InventoryPart> = {}): InventoryPart => ({
  id: '101',
  year: '2018',
  brand: 'Toyota',
  model: 'Camry',
  partType: 'Motor',
  engineSpecs: '2.5L',
  vin: '4T1B11HK9JU123456',
  palletNumber: 'A-1',
  status: 'disponible',
  notes: 'Probado',
  ...overrides,
});

describe('Offline Inventory Store & Sync Engine', () => {
  it('loads server snapshot online, works offline on reopen, and syncs coalesced create+edits on reconnect', async () => {
    const storage = createMapStorage();
    let online = true;
    let serverDb: InventoryPart[] = [samplePart({ id: '101' })];
    let nextId = 200;

    const api: OfflineSyncApiAdapter = {
      list: vi.fn(async () => [...serverDb]),
      create: vi.fn(async (payload) => {
        const created: InventoryPart = {
          id: String(nextId++),
          year: String(payload.year || ''),
          brand: String(payload.brand || ''),
          model: String(payload.model || ''),
          partType: String(payload.partType || 'Motor'),
          engineSpecs: payload.engineSpecs,
          vin: payload.vin,
          palletNumber: payload.palletNumber,
          status: payload.status || 'disponible',
          notes: payload.notes || '',
        };
        serverDb = [created, ...serverDb];
        return created;
      }),
      update: vi.fn(async (id, payload) => {
        serverDb = serverDb.map((item) => (item.id === String(id) ? { ...item, ...payload } : item));
        return serverDb.find((item) => item.id === String(id))!;
      }),
      delete: vi.fn(async (id) => {
        serverDb = serverDb.filter((item) => item.id !== String(id));
        return { ok: true, id: Number(id) };
      }),
      createPrintJob: vi.fn(async (payload) => ({
        id: 500,
        order_id: payload.order_id ?? null,
        pieza: payload.pieza,
        vin: payload.vin ?? null,
        ubicacion: payload.ubicacion ?? null,
        qr_data: payload.qr_data ?? null,
        status: 'pending' as const,
        error_msg: null,
        created_by: null,
        created_at: new Date().toISOString(),
        printed_at: null,
      })),
    };

    // 1. Online initial load caches snapshot
    const engine1 = createOfflineInventoryEngine({ storage, api, getOnline: () => online });
    const firstLoad = await engine1.loadInventory();
    expect(firstLoad.fromCache).toBe(false);
    expect(firstLoad.items).toHaveLength(1);

    // 2. Go offline: create a new part and edit it before syncing
    online = false;
    const createdOffline = await engine1.createPart({
      year: '2020',
      brand: 'Honda',
      model: 'Accord',
      partType: 'Transmisión',
      engineSpecs: 'AT',
      palletNumber: 'B-7',
      status: 'disponible',
    });
    expect(createdOffline.queued).toBe(true);
    expect(isLocalInventoryId(createdOffline.item.id)).toBe(true);
    expect(formatInventoryDisplayId(createdOffline.item.id)).toBe('LOCAL');

    const editedOffline = await engine1.updatePart(
      createdOffline.item.id,
      { notes: 'Revisada en patio', palletNumber: 'B-9' },
      createdOffline.item,
    );
    expect(editedOffline.queued).toBe(true);
    expect(editedOffline.item.palletNumber).toBe('B-9');
    expect(editedOffline.item.notes).toBe('Revisada en patio');

    // Should coalesce into a single pending 'create' mutation
    expect(engine1.getSnapshot().outbox).toHaveLength(1);
    expect(engine1.getSnapshot().outbox[0].type).toBe('create');

    // 3. Simulate app reopen while STILL offline (brand new engine instance reading same storage)
    const engine2 = createOfflineInventoryEngine({ storage, api, getOnline: () => online });
    const offlineLoad = await engine2.loadInventory();
    expect(offlineLoad.fromCache).toBe(true);
    expect(offlineLoad.items).toHaveLength(2);
    expect(offlineLoad.items[0].brand).toBe('Honda');
    expect(offlineLoad.items[0].palletNumber).toBe('B-9');
    expect(engine2.getSnapshot().pendingCount).toBe(1);

    // 4. Signal comes back -> sync runs automatically / on demand
    online = true;
    const syncResult = await engine2.syncNow();
    expect(syncResult.syncedCount).toBe(1);
    expect(syncResult.failedCount).toBe(0);
    expect(syncResult.remainingCount).toBe(0);
    expect(api.create).toHaveBeenCalledTimes(1);

    const hydratedAfter = await engine2.hydrate();
    expect(hydratedAfter.items).toHaveLength(2);
    expect(hydratedAfter.items.some((item) => item.id === '200' && item.palletNumber === 'B-9')).toBe(true);
  });

  it('cancels local-only create when deleted offline without calling server', async () => {
    const storage = createMapStorage();
    const api: OfflineSyncApiAdapter = {
      list: vi.fn(async () => []),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      createPrintJob: vi.fn(),
    };

    const engine = createOfflineInventoryEngine({ storage, api, getOnline: () => false });
    const { item } = await engine.createPart({ year: '2017', brand: 'Ford', model: 'Escape', partType: 'Motor' });
    expect(engine.getSnapshot().outbox).toHaveLength(1);

    await engine.deletePart(item.id, item);
    expect(engine.getSnapshot().outbox).toHaveLength(0);
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('marks validation failures clearly without blocking other ops, supports retry & discard, and keeps network drops pending', async () => {
    const storage = createMapStorage();
    let online = false;
    let failFirstUpdate = true;
    let simulateDrop = false;

    const api: OfflineSyncApiAdapter = {
      list: vi.fn(async () => [samplePart({ id: '101' }), samplePart({ id: '102', brand: 'Nissan' })]),
      create: vi.fn(),
      update: vi.fn(async (id, payload) => {
        if (simulateDrop) {
          throw new TypeError('Failed to fetch');
        }
        if (String(id) === '101' && failFirstUpdate) {
          throw new Error('Paleta inválida');
        }
        return samplePart({ id: String(id), ...payload });
      }),
      delete: vi.fn(),
      createPrintJob: vi.fn(async (payload) => ({
        id: 777,
        order_id: null,
        pieza: payload.pieza,
        vin: payload.vin ?? null,
        ubicacion: payload.ubicacion ?? null,
        qr_data: payload.qr_data ?? null,
        status: 'pending' as const,
        error_msg: null,
        created_by: null,
        created_at: new Date().toISOString(),
        printed_at: null,
      })),
    };

    const engine = createOfflineInventoryEngine({ storage, api, getOnline: () => online });
    online = true;
    await engine.loadInventory();

    // Queue 2 updates + 1 remote print job offline
    online = false;
    await engine.updatePart('101', { palletNumber: 'BAD' });
    await engine.updatePart('102', { status: 'vendido' });
    const printRes = await engine.enqueueRemotePrintJob({ pieza: '2018 Nissan Motor', ubicacion: 'A-2' });
    expect(printRes.queued).toBe(true);
    expect(engine.getSnapshot().pendingCount).toBe(3);

    // Mid-sync network drop keeps ops pending (not failed)
    online = true;
    simulateDrop = true;
    await engine.syncNow();
    expect(engine.getSnapshot().pendingCount).toBe(3);
    expect(engine.getSnapshot().failedCount).toBe(0);

    // Real sync: op 101 fails validation, op 102 and print job succeed!
    simulateDrop = false;
    const result = await engine.syncNow();
    expect(result.syncedCount).toBe(2);
    expect(result.failedCount).toBe(1);
    expect(engine.getSnapshot().failedIds.has('101')).toBe(true);
    expect(engine.getSnapshot().outbox[0].lastError).toBe('Paleta inválida');

    // Retry succeeds once fixed
    failFirstUpdate = false;
    const retryRes = await engine.retryMutation(engine.getSnapshot().outbox[0].id);
    expect(retryRes.syncedCount).toBe(1);
    expect(retryRes.failedCount).toBe(0);
    expect(engine.getSnapshot().outbox).toHaveLength(0);
  });

  it('reverts effective inventory cleanly when discarding a queued mutation', () => {
    const server = [samplePart({ id: '101', status: 'disponible' })];
    const effective = computeEffectiveInventory(server, [
      {
        id: 'op-1',
        type: 'update',
        targetId: '101',
        payload: { status: 'vendido' },
        createdAt: '2026-12-01T10:00:00.000Z',
        status: 'failed',
        attempts: 1,
        lastError: 'Error',
        summary: 'Editar #101',
      },
    ]);
    expect(effective[0].status).toBe('vendido');
    expect(computeEffectiveInventory(server, [])[0].status).toBe('disponible');
  });

  it('renders OfflineSyncBanner accurately for offline, pending, and error states', () => {
    const baseSnapshot: OfflineSyncSnapshot = {
      isOnline: false,
      isSyncing: false,
      lastSyncedAt: '2026-12-01T18:30:00.000Z',
      outbox: [
        {
          id: 'op-1',
          type: 'create',
          targetId: 'local-1',
          createdAt: '2026-12-01T18:31:00.000Z',
          status: 'pending' as const,
          attempts: 0,
          summary: 'Agregar: 2020 Honda Accord · Motor',
        },
      ],
      pendingCount: 1,
      failedCount: 0,
      pendingIds: new Set(['local-1']),
      failedIds: new Set(),
      lastSyncError: null,
    };

    const offlineHtml = renderToStaticMarkup(
      <FeedbackProvider>
        <OfflineSyncBanner snapshot={baseSnapshot} />
      </FeedbackProvider>,
    );
    expect(offlineHtml).toContain('Modo offline');
    expect(offlineHtml).toContain('Ver (1)');

    const errorHtml = renderToStaticMarkup(
      <FeedbackProvider>
        <OfflineSyncBanner
          snapshot={{
            ...baseSnapshot,
            isOnline: true,
            pendingCount: 0,
            failedCount: 1,
            lastSyncError: 'Error de validación',
          }}
        />
      </FeedbackProvider>,
    );
    expect(errorHtml).toContain('con error de sincronización');
    expect(errorHtml).toContain('Reintentar');
  });

  it('configures public/sw.js to cache app shell & immutable assets while bypassing /api/', () => {
    const sw = readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf-8');
    expect(sw).toContain('radar-shell-v2');
    expect(sw).toContain("url.pathname.startsWith('/api/')");
    expect(sw).toContain("request.mode === 'navigate'");
    expect(sw).toContain("pathname.startsWith('/assets/')");
  });

  it('remembers the inventory portal user alongside the authenticated flag', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
      },
    });

    try {
      writeRememberedInvPortalSession(true, { id: 7, name: 'Ana', email: 'ana@radar.test', role: 'admin' });
      expect(readRememberedInvPortalSession()).toBe(true);
      expect(readRememberedInvPortalUser()).toEqual({ id: 7, name: 'Ana', email: 'ana@radar.test', role: 'admin' });

      // Global-code sessions keep authentication but never inherit a stale admin identity
      writeRememberedInvPortalSession(true, null);
      expect(readRememberedInvPortalSession()).toBe(true);
      expect(readRememberedInvPortalUser()).toBeNull();

      writeRememberedInvPortalSession(false);
      expect(readRememberedInvPortalSession()).toBe(false);
      expect(readRememberedInvPortalUser()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
