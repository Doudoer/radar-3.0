import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import {
  offlineInventoryStore,
  type OfflineInventoryMutation,
  type OfflineSyncSnapshot,
} from '../services/offlineInventoryStore';
import { useFeedback } from './FeedbackProvider';

export interface OfflineSyncBannerProps {
  snapshot: OfflineSyncSnapshot;
  onSynced?: () => void;
  compact?: boolean;
  className?: string;
}

const formatSyncClock = (iso: string | null): string => {
  if (!iso) return 'Sin sincronizar aún';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
};

const mutationIcon = (op: OfflineInventoryMutation): string => {
  if (op.type === 'create') return 'add_circle';
  if (op.type === 'delete') return 'delete';
  if (op.type === 'print_job') return 'print';
  return 'edit';
};

export const OfflineSyncBanner: React.FC<OfflineSyncBannerProps> = ({
  snapshot,
  onSynced,
  compact = false,
  className = '',
}) => {
  const { toast } = useFeedback();
  const [queueModalOpen, setQueueModalOpen] = useState(false);
  const [busyMutationId, setBusyMutationId] = useState<string | null>(null);

  const totalQueued = snapshot.outbox.length;
  const hasIssues = snapshot.failedCount > 0;
  const hasPending = snapshot.pendingCount > 0;

  const handleSyncAll = async (includeFailed = true) => {
    const result = await offlineInventoryStore.syncNow({ includeFailed });
    if (result.skippedOffline) {
      toast({
        title: 'Aún sin conexión',
        message: 'Tus cambios siguen guardados en el dispositivo y se subirán apenas vuelva internet.',
        tone: 'info',
      });
      return;
    }
    if (result.authExpired) {
      toast({
        title: 'Sesión expirada',
        message: 'Ingresa de nuevo tu código/sesión para subir los cambios pendientes.',
        tone: 'error',
      });
      return;
    }
    if (result.syncedCount > 0 && result.failedCount === 0) {
      toast({
        title: 'Sincronización completada',
        message: `${result.syncedCount} cambio${result.syncedCount === 1 ? '' : 's'} sincronizado${result.syncedCount === 1 ? '' : 's'}.`,
        tone: 'success',
      });
      onSynced?.();
    } else if (result.failedCount > 0) {
      toast({
        title: 'Algunos cambios no se sincronizaron',
        message: `${result.failedCount} pendiente${result.failedCount === 1 ? '' : 's'} con error. Revisa la cola para reintentar.`,
        tone: 'error',
      });
      onSynced?.();
    } else {
      onSynced?.();
    }
  };

  const handleRetryOne = async (mutationId: string) => {
    setBusyMutationId(mutationId);
    try {
      const result = await offlineInventoryStore.retryMutation(mutationId);
      if (result.syncedCount > 0) {
        toast({ title: 'Cambio sincronizado', message: 'Actualizado en el servidor.', tone: 'success' });
        onSynced?.();
      } else if (result.skippedOffline) {
        toast({ title: 'Sin conexión', message: 'Conéctate a internet para reintentar.', tone: 'info' });
      }
    } finally {
      setBusyMutationId(null);
    }
  };

  const handleDiscardOne = async (mutationId: string) => {
    setBusyMutationId(mutationId);
    try {
      await offlineInventoryStore.discardMutation(mutationId);
      toast({ title: 'Cambio descartado', message: 'Se restauró el valor del servidor.', tone: 'info' });
      onSynced?.();
    } finally {
      setBusyMutationId(null);
    }
  };

  // Determine banner tone
  const isOffline = !snapshot.isOnline;

  let containerClasses =
    'border-emerald-500/25 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300';
  let statusIcon = 'cloud_done';
  let headline = `En línea · Sinc. ${formatSyncClock(snapshot.lastSyncedAt)}`;
  let subtitle: string | null = null;

  if (isOffline) {
    containerClasses = 'border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-200';
    statusIcon = 'cloud_off';
    headline = totalQueued > 0
      ? `Modo offline · ${totalQueued} cambio${totalQueued === 1 ? '' : 's'} guardado${totalQueued === 1 ? '' : 's'} localmente`
      : 'Modo sin conexión · Trabajando con copia local';
    subtitle = 'Puedes buscar, crear, editar e imprimir en tu teléfono. Se sincronizará automáticamente al volver la señal.';
  } else if (snapshot.isSyncing) {
    containerClasses = 'border-cyan-500/40 bg-cyan-500/12 text-cyan-800 dark:text-cyan-200';
    statusIcon = 'sync';
    headline = `Sincronizando ${totalQueued || ''} cambio${totalQueued === 1 ? '' : 's'}…`;
    subtitle = 'Subiendo cambios locales al servidor.';
  } else if (hasIssues) {
    containerClasses = 'border-rose-500/45 bg-rose-500/12 text-rose-700 dark:text-rose-200';
    statusIcon = 'sync_problem';
    headline = `${snapshot.failedCount} cambio${snapshot.failedCount === 1 ? '' : 's'} con error de sincronización`;
    subtitle = snapshot.lastSyncError || 'Revisa los detalles o pulsa Reintentar.';
  } else if (hasPending) {
    containerClasses = 'border-indigo-500/40 bg-indigo-500/12 text-indigo-800 dark:text-indigo-200';
    statusIcon = 'cloud_upload';
    headline = `${snapshot.pendingCount} cambio${snapshot.pendingCount === 1 ? '' : 's'} pendiente${snapshot.pendingCount === 1 ? '' : 's'} de sincronizar`;
    subtitle = 'Listo para subir al servidor.';
  }

  return (
    <>
      <div
        data-testid="offline-sync-banner"
        role="status"
        aria-live="polite"
        className={`rounded-2xl border px-3.5 ${compact && !isOffline && !hasIssues && !hasPending && !snapshot.isSyncing ? 'py-1.5' : 'py-2.5'} transition-colors ${containerClasses} ${className}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <span
              aria-hidden="true"
              className={`material-symbols-outlined text-[18px] shrink-0 mt-0.5 ${snapshot.isSyncing ? 'animate-spin' : ''}`}
            >
              {statusIcon}
            </span>
            <div className="min-w-0">
              <p className="text-xs font-extrabold leading-tight">{headline}</p>
              {subtitle && (
                <p className="mt-0.5 text-[11px] opacity-90 leading-snug">{subtitle}</p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {totalQueued > 0 && (
              <button
                type="button"
                onClick={() => setQueueModalOpen(true)}
                className="inline-flex items-center gap-1 rounded-xl border border-current/25 bg-[var(--bg-card)]/75 px-2.5 py-1.5 text-[11px] font-bold hover:bg-[var(--bg-card)] cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[14px]">list_alt</span>
                <span>Ver ({totalQueued})</span>
              </button>
            )}

            {!isOffline && (hasPending || hasIssues) && (
              <button
                type="button"
                disabled={snapshot.isSyncing}
                onClick={() => { void handleSyncAll(true); }}
                className="inline-flex items-center gap-1 rounded-xl bg-[var(--brand-solid)] hover:bg-[var(--brand-hover)] px-3 py-1.5 text-[11px] font-bold !text-white disabled:opacity-50 cursor-pointer"
              >
                <span
                  aria-hidden="true"
                  className={`material-symbols-outlined text-[14px] ${snapshot.isSyncing ? 'animate-spin' : ''}`}
                >
                  sync
                </span>
                <span>{hasIssues ? 'Reintentar' : 'Sincronizar'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {queueModalOpen && typeof document !== 'undefined' && createPortal(
        <div
          className="horizon-modal fixed inset-0 z-[155] flex items-end sm:items-center justify-center bg-[#050814]/80 p-0 sm:p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setQueueModalOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="radar-offline-queue-title"
            className="flex max-h-[88dvh] w-full sm:max-w-lg flex-col overflow-hidden rounded-t-3xl sm:rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-2xl"
          >
            <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-cyan-500/15 border border-cyan-500/35 text-cyan-500">
                  <span aria-hidden="true" className="material-symbols-outlined text-[20px]">sync</span>
                </span>
                <div className="min-w-0">
                  <h2 id="radar-offline-queue-title" className="text-sm font-black text-[var(--text-heading)] truncate">
                    Cola de Sincronización Offline
                  </h2>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    {snapshot.isOnline ? 'En línea' : 'Sin conexión'} · Última sync: {formatSyncClock(snapshot.lastSyncedAt)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setQueueModalOpen(false)}
                aria-label="Cerrar cola de sincronización"
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] cursor-pointer"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2.5 bg-[var(--bg-primary)]">
              {snapshot.outbox.length === 0 ? (
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-6 text-center space-y-1.5">
                  <span aria-hidden="true" className="material-symbols-outlined text-[32px] text-emerald-500">cloud_done</span>
                  <p className="text-sm font-bold text-[var(--text-heading)]">Todo sincronizado</p>
                  <p className="text-xs text-[var(--text-secondary)]">No hay cambios pendientes en este dispositivo.</p>
                </div>
              ) : (
                snapshot.outbox.map((op) => {
                  const isFailed = op.status === 'failed';
                  const isBusy = busyMutationId === op.id || op.status === 'syncing';
                  return (
                    <div
                      key={op.id}
                      className={`rounded-2xl border p-3.5 bg-[var(--bg-card)] space-y-2 ${
                        isFailed ? 'border-rose-500/45' : 'border-[var(--border-color)]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2 min-w-0">
                          <span
                            aria-hidden="true"
                            className={`material-symbols-outlined text-[18px] mt-0.5 shrink-0 ${
                              isFailed ? 'text-rose-500' : 'text-amber-500'
                            }`}
                          >
                            {mutationIcon(op)}
                          </span>
                          <div className="min-w-0">
                            <p className="text-xs font-bold text-[var(--text-heading)] break-words">
                              {op.summary}
                            </p>
                            <p className="text-[10.5px] font-mono text-[var(--text-muted)]">
                              {formatSyncClock(op.createdAt)} · {isFailed ? `Error (${op.attempts} intento${op.attempts === 1 ? '' : 's'})` : op.status === 'syncing' ? 'Sincronizando…' : 'Pendiente'}
                            </p>
                          </div>
                        </div>

                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold border ${
                            isFailed
                              ? 'border-rose-500/40 bg-rose-500/12 text-rose-600 dark:text-rose-300'
                              : 'border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          {isFailed ? 'Error' : op.status === 'syncing' ? 'Subiendo' : 'En cola'}
                        </span>
                      </div>

                      {op.lastError && (
                        <p className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-600 dark:text-rose-300">
                          {op.lastError}
                        </p>
                      )}

                      <div className="flex items-center justify-end gap-2 pt-1">
                        {snapshot.isOnline && (
                          <button
                            type="button"
                            disabled={isBusy || snapshot.isSyncing}
                            onClick={() => { void handleRetryOne(op.id); }}
                            className="inline-flex items-center gap-1 rounded-xl border border-cyan-500/35 bg-cyan-500/12 px-2.5 py-1 text-[11px] font-bold text-cyan-700 dark:text-cyan-300 disabled:opacity-50 cursor-pointer"
                          >
                            <span aria-hidden="true" className={`material-symbols-outlined text-[14px] ${isBusy ? 'animate-spin' : ''}`}>sync</span>
                            <span>Reintentar</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => { void handleDiscardOne(op.id); }}
                          className="inline-flex items-center gap-1 rounded-xl border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-bold text-rose-600 dark:text-rose-300 disabled:opacity-50 cursor-pointer"
                        >
                          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">delete_outline</span>
                          <span>Descartar</span>
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-card)] px-4 py-3 pb-[calc(0.875rem+env(safe-area-inset-bottom))] flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setQueueModalOpen(false)}
                className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-2 text-xs font-bold text-[var(--text-secondary)] cursor-pointer"
              >
                Cerrar
              </button>
              {snapshot.outbox.length > 0 && (
                <button
                  type="button"
                  disabled={!snapshot.isOnline || snapshot.isSyncing}
                  onClick={() => { void handleSyncAll(true); }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-solid)] hover:bg-[var(--brand-hover)] px-4 py-2 text-xs font-bold !text-white disabled:opacity-50 cursor-pointer"
                >
                  <span aria-hidden="true" className={`material-symbols-outlined text-[16px] ${snapshot.isSyncing ? 'animate-spin' : ''}`}>sync</span>
                  <span>{snapshot.isSyncing ? 'Sincronizando…' : 'Sincronizar todo ahora'}</span>
                </button>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
};
