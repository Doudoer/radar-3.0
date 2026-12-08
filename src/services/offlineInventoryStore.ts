import { useEffect, useState } from 'react';
import type { InventoryPart } from '../types';
import { inventoryApi } from './inventoryApi';
import { printJobsApi, type CreatePrintJobPayload, type PrintJob } from './printJobsApi';

export type OfflineMutationType = 'create' | 'update' | 'delete' | 'print_job';
export type OfflineMutationStatus = 'pending' | 'syncing' | 'failed';

export interface OfflineInventoryMutation {
  id: string;
  type: OfflineMutationType;
  targetId: string;
  payload?: Partial<InventoryPart> | CreatePrintJobPayload;
  createdAt: string;
  status: OfflineMutationStatus;
  attempts: number;
  lastError?: string | null;
  summary: string;
}

export interface OfflineSyncSnapshot {
  isOnline: boolean;
  isSyncing: boolean;
  lastSyncedAt: string | null;
  outbox: OfflineInventoryMutation[];
  pendingCount: number;
  failedCount: number;
  pendingIds: Set<string>;
  failedIds: Set<string>;
  lastSyncError: string | null;
}

export interface OfflineSyncResult {
  syncedCount: number;
  failedCount: number;
  remainingCount: number;
  authExpired: boolean;
  skippedOffline: boolean;
}

export interface OfflineStorageAdapter {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
}

export interface OfflineSyncApiAdapter {
  list: () => Promise<InventoryPart[]>;
  create: (data: Partial<InventoryPart>) => Promise<InventoryPart>;
  update: (id: string | number, data: Partial<InventoryPart>) => Promise<InventoryPart>;
  delete: (id: string | number) => Promise<{ ok: boolean; id: number }>;
  createPrintJob: (payload: CreatePrintJobPayload) => Promise<PrintJob>;
}

const IDB_NAME = 'radar_offline_inventory_v1';
const IDB_STORE = 'kv';
const KEY_SERVER_ITEMS = 'server_items';
const KEY_OUTBOX = 'outbox';
const KEY_LAST_SYNCED = 'last_synced_at';
const LOCAL_STORAGE_PREFIX = 'radar_offline_inv_v1:';
const INV_PORTAL_SESSION_KEY = 'radar_inv_portal_session_v1';
const AUTH_USER_CACHE_KEY = 'radar_offline_auth_user_v1';

export const LOCAL_ID_PREFIX = 'local-';

export const isLocalInventoryId = (id?: string | number | null): boolean =>
  String(id || '').startsWith(LOCAL_ID_PREFIX);

export const formatInventoryDisplayId = (id?: string | number | null): string => {
  const str = String(id || '').trim();
  if (!str) return '—';
  if (isLocalInventoryId(str)) return 'LOCAL';
  return str;
};

export const isBrowserOnline = (): boolean => {
  if (typeof navigator === 'undefined') return true;
  if (typeof navigator.onLine === 'boolean') return navigator.onLine;
  return true;
};

export const isLikelyNetworkError = (error: unknown): boolean => {
  if (!isBrowserOnline()) return true;
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  if (error.name === 'TypeError' && (msg.includes('fetch') || msg.includes('network') || msg.includes('load failed'))) {
    return true;
  }
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('load failed') ||
    msg.includes('internet connection') ||
    msg.includes('offline') ||
    msg.includes('el servidor se está actualizando') ||
    msg.includes('no respondió a tiempo') ||
    msg.includes('no fue posible obtener la proteccion de seguridad')
  );
};

export const isAuthExpiredError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  return msg.includes('sesión expirada') || msg.includes('sesion expirada') || msg.includes('unauthorized') || msg.includes('401');
};

// Remembered session helpers for offline reopen
export interface InvPortalUser {
  id: number;
  name: string;
  email: string;
  role: string;
}

const parseRememberedInvPortalSession = (): { authenticated: boolean; user: InvPortalUser | null } => {
  if (typeof window === 'undefined') return { authenticated: false, user: null };
  try {
    const raw = window.localStorage.getItem(INV_PORTAL_SESSION_KEY);
    if (!raw) return { authenticated: false, user: null };
    const parsed = JSON.parse(raw) as { authenticated?: boolean; user?: InvPortalUser | null };
    return { authenticated: Boolean(parsed?.authenticated), user: parsed?.user || null };
  } catch {
    return { authenticated: false, user: null };
  }
};

export const readRememberedInvPortalSession = (): boolean => parseRememberedInvPortalSession().authenticated;

export const readRememberedInvPortalUser = (): InvPortalUser | null => parseRememberedInvPortalSession().user;

export const writeRememberedInvPortalSession = (authenticated: boolean, user?: InvPortalUser | null): void => {
  if (typeof window === 'undefined') return;
  try {
    if (authenticated) {
      window.localStorage.setItem(
        INV_PORTAL_SESSION_KEY,
        JSON.stringify({ authenticated: true, user: user || null, savedAt: new Date().toISOString() }),
      );
    } else {
      window.localStorage.removeItem(INV_PORTAL_SESSION_KEY);
    }
  } catch {
    // ignore storage quota / private browsing errors
  }
};

export const readRememberedAuthUser = <T = Record<string, unknown>>(): T | null => {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(AUTH_USER_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { user?: T };
    return parsed?.user ?? null;
  } catch {
    return null;
  }
};

export const writeRememberedAuthUser = (user: unknown | null): void => {
  if (typeof window === 'undefined') return;
  try {
    if (user) {
      window.localStorage.setItem(
        AUTH_USER_CACHE_KEY,
        JSON.stringify({ user, savedAt: new Date().toISOString() }),
      );
    } else {
      window.localStorage.removeItem(AUTH_USER_CACHE_KEY);
    }
  } catch {
    // ignore storage quota / private browsing errors
  }
};

const createMemoryStorage = (): OfflineStorageAdapter => {
  const map = new Map<string, unknown>();
  return {
    async get<T>(key: string): Promise<T | null> {
      return (map.has(key) ? (map.get(key) as T) : null);
    },
    async set<T>(key: string, value: T): Promise<void> {
      map.set(key, value);
    },
  };
};

const createBrowserStorage = (): OfflineStorageAdapter => {
  const fallbackMemory = createMemoryStorage();
  let dbPromise: Promise<IDBDatabase | null> | null = null;

  const openDb = (): Promise<IDBDatabase | null> => {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase | null>((resolve) => {
        try {
          const req = indexedDB.open(IDB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) {
              db.createObjectStore(IDB_STORE, { keyPath: 'key' });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return dbPromise;
  };

  const readLocalStorage = <T>(key: string): T | null => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage.getItem(`${LOCAL_STORAGE_PREFIX}${key}`);
      return raw ? (JSON.parse(raw) as T) : null;
    } catch {
      return null;
    }
  };

  const writeLocalStorage = <T>(key: string, value: T): void => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(`${LOCAL_STORAGE_PREFIX}${key}`, JSON.stringify(value));
    } catch {
      // ignore quota errors; IndexedDB holds full dataset
    }
  };

  return {
    async get<T>(key: string): Promise<T | null> {
      const db = await openDb();
      if (db) {
        try {
          const result = await new Promise<T | null>((resolve) => {
            const tx = db.transaction(IDB_STORE, 'readonly');
            const store = tx.objectStore(IDB_STORE);
            const req = store.get(key);
            req.onsuccess = () => {
              const row = req.result as { key: string; value: T } | undefined;
              resolve(row ? row.value : null);
            };
            req.onerror = () => resolve(null);
          });
          if (result !== null) return result;
        } catch {
          // fall through to localStorage
        }
      }
      const ls = readLocalStorage<T>(key);
      if (ls !== null) return ls;
      return fallbackMemory.get<T>(key);
    },

    async set<T>(key: string, value: T): Promise<void> {
      await fallbackMemory.set(key, value);
      const db = await openDb();
      if (db) {
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, 'readwrite');
            const store = tx.objectStore(IDB_STORE);
            store.put({ key, value });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
          // Mirror lightweight keys to localStorage too (skip huge arrays if quota tight)
          if (key !== KEY_SERVER_ITEMS) {
            writeLocalStorage(key, value);
          }
          return;
        } catch {
          // fall through to localStorage
        }
      }
      writeLocalStorage(key, value);
    },
  };
};

const generateMutationId = () =>
  `op-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const generateLocalItemId = () =>
  `${LOCAL_ID_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

export const describePartMutation = (
  type: OfflineMutationType,
  payload?: Partial<InventoryPart> | CreatePrintJobPayload,
  fallbackId?: string,
): string => {
  if (type === 'print_job') {
    const p = payload as CreatePrintJobPayload | undefined;
    return `Etiqueta: ${p?.pieza || 'Pieza'}${p?.ubicacion ? ` (${p.ubicacion})` : ''}`;
  }
  const part = payload as Partial<InventoryPart> | undefined;
  const vehicle = [part?.year, part?.brand, part?.model].filter(Boolean).join(' ').trim();
  const partLabel = [vehicle || (fallbackId ? `#${formatInventoryDisplayId(fallbackId)}` : 'Pieza'), part?.partType]
    .filter(Boolean)
    .join(' · ');
  if (type === 'create') return `Agregar: ${partLabel}`;
  if (type === 'delete') return `Eliminar: ${partLabel}`;
  if (part?.status && !part.year && !part.brand) {
    const st = part.status === 'vendido' ? 'Vendida' : part.status === 'reservado' ? 'HOLD' : 'Disponible';
    return `Estado → ${st} (${partLabel})`;
  }
  return `Editar: ${partLabel}`;
};

/**
 * Pure projection: replays queued local mutations on top of the last server snapshot.
 * Guarantees deterministic UI state across restarts, edits, deletes, and failed retries.
 */
export const computeEffectiveInventory = (
  serverItems: InventoryPart[],
  outbox: OfflineInventoryMutation[],
): InventoryPart[] => {
  const byId = new Map<string, InventoryPart>();
  const order: string[] = [];

  for (const item of serverItems) {
    const id = String(item.id);
    byId.set(id, { ...item, id });
    order.push(id);
  }

  for (const op of outbox) {
    if (op.type === 'print_job') continue;

    if (op.type === 'create') {
      const payload = (op.payload || {}) as Partial<InventoryPart>;
      const id = String(op.targetId);
      const localPart: InventoryPart = {
        id,
        year: String(payload.year || ''),
        brand: String(payload.brand || ''),
        model: String(payload.model || ''),
        partType: String(payload.partType || 'Motor'),
        engineSpecs: payload.engineSpecs || undefined,
        vin: payload.vin || undefined,
        palletNumber: payload.palletNumber || undefined,
        status: (payload.status || 'disponible').toLowerCase(),
        price: payload.price ?? 0,
        cost: payload.cost,
        notes: payload.notes || '',
        yearFrom: payload.yearFrom || '',
        yearTo: payload.yearTo || '',
        isExactYearOnly: Boolean(payload.isExactYearOnly),
        createdAt: op.createdAt,
        updatedAt: op.createdAt,
        soldAt: payload.soldAt ?? null,
      };
      byId.set(id, localPart);
      if (!order.includes(id)) {
        order.unshift(id);
      }
    } else if (op.type === 'update') {
      const id = String(op.targetId);
      const existing = byId.get(id);
      if (existing) {
        const patch = (op.payload || {}) as Partial<InventoryPart>;
        byId.set(id, {
          ...existing,
          ...patch,
          id,
          updatedAt: op.createdAt,
        });
      }
    } else if (op.type === 'delete') {
      const id = String(op.targetId);
      byId.delete(id);
      const idx = order.indexOf(id);
      if (idx >= 0) order.splice(idx, 1);
    }
  }

  return order.map((id) => byId.get(id)).filter((item): item is InventoryPart => Boolean(item));
};

const defaultApiAdapter: OfflineSyncApiAdapter = {
  list: () => inventoryApi.list(),
  create: (data) => inventoryApi.create(data),
  update: (id, data) => inventoryApi.update(id, data),
  delete: (id) => inventoryApi.delete(id),
  createPrintJob: (payload) => printJobsApi.create(payload),
};

export interface OfflineInventoryEngine {
  hydrate: () => Promise<{ items: InventoryPart[]; snapshot: OfflineSyncSnapshot }>;
  getSnapshot: () => OfflineSyncSnapshot;
  subscribe: (listener: (snapshot: OfflineSyncSnapshot) => void) => () => void;
  loadInventory: () => Promise<{ items: InventoryPart[]; fromCache: boolean; lastSyncedAt: string | null }>;
  createPart: (payload: Partial<InventoryPart>) => Promise<{ item: InventoryPart; queued: boolean }>;
  updatePart: (
    id: string,
    payload: Partial<InventoryPart>,
    existingItem?: InventoryPart | null,
  ) => Promise<{ item: InventoryPart; queued: boolean }>;
  deletePart: (id: string, existingItem?: InventoryPart | null) => Promise<{ queued: boolean }>;
  enqueueRemotePrintJob: (payload: CreatePrintJobPayload) => Promise<{ job?: PrintJob; queued: boolean }>;
  syncNow: (options?: { includeFailed?: boolean }) => Promise<OfflineSyncResult>;
  retryMutation: (mutationId: string) => Promise<OfflineSyncResult>;
  discardMutation: (mutationId: string) => Promise<InventoryPart[]>;
  startAutoSync: () => () => void;
  setOnlineStateForTest?: (online: boolean) => void;
}

export const createOfflineInventoryEngine = (options?: {
  storage?: OfflineStorageAdapter;
  api?: OfflineSyncApiAdapter;
  getOnline?: () => boolean;
}): OfflineInventoryEngine => {
  const storage = options?.storage ?? createBrowserStorage();
  const api = options?.api ?? defaultApiAdapter;
  let forcedOnline: boolean | null = null;
  const checkOnline = () => (forcedOnline !== null ? forcedOnline : (options?.getOnline ? options.getOnline() : isBrowserOnline()));

  let hydrated = false;
  let serverItems: InventoryPart[] = [];
  let outbox: OfflineInventoryMutation[] = [];
  let lastSyncedAt: string | null = null;
  let isSyncing = false;
  let lastSyncError: string | null = null;

  const listeners = new Set<(snapshot: OfflineSyncSnapshot) => void>();

  const buildSnapshot = (): OfflineSyncSnapshot => {
    const pendingIds = new Set<string>();
    const failedIds = new Set<string>();
    let pendingCount = 0;
    let failedCount = 0;

    for (const op of outbox) {
      if (op.status === 'failed') {
        failedCount += 1;
        if (op.type !== 'print_job') failedIds.add(op.targetId);
      } else {
        pendingCount += 1;
        if (op.type !== 'print_job') pendingIds.add(op.targetId);
      }
    }

    return {
      isOnline: checkOnline(),
      isSyncing,
      lastSyncedAt,
      outbox: [...outbox],
      pendingCount,
      failedCount,
      pendingIds,
      failedIds,
      lastSyncError,
    };
  };

  const emit = () => {
    const snap = buildSnapshot();
    for (const listener of listeners) {
      try {
        listener(snap);
      } catch {
        // isolate subscriber errors
      }
    }
  };

  const notifyInventoryUpdated = () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('radar:offline-inventory-changed'));
    }
  };

  const persistAll = async () => {
    await Promise.all([
      storage.set(KEY_SERVER_ITEMS, serverItems),
      storage.set(KEY_OUTBOX, outbox),
      storage.set(KEY_LAST_SYNCED, lastSyncedAt),
    ]);
  };

  const ensureHydrated = async () => {
    if (hydrated) return;
    const [storedItems, storedOutbox, storedLastSynced] = await Promise.all([
      storage.get<InventoryPart[]>(KEY_SERVER_ITEMS),
      storage.get<OfflineInventoryMutation[]>(KEY_OUTBOX),
      storage.get<string | null>(KEY_LAST_SYNCED),
    ]);
    if (Array.isArray(storedItems)) serverItems = storedItems;
    if (Array.isArray(storedOutbox)) {
      // Any mutation left in "syncing" state from a killed tab returns to "pending"
      outbox = storedOutbox.map((op) => (op.status === 'syncing' ? { ...op, status: 'pending' } : op));
    }
    if (typeof storedLastSynced === 'string') lastSyncedAt = storedLastSynced;
    hydrated = true;
    emit();
  };

  const enqueueCreate = async (payload: Partial<InventoryPart>): Promise<InventoryPart> => {
    await ensureHydrated();
    const targetId = generateLocalItemId();
    const now = new Date().toISOString();
    const op: OfflineInventoryMutation = {
      id: generateMutationId(),
      type: 'create',
      targetId,
      payload: { ...payload },
      createdAt: now,
      status: 'pending',
      attempts: 0,
      lastError: null,
      summary: describePartMutation('create', payload, targetId),
    };
    outbox = [...outbox, op];
    await storage.set(KEY_OUTBOX, outbox);
    emit();
    notifyInventoryUpdated();
    const effective = computeEffectiveInventory(serverItems, outbox);
    return effective.find((item) => item.id === targetId)!;
  };

  const enqueueUpdate = async (
    id: string,
    payload: Partial<InventoryPart>,
    existingItem?: InventoryPart | null,
  ): Promise<InventoryPart> => {
    await ensureHydrated();
    const targetId = String(id);
    const now = new Date().toISOString();

    // Coalesce into an existing pending create or update for the same targetId (Last-Write-Wins)
    const pendingCreateIdx = outbox.findIndex(
      (op) => op.type === 'create' && op.targetId === targetId && op.status !== 'syncing',
    );
    if (pendingCreateIdx >= 0) {
      const prev = outbox[pendingCreateIdx];
      const mergedPayload = { ...(prev.payload as Partial<InventoryPart>), ...payload };
      outbox = outbox.map((op, idx) =>
        idx === pendingCreateIdx
          ? {
              ...op,
              payload: mergedPayload,
              status: 'pending',
              lastError: null,
              summary: describePartMutation('create', mergedPayload, targetId),
            }
          : op,
      );
    } else {
      const pendingUpdateIdx = outbox.findIndex(
        (op) => op.type === 'update' && op.targetId === targetId && op.status !== 'syncing',
      );
      if (pendingUpdateIdx >= 0) {
        const prev = outbox[pendingUpdateIdx];
        const mergedPayload = { ...(prev.payload as Partial<InventoryPart>), ...payload };
        outbox = outbox.map((op, idx) =>
          idx === pendingUpdateIdx
            ? {
                ...op,
                payload: mergedPayload,
                createdAt: now,
                status: 'pending',
                lastError: null,
                summary: describePartMutation('update', { ...(existingItem || {}), ...mergedPayload }, targetId),
              }
            : op,
        );
      } else {
        const op: OfflineInventoryMutation = {
          id: generateMutationId(),
          type: 'update',
          targetId,
          payload: { ...payload },
          createdAt: now,
          status: 'pending',
          attempts: 0,
          lastError: null,
          summary: describePartMutation('update', { ...(existingItem || {}), ...payload }, targetId),
        };
        outbox = [...outbox, op];
      }
    }

    await storage.set(KEY_OUTBOX, outbox);
    emit();
    notifyInventoryUpdated();
    const effective = computeEffectiveInventory(serverItems, outbox);
    const updated = effective.find((item) => item.id === targetId);
    if (updated) return updated;
    return {
      ...(existingItem || {
        id: targetId,
        year: '',
        brand: '',
        model: '',
        partType: 'Motor',
      }),
      ...payload,
      id: targetId,
      updatedAt: now,
    };
  };

  const enqueueDelete = async (id: string, existingItem?: InventoryPart | null): Promise<void> => {
    await ensureHydrated();
    const targetId = String(id);
    if (isLocalInventoryId(targetId)) {
      // Never reached server: simply cancel all queued mutations for this local item
      outbox = outbox.filter((op) => op.targetId !== targetId);
      await storage.set(KEY_OUTBOX, outbox);
      emit();
      notifyInventoryUpdated();
      return;
    }

    // Remove superseded pending updates for this item and enqueue delete
    const filtered = outbox.filter((op) => !(op.targetId === targetId && op.type === 'update' && op.status !== 'syncing'));
    const op: OfflineInventoryMutation = {
      id: generateMutationId(),
      type: 'delete',
      targetId,
      createdAt: new Date().toISOString(),
      status: 'pending',
      attempts: 0,
      lastError: null,
      summary: describePartMutation('delete', existingItem || undefined, targetId),
    };
    outbox = [...filtered, op];
    await storage.set(KEY_OUTBOX, outbox);
    emit();
    notifyInventoryUpdated();
  };

  const enqueuePrintJob = async (payload: CreatePrintJobPayload): Promise<void> => {
    await ensureHydrated();
    const op: OfflineInventoryMutation = {
      id: generateMutationId(),
      type: 'print_job',
      targetId: `print-${Date.now()}`,
      payload: { ...payload },
      createdAt: new Date().toISOString(),
      status: 'pending',
      attempts: 0,
      lastError: null,
      summary: describePartMutation('print_job', payload),
    };
    outbox = [...outbox, op];
    await storage.set(KEY_OUTBOX, outbox);
    emit();
  };

  const syncNow = async (syncOptions?: { includeFailed?: boolean }): Promise<OfflineSyncResult> => {
    await ensureHydrated();
    if (!checkOnline()) {
      emit();
      return {
        syncedCount: 0,
        failedCount: outbox.filter((op) => op.status === 'failed').length,
        remainingCount: outbox.length,
        authExpired: false,
        skippedOffline: true,
      };
    }

    if (isSyncing) {
      return {
        syncedCount: 0,
        failedCount: outbox.filter((op) => op.status === 'failed').length,
        remainingCount: outbox.length,
        authExpired: false,
        skippedOffline: false,
      };
    }

    const includeFailed = Boolean(syncOptions?.includeFailed);
    const eligibleIds = outbox
      .filter((op) => op.status === 'pending' || (includeFailed && op.status === 'failed'))
      .map((op) => op.id);

    if (eligibleIds.length === 0) {
      return {
        syncedCount: 0,
        failedCount: outbox.filter((op) => op.status === 'failed').length,
        remainingCount: outbox.length,
        authExpired: false,
        skippedOffline: false,
      };
    }

    isSyncing = true;
    lastSyncError = null;
    emit();

    let syncedCount = 0;
    let authExpired = false;

    try {
      for (const opId of eligibleIds) {
        const current = outbox.find((item) => item.id === opId);
        if (!current) continue;

        outbox = outbox.map((item) =>
          item.id === opId ? { ...item, status: 'syncing', lastError: null } : item,
        );
        emit();

        try {
          if (current.type === 'create') {
            const created = await api.create((current.payload || {}) as Partial<InventoryPart>);
            const realId = String(created.id);
            const oldId = current.targetId;
            // Remove completed op and remap any queued ops that targeted the local temp id
            outbox = outbox
              .filter((item) => item.id !== opId)
              .map((item) => (item.targetId === oldId ? { ...item, targetId: realId } : item));
            serverItems = [
              { ...created, id: realId },
              ...serverItems.filter((it) => String(it.id) !== realId),
            ];
            syncedCount += 1;
          } else if (current.type === 'update') {
            const updated = await api.update(current.targetId, (current.payload || {}) as Partial<InventoryPart>);
            const realId = String(updated.id);
            outbox = outbox.filter((item) => item.id !== opId);
            serverItems = serverItems.some((it) => String(it.id) === realId)
              ? serverItems.map((it) => (String(it.id) === realId ? { ...updated, id: realId } : it))
              : [{ ...updated, id: realId }, ...serverItems];
            syncedCount += 1;
          } else if (current.type === 'delete') {
            await api.delete(current.targetId);
            outbox = outbox.filter((item) => item.id !== opId);
            serverItems = serverItems.filter((it) => String(it.id) !== String(current.targetId));
            syncedCount += 1;
          } else if (current.type === 'print_job') {
            await api.createPrintJob(current.payload as CreatePrintJobPayload);
            outbox = outbox.filter((item) => item.id !== opId);
            syncedCount += 1;
          }

          await persistAll();
          emit();
        } catch (err) {
          if (isLikelyNetworkError(err)) {
            // Signal dropped mid-sync: revert to pending and stop batch cleanly
            outbox = outbox.map((item) =>
              item.id === opId ? { ...item, status: 'pending', lastError: null } : item,
            );
            await storage.set(KEY_OUTBOX, outbox);
            emit();
            break;
          }

          const message = err instanceof Error ? err.message : 'Error al sincronizar este cambio.';
          if (isAuthExpiredError(err)) {
            authExpired = true;
            lastSyncError = 'Sesión expirada. Ingresa tu código para sincronizar los cambios pendientes.';
            outbox = outbox.map((item) =>
              item.id === opId
                ? { ...item, status: 'failed', attempts: item.attempts + 1, lastError: lastSyncError }
                : item,
            );
            await storage.set(KEY_OUTBOX, outbox);
            emit();
            break;
          }

          // Validation or conflict error on this item: mark failed and continue with others
          lastSyncError = message;
          outbox = outbox.map((item) =>
            item.id === opId
              ? { ...item, status: 'failed', attempts: item.attempts + 1, lastError: message }
              : item,
          );
          await storage.set(KEY_OUTBOX, outbox);
          emit();
        }
      }

      // Refresh full snapshot from server after syncing at least 1 change
      if (syncedCount > 0 && checkOnline() && !authExpired) {
        try {
          const fresh = await api.list();
          serverItems = fresh.map((item) => ({ ...item, id: String(item.id) }));
          lastSyncedAt = new Date().toISOString();
          await persistAll();
        } catch {
          // Keep locally updated serverItems until next successful refresh
        }
      }
    } finally {
      isSyncing = false;
      emit();
      if (syncedCount > 0) {
        notifyInventoryUpdated();
      }
    }

    return {
      syncedCount,
      failedCount: outbox.filter((op) => op.status === 'failed').length,
      remainingCount: outbox.length,
      authExpired,
      skippedOffline: false,
    };
  };

  let autoSyncCount = 0;
  let teardownAutoSync: (() => void) | null = null;

  return {
    async hydrate() {
      await ensureHydrated();
      return {
        items: computeEffectiveInventory(serverItems, outbox),
        snapshot: buildSnapshot(),
      };
    },

    getSnapshot() {
      return buildSnapshot();
    },

    subscribe(listener) {
      listeners.add(listener);
      listener(buildSnapshot());
      return () => {
        listeners.delete(listener);
      };
    },

    async loadInventory() {
      await ensureHydrated();

      if (!checkOnline()) {
        emit();
        return {
          items: computeEffectiveInventory(serverItems, outbox),
          fromCache: true,
          lastSyncedAt,
        };
      }

      // Flush pending local changes first if any exist so server list reflects them
      if (outbox.some((op) => op.status === 'pending')) {
        await syncNow({ includeFailed: false });
      }

      try {
        const fresh = await api.list();
        serverItems = fresh.map((item) => ({ ...item, id: String(item.id) }));
        lastSyncedAt = new Date().toISOString();
        await persistAll();
        emit();
        return {
          items: computeEffectiveInventory(serverItems, outbox),
          fromCache: false,
          lastSyncedAt,
        };
      } catch (err) {
        if (isLikelyNetworkError(err)) {
          emit();
          return {
            items: computeEffectiveInventory(serverItems, outbox),
            fromCache: true,
            lastSyncedAt,
          };
        }
        // If we have cached data and it's not an auth error, still throw auth errors so portal handles 401
        throw err;
      }
    },

    async createPart(payload) {
      await ensureHydrated();
      if (!checkOnline()) {
        const item = await enqueueCreate(payload);
        return { item, queued: true };
      }

      try {
        const created = await api.create(payload);
        const normalized = { ...created, id: String(created.id) };
        serverItems = [normalized, ...serverItems.filter((it) => String(it.id) !== normalized.id)];
        lastSyncedAt = new Date().toISOString();
        await persistAll();
        emit();
        return { item: normalized, queued: false };
      } catch (err) {
        if (isLikelyNetworkError(err)) {
          const item = await enqueueCreate(payload);
          return { item, queued: true };
        }
        throw err;
      }
    },

    async updatePart(id, payload, existingItem) {
      await ensureHydrated();
      const targetId = String(id);
      if (isLocalInventoryId(targetId) || !checkOnline()) {
        const item = await enqueueUpdate(targetId, payload, existingItem);
        return { item, queued: true };
      }

      try {
        const updated = await api.update(targetId, payload);
        const normalized = { ...updated, id: String(updated.id) };
        serverItems = serverItems.some((it) => String(it.id) === normalized.id)
          ? serverItems.map((it) => (String(it.id) === normalized.id ? normalized : it))
          : [normalized, ...serverItems];
        lastSyncedAt = new Date().toISOString();
        await persistAll();
        emit();
        return { item: normalized, queued: false };
      } catch (err) {
        if (isLikelyNetworkError(err)) {
          const item = await enqueueUpdate(targetId, payload, existingItem);
          return { item, queued: true };
        }
        throw err;
      }
    },

    async deletePart(id, existingItem) {
      await ensureHydrated();
      const targetId = String(id);
      if (isLocalInventoryId(targetId) || !checkOnline()) {
        await enqueueDelete(targetId, existingItem);
        return { queued: true };
      }

      try {
        await api.delete(targetId);
        serverItems = serverItems.filter((it) => String(it.id) !== targetId);
        outbox = outbox.filter((op) => op.targetId !== targetId);
        lastSyncedAt = new Date().toISOString();
        await persistAll();
        emit();
        return { queued: false };
      } catch (err) {
        if (isLikelyNetworkError(err)) {
          await enqueueDelete(targetId, existingItem);
          return { queued: true };
        }
        throw err;
      }
    },

    async enqueueRemotePrintJob(payload) {
      await ensureHydrated();
      if (!checkOnline()) {
        await enqueuePrintJob(payload);
        return { queued: true };
      }

      try {
        const job = await api.createPrintJob(payload);
        return { job, queued: false };
      } catch (err) {
        if (isLikelyNetworkError(err)) {
          await enqueuePrintJob(payload);
          return { queued: true };
        }
        throw err;
      }
    },

    syncNow,

    async retryMutation(mutationId) {
      await ensureHydrated();
      outbox = outbox.map((op) =>
        op.id === mutationId ? { ...op, status: 'pending', lastError: null } : op,
      );
      await storage.set(KEY_OUTBOX, outbox);
      emit();
      return syncNow({ includeFailed: false });
    },

    async discardMutation(mutationId) {
      await ensureHydrated();
      outbox = outbox.filter((op) => op.id !== mutationId);
      if (outbox.every((op) => op.status !== 'failed')) {
        lastSyncError = null;
      }
      await storage.set(KEY_OUTBOX, outbox);
      emit();
      notifyInventoryUpdated();
      return computeEffectiveInventory(serverItems, outbox);
    },

    startAutoSync() {
      if (typeof window === 'undefined') return () => {};
      autoSyncCount += 1;
      if (autoSyncCount === 1) {
        const onOnline = () => {
          emit();
          void syncNow({ includeFailed: false });
        };
        const onOffline = () => {
          emit();
        };
        const onVisibility = () => {
          if (document.visibilityState === 'visible' && checkOnline() && outbox.some((op) => op.status === 'pending')) {
            void syncNow({ includeFailed: false });
          }
        };

        window.addEventListener('online', onOnline);
        window.addEventListener('offline', onOffline);
        document.addEventListener('visibilitychange', onVisibility);

        const intervalId = window.setInterval(() => {
          if (checkOnline() && !isSyncing && outbox.some((op) => op.status === 'pending')) {
            void syncNow({ includeFailed: false });
          }
        }, 30_000);

        teardownAutoSync = () => {
          window.removeEventListener('online', onOnline);
          window.removeEventListener('offline', onOffline);
          document.removeEventListener('visibilitychange', onVisibility);
          window.clearInterval(intervalId);
        };
      }

      return () => {
        autoSyncCount = Math.max(0, autoSyncCount - 1);
        if (autoSyncCount === 0 && teardownAutoSync) {
          teardownAutoSync();
          teardownAutoSync = null;
        }
      };
    },

    setOnlineStateForTest(online: boolean) {
      forcedOnline = online;
      emit();
    },
  };
};

// Singleton instance used by InventoryMobileApp and InventoryView
export const offlineInventoryStore = createOfflineInventoryEngine();

export const useOfflineInventorySync = (): OfflineSyncSnapshot => {
  const [snapshot, setSnapshot] = useState<OfflineSyncSnapshot>(() => offlineInventoryStore.getSnapshot());

  useEffect(() => {
    void offlineInventoryStore.hydrate();
    const unsub = offlineInventoryStore.subscribe(setSnapshot);
    const stopAuto = offlineInventoryStore.startAutoSync();
    return () => {
      unsub();
      stopAuto();
    };
  }, []);

  return snapshot;
};
