import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../services/apiFetch';

interface R2StatusResponse {
  enabled: boolean;
  configured: boolean;
  ready: boolean;
  endpoint: string;
  bucket: string;
  prefix: string;
  maskedAccessKeyId: string | null;
  hasSecretAccessKey: boolean;
  source: 'db' | 'env' | 'none';
  stats: {
    r2FilesCount: number;
    r2TotalBytes: number;
    localFilesCount: number;
    localTotalBytes: number;
    pendingDiskCount: number;
    pendingDiskBytes: number;
    r2LocalCopiesCount: number;
    r2LocalCopiesBytes: number;
    yardPendingResyncCount?: number;
  };
}

interface R2BackgroundJobState {
  jobId: string | null;
  mode: 'sync' | 'verify_and_purge' | 'resync_yard' | null;
  status: 'idle' | 'running' | 'paused' | 'completed' | 'failed';
  deleteLocal: boolean;
  bucket: string;
  totalCount: number;
  processedCount: number;
  succeededCount: number;
  succeededBytes: number;
  deletedLocalCount: number;
  freedBytes: number;
  missingOnDiskCount: number;
  missingInR2Count: number;
  failedCount: number;
  currentFile: string | null;
  foldersTouched: string[];
  errors: Array<{ filename: string; error: string }>;
  startedAt: string | null;
  finishedAt: string | null;
  cancelRequested: boolean;
}

interface R2DryRunSummary {
  migratedCount: number;
  migratedBytes: number;
  missingOnDiskCount: number;
  foldersTouched: string[];
}

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

export const CloudflareR2SettingsCard: React.FC = () => {
  const [status, setStatus] = useState<R2StatusResponse | null>(null);
  const [job, setJob] = useState<R2BackgroundJobState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [startingJob, setStartingJob] = useState<'sync' | 'verify_and_purge' | 'resync_yard' | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [downloadingZip, setDownloadingZip] = useState<'local' | 'all' | null>(null);
  const [dryRunSummary, setDryRunSummary] = useState<R2DryRunSummary | null>(null);
  const [deleteImmediatelyInStep1, setDeleteImmediatelyInStep1] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [endpoint, setEndpoint] = useState('');
  const [bucket, setBucket] = useState('archivos-rsy');
  const [prefix, setPrefix] = useState('');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');

  const applyStatus = useCallback((s: R2StatusResponse, syncDraft = false) => {
    setStatus(s);
    if (syncDraft) {
      setEnabled(Boolean(s.enabled));
      setEndpoint(s.endpoint || '');
      setBucket(s.bucket || 'archivos-rsy');
      setPrefix(s.prefix || '');
    }
  }, []);

  const loadJobAndStatus = useCallback(async (syncDraft = false) => {
    try {
      const res = await apiFetch('/storage/r2/job');
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        if (data.status) applyStatus(data.status as R2StatusResponse, syncDraft);
        if (data.job) setJob(data.job as R2BackgroundJobState);
      }
    } catch {
      // ignore initial error
    } finally {
      setLoading(false);
    }
  }, [applyStatus]);

  useEffect(() => {
    void loadJobAndStatus(true);
  }, [loadJobAndStatus]);

  // Poll live background job progress every 1.2s while running
  useEffect(() => {
    if (job?.status !== 'running') return;
    const timer = window.setInterval(() => {
      void loadJobAndStatus(false);
    }, 1200);
    return () => window.clearInterval(timer);
  }, [job?.status, loadJobAndStatus]);

  const handleSave = async (event?: React.FormEvent, overrideEnabled?: boolean) => {
    event?.preventDefault();
    setSaving(true);
    setFeedback(null);
    const autoActivateOnFirstConfig =
      overrideEnabled === undefined &&
      !status?.configured &&
      Boolean(endpoint.trim() && (bucket.trim() || 'archivos-rsy') && accessKeyId.trim() && secretAccessKey.trim());
    const effectiveEnabled = overrideEnabled !== undefined
      ? overrideEnabled
      : autoActivateOnFirstConfig
        ? true
        : enabled;
    try {
      const res = await apiFetch('/storage/r2', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: effectiveEnabled,
          endpoint: endpoint.trim(),
          bucket: bucket.trim() || 'archivos-rsy',
          prefix: prefix.trim(),
          ...(accessKeyId.trim() ? { accessKeyId: accessKeyId.trim() } : {}),
          ...(secretAccessKey.trim() ? { secretAccessKey: secretAccessKey.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || 'No se pudo guardar la configuración de Cloudflare R2.');
      }
      if (data.status) applyStatus(data.status as R2StatusResponse, true);
      setAccessKeyId('');
      setSecretAccessKey('');
      setFeedback({
        type: 'success',
        text: effectiveEnabled
          ? `Cloudflare R2 activado. Todas las imágenes nuevas suben automáticamente a "${bucket.trim() || 'archivos-rsy'}/<NUMERO_ORDEN>/" sin tocar el botón de sincronizar.`
          : 'Configuración de Cloudflare R2 guardada (subida automática desactivada).',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Error guardando configuración de R2.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const res = await apiFetch('/storage/r2/test', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: endpoint.trim(),
          bucket: bucket.trim() || 'archivos-rsy',
          prefix: prefix.trim(),
          ...(accessKeyId.trim() ? { accessKeyId: accessKeyId.trim() } : {}),
          ...(secretAccessKey.trim() ? { secretAccessKey: secretAccessKey.trim() } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.message || 'Falló la prueba de conexión con Cloudflare R2.');
      }
      setFeedback({
        type: 'success',
        text: data.message || 'Conexión verificada correctamente con Cloudflare R2.',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'No se pudo conectar con Cloudflare R2.',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSimulate = async () => {
    setSimulating(true);
    setFeedback(null);
    try {
      const res = await apiFetch('/storage/r2/migrate', {
        method: 'POST',
        body: JSON.stringify({ dryRun: true, deleteLocal: false, batchSize: 500 }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'No se pudo simular la migración.');
      if (data.status) applyStatus(data.status as R2StatusResponse, false);
      const mig = data.migration as R2DryRunSummary;
      setDryRunSummary(mig);
      setFeedback({
        type: 'success',
        text: mig.migratedCount > 0
          ? `Simulación lista: ${mig.migratedCount} archivo(s) en disco (${formatBytes(mig.migratedBytes)}) listos para subir en ${mig.foldersTouched.length} carpeta(s) de orden.`
          : mig.missingOnDiskCount > 0
            ? `Sin archivos físicos locales pendientes (${mig.missingOnDiskCount} registros apuntan a archivos que solo existen en otro servidor, ej. producción).`
            : 'Todos los archivos físicos locales ya están sincronizados en Cloudflare R2.',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Error simulando migración.',
      });
    } finally {
      setSimulating(false);
    }
  };

  const handleStartJob = async (mode: 'sync' | 'verify_and_purge' | 'resync_yard') => {
    setStartingJob(mode);
    setFeedback(null);
    setDryRunSummary(null);
    try {
      const res = await apiFetch('/storage/r2/job/start', {
        method: 'POST',
        body: JSON.stringify({
          mode,
          deleteLocal: mode === 'verify_and_purge' ? true : mode === 'sync' ? deleteImmediatelyInStep1 : false,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'No se pudo iniciar el proceso en segundo plano.');
      if (data.status) applyStatus(data.status as R2StatusResponse, false);
      if (data.job) {
        const started = data.job as R2BackgroundJobState;
        setJob(started);
        if (started.totalCount === 0) {
          setFeedback({
            type: 'success',
            text: mode === 'sync'
              ? 'No se encontraron archivos físicos en disco pendientes de sincronizar.'
              : mode === 'resync_yard'
                ? 'Todas las fotos de referencia de Yard ya están organizadas dentro de su subcarpeta /yard/ en Cloudflare R2.'
                : 'No quedan copias locales por liberar en este servidor.',
          });
        }
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'No se pudo iniciar la tarea de R2.',
      });
    } finally {
      setStartingJob(null);
    }
  };

  const handlePauseJob = async () => {
    try {
      const res = await apiFetch('/storage/r2/job/pause', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.job) {
        setJob(data.job as R2BackgroundJobState);
      }
    } catch {
      // ignore
    }
  };

  const handleDownloadBackupZip = async (source: 'local' | 'all') => {
    setDownloadingZip(source);
    setFeedback(null);
    try {
      const res = await apiFetch(`/storage/uploads-backup.zip?source=${source}`);
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || 'No se pudo generar el respaldo ZIP de imágenes.');
      }
      const blob = await res.blob();
      const disposition = res.headers.get('Content-Disposition') || '';
      const nameMatch = disposition.match(/filename="([^"]+)"/i);
      const fallbackName = source === 'all'
        ? `respaldo-imagenes-radar-completo-${new Date().toISOString().slice(0, 10)}.zip`
        : `respaldo-imagenes-radar-vps-${new Date().toISOString().slice(0, 10)}.zip`;
      const downloadName = nameMatch?.[1] || fallbackName;

      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = downloadName;
        document.body.append(link);
        link.click();
        link.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
      setFeedback({
        type: 'success',
        text: `Respaldo descargado: "${downloadName}" (${formatBytes(blob.size)}) con carpetas por número de orden y manifest.json.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Error descargando el respaldo de imágenes.',
      });
    } finally {
      setDownloadingZip(null);
    }
  };

  const cleanBucket = bucket.trim() || 'archivos-rsy';
  const cleanPrefix = prefix.trim().replace(/^\/+|\/+$/g, '');
  const previewPath = cleanPrefix
    ? `${cleanBucket}/${cleanPrefix}/ORD-2026-0092/comprobante.jpg`
    : `${cleanBucket}/ORD-2026-0092/comprobante.jpg`;
  const backupPath = cleanPrefix
    ? `${cleanBucket}/${cleanPrefix}/db-backups/`
    : `${cleanBucket}/db-backups/`;

  const isRunning = job?.status === 'running';
  const progressPct = job && job.totalCount > 0
    ? Math.min(100, Math.round((job.processedCount / job.totalCount) * 100))
    : job?.status === 'completed'
      ? 100
      : 0;

  return (
    <div
      data-testid="cloudflare-r2-settings-card"
      className="relative overflow-hidden rounded-3xl border border-amber-500/30 bg-[#070c18]/90 p-5 shadow-[0_10px_30px_rgba(0,0,0,0.6)] backdrop-blur-2xl md:p-6 space-y-5"
    >
      <div className="absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-amber-400 to-orange-500" />

      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between border-b border-amber-500/15 pb-4">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-amber-500/40 bg-amber-500/15 text-amber-300">
            <span aria-hidden="true" className="material-symbols-outlined text-[22px]">cloud_upload</span>
          </div>
          <div>
            <h2 className="font-mono text-sm font-black uppercase tracking-wider text-white">
              Almacenamiento en la Nube · Cloudflare R2
            </h2>
            <p className="mt-1 max-w-2xl text-xs text-slate-400">
              Cada imagen o archivo subido a una orden se guarda directo en tu bucket R2 dentro de una carpeta con el <strong className="text-slate-200">número de orden del cliente</strong>, sin ocupar espacio local.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span
            className={`rounded-full px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase border ${
              status?.ready
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-amber-500/35 bg-amber-500/10 text-amber-300'
            }`}
          >
            {loading ? 'Cargando…' : status?.ready ? 'R2 Activo' : 'Disco Local'}
          </span>

          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="Activar Cloudflare R2 para nuevas imágenes"
            disabled={saving || loading}
            onClick={() => {
              const next = !enabled;
              setEnabled(next);
              if (status?.configured || !next) {
                void handleSave(undefined, next);
              }
            }}
            className={`relative inline-flex h-7 w-12 items-center rounded-full border transition cursor-pointer ${
              enabled ? 'border-emerald-400 bg-emerald-500/30' : 'border-slate-600 bg-slate-800'
            }`}
          >
            <span
              className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                enabled ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>
      </div>

      {/* Unmistakable Auto-Upload Status Banner */}
      {status?.configured && !status?.ready && (
        <div
          role="alert"
          className="rounded-2xl border border-amber-400/60 bg-amber-500/15 px-4 py-3 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5 text-xs text-amber-200">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px] text-amber-300 shrink-0 mt-0.5">warning</span>
            <div>
              <p className="font-black text-amber-100">
                La subida automática a Cloudflare R2 está APAGADA
              </p>
              <p className="mt-0.5 text-[11px] text-amber-200/90">
                Por eso las imágenes nuevas siguen cayendo en disco local y requieren presionar Sincronizar. Actívala ahora para que suban directo a R2 al instante.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              setEnabled(true);
              void handleSave(undefined, true);
            }}
            className="shrink-0 h-9 inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 px-4 text-xs font-black text-slate-950 disabled:opacity-50 cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">cloud_done</span>
            <span>Activar subida automática</span>
          </button>
        </div>
      )}

      {status?.ready && (
        <div className="rounded-2xl border border-emerald-500/35 bg-emerald-500/10 px-4 py-2.5 flex items-center gap-2.5 text-xs text-emerald-200">
          <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-emerald-400 shrink-0">cloud_done</span>
          <span>
            <strong>Subida automática a R2 ACTIVA:</strong> toda imagen nueva se guarda al instante en{' '}
            <span className="font-mono text-emerald-300">{cleanBucket}/&lt;ORD-...&gt;/</span> (y Yard en{' '}
            <span className="font-mono text-emerald-300">/yard/</span>) con auto-sincronización de respaldo cada 2 min.
            {' '}El respaldo diario de la base de datos (.sql.gz) también se copia a{' '}
            <span className="font-mono text-emerald-300">{backupPath}</span>.
          </span>
        </div>
      )}

      {/* Live Storage Counters */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        <div className="rounded-2xl border border-emerald-500/25 bg-[var(--bg-surface)] p-3.5">
          <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-400">
            En Cloudflare R2
          </span>
          <p className="mt-1 text-lg font-black text-[var(--text-heading)] tabular-nums">
            {status?.stats.r2FilesCount ?? 0}{' '}
            <span className="text-xs font-mono font-semibold text-[var(--text-muted)]">
              ({formatBytes(status?.stats.r2TotalBytes ?? 0)})
            </span>
          </p>
        </div>

        <div className="rounded-2xl border border-amber-500/25 bg-[var(--bg-surface)] p-3.5">
          <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-amber-400">
            Pendientes en disco (Paso 1)
          </span>
          <p className="mt-1 text-lg font-black text-[var(--text-heading)] tabular-nums">
            {status?.stats.pendingDiskCount ?? 0}{' '}
            <span className="text-xs font-mono font-semibold text-[var(--text-muted)]">
              ({formatBytes(status?.stats.pendingDiskBytes ?? 0)})
            </span>
          </p>
        </div>

        <div className="rounded-2xl border border-cyan-500/25 bg-[var(--bg-surface)] p-3.5">
          <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-cyan-400">
            Copias locales liberables (Paso 2)
          </span>
          <p className="mt-1 text-lg font-black text-[var(--text-heading)] tabular-nums">
            {status?.stats.r2LocalCopiesCount ?? 0}{' '}
            <span className="text-xs font-mono font-semibold text-[var(--text-muted)]">
              ({formatBytes(status?.stats.r2LocalCopiesBytes ?? 0)})
            </span>
          </p>
        </div>

        <div className="rounded-2xl border border-slate-700/70 bg-[var(--bg-surface)] p-3.5">
          <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-400">
            Estructura en R2
          </span>
          <p className="mt-1.5 text-[11px] font-mono font-bold text-[var(--text-heading)] break-all">
            {previewPath}
          </p>
          <p className="mt-0.5 text-[10px] font-mono text-amber-300/90 break-all">
            Yard: {cleanPrefix ? `${cleanBucket}/${cleanPrefix}/ORD-2026-0092/yard/motor.jpg` : `${cleanBucket}/ORD-2026-0092/yard/motor.jpg`}
          </p>
          <p className="mt-0.5 text-[10px] font-mono text-cyan-300/90 break-all">
            DB diaria: {backupPath}
          </p>
        </div>
      </div>

      {feedback && (
        <div
          role="alert"
          className={`rounded-2xl border px-4 py-3 text-xs font-semibold flex items-start gap-2.5 ${
            feedback.type === 'success'
              ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-300'
              : 'border-rose-500/45 bg-rose-500/12 text-rose-300'
          }`}
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[18px] shrink-0 mt-0.5">
            {feedback.type === 'success' ? 'check_circle' : 'error'}
          </span>
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Credentials Configuration Form */}
      <form onSubmit={(e) => { void handleSave(e); }} className="space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          <label className="block space-y-1.5 md:col-span-2">
            <span className="text-[11px] font-mono font-bold uppercase tracking-wider text-slate-300">
              S3 API Endpoint (copiado de R2 → Settings)
            </span>
            <input
              type="url"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder="https://<account_id>.r2.cloudflarestorage.com/archivos-rsy"
              className="w-full h-10 rounded-xl border border-slate-700 bg-slate-900/90 px-3 text-xs font-mono text-white placeholder:text-slate-500 outline-none focus:border-amber-400"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-[11px] font-mono font-bold uppercase tracking-wider text-slate-300">
              Nombre del Bucket
            </span>
            <input
              type="text"
              value={bucket}
              onChange={(e) => setBucket(e.target.value)}
              placeholder="archivos-rsy"
              className="w-full h-10 rounded-xl border border-slate-700 bg-slate-900/90 px-3 text-xs font-mono text-white placeholder:text-slate-500 outline-none focus:border-amber-400"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-[11px] font-mono font-bold uppercase tracking-wider text-slate-300">
              Prefijo raíz (opcional · vacío = carpeta directa ORD-XXXX)
            </span>
            <input
              type="text"
              value={prefix}
              onChange={(e) => setPrefix(e.target.value)}
              placeholder="Dejar vacío para carpetas directas por orden"
              className="w-full h-10 rounded-xl border border-slate-700 bg-slate-900/90 px-3 text-xs font-mono text-white placeholder:text-slate-500 outline-none focus:border-amber-400"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-[11px] font-mono font-bold uppercase tracking-wider text-slate-300">
              Access Key ID {status?.maskedAccessKeyId ? `(actual: ${status.maskedAccessKeyId})` : ''}
            </span>
            <input
              type="text"
              autoComplete="off"
              value={accessKeyId}
              onChange={(e) => setAccessKeyId(e.target.value)}
              placeholder={status?.maskedAccessKeyId ? 'Dejar vacío para conservar la clave actual' : 'Pega aquí el Access Key ID del R2 API Token'}
              className="w-full h-10 rounded-xl border border-slate-700 bg-slate-900/90 px-3 text-xs font-mono text-white placeholder:text-slate-500 outline-none focus:border-amber-400"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-[11px] font-mono font-bold uppercase tracking-wider text-slate-300">
              Secret Access Key {status?.hasSecretAccessKey ? '(guardada ✓)' : ''}
            </span>
            <input
              type="password"
              autoComplete="new-password"
              value={secretAccessKey}
              onChange={(e) => setSecretAccessKey(e.target.value)}
              placeholder={status?.hasSecretAccessKey ? 'Dejar vacío para conservar el secreto actual' : 'Pega aquí el Secret Access Key del R2 API Token'}
              className="w-full h-10 rounded-xl border border-slate-700 bg-slate-900/90 px-3 text-xs font-mono text-white placeholder:text-slate-500 outline-none focus:border-amber-400"
            />
          </label>
        </div>

        <div className="rounded-xl border border-slate-700/70 bg-slate-900/60 px-3.5 py-2.5 text-[11px] text-slate-400 leading-relaxed">
          <strong className="text-slate-200">Cómo obtener las llaves en Cloudflare R2:</strong> ve a{' '}
          <span className="font-mono text-amber-300">R2 Object Storage → Manage R2 API Tokens → Create API Token</span>, elige{' '}
          <span className="font-mono text-slate-200">Object Read &amp; Write</span>, limita el acceso al bucket{' '}
          <span className="font-mono text-amber-300">{cleanBucket}</span> y pega aquí el{' '}
          <span className="font-mono text-slate-200">Access Key ID</span> y el{' '}
          <span className="font-mono text-slate-200">Secret Access Key</span>. El bucket puede permanecer 100% privado.
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
          <button
            type="button"
            disabled={testing || saving || isRunning}
            onClick={() => { void handleTest(); }}
            className="h-10 inline-flex items-center gap-1.5 rounded-xl border border-amber-500/40 bg-amber-500/12 px-4 text-xs font-bold text-amber-300 hover:bg-amber-500/20 disabled:opacity-50 cursor-pointer"
          >
            <span aria-hidden="true" className={`material-symbols-outlined text-[16px] ${testing ? 'animate-spin' : ''}`}>
              {testing ? 'sync' : 'bolt'}
            </span>
            <span>{testing ? 'Probando R2…' : 'Probar conexión R2'}</span>
          </button>

          <button
            type="submit"
            disabled={saving || testing || isRunning}
            className="h-10 inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-solid)] hover:bg-[var(--brand-hover)] px-5 text-xs font-bold !text-white disabled:opacity-50 cursor-pointer"
          >
            <span aria-hidden="true" className={`material-symbols-outlined text-[16px] ${saving ? 'animate-spin' : ''}`}>
              {saving ? 'sync' : 'save'}
            </span>
            <span>{saving ? 'Guardando…' : !status?.configured ? 'Guardar y activar R2' : 'Guardar configuración R2'}</span>
          </button>
        </div>
      </form>

      {/* Live Background Progress Panel (persists across tab reloads while server runs) */}
      {job && job.status !== 'idle' && (
        <div
          data-testid="r2-background-job-progress"
          className={`rounded-2xl border p-4 space-y-3 ${
            job.status === 'running'
              ? 'border-cyan-500/45 bg-cyan-500/10'
              : job.status === 'paused'
                ? 'border-amber-500/45 bg-amber-500/10'
                : job.status === 'failed'
                  ? 'border-rose-500/45 bg-rose-500/10'
                  : 'border-emerald-500/45 bg-emerald-500/10'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className={`material-symbols-outlined text-[18px] ${
                  job.status === 'running'
                    ? 'text-cyan-300 animate-spin'
                    : job.status === 'paused'
                      ? 'text-amber-300'
                      : job.status === 'failed'
                        ? 'text-rose-300'
                        : 'text-emerald-300'
                }`}
              >
                {job.status === 'running'
                  ? 'sync'
                  : job.status === 'paused'
                    ? 'pause_circle'
                    : job.status === 'failed'
                      ? 'error'
                      : 'check_circle'}
              </span>
              <span className="text-xs font-black uppercase tracking-wider text-white">
                {job.mode === 'verify_and_purge'
                  ? 'Paso 2 · Verificación en R2 y liberación de disco'
                  : job.mode === 'resync_yard'
                    ? 'Yard · Resincronizando fotos a subcarpeta /yard/'
                    : 'Paso 1 · Sincronización en segundo plano hacia R2'}
                {' · '}
                {job.status === 'running'
                  ? job.cancelRequested ? 'Pausando…' : `${progressPct}%`
                  : job.status === 'paused'
                    ? 'Pausado'
                    : job.status === 'failed'
                      ? 'Con errores'
                      : 'Completado'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              {job.status === 'running' && (
                <button
                  type="button"
                  disabled={job.cancelRequested}
                  onClick={() => { void handlePauseJob(); }}
                  className="inline-flex items-center gap-1 rounded-xl border border-amber-400/50 bg-amber-500/15 px-3 py-1 text-[11px] font-bold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50 cursor-pointer"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[14px]">pause</span>
                  <span>{job.cancelRequested ? 'Pausando…' : 'Pausar'}</span>
                </button>
              )}
              {job.status === 'paused' && job.mode && (
                <button
                  type="button"
                  onClick={() => { void handleStartJob(job.mode!); }}
                  className="inline-flex items-center gap-1 rounded-xl bg-amber-500 px-3 py-1 text-[11px] font-black text-slate-950 hover:bg-amber-400 cursor-pointer"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[14px]">play_arrow</span>
                  <span>Reanudar</span>
                </button>
              )}
            </div>
          </div>

          {/* Progress Bar */}
          <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-900/90 border border-slate-700/70">
            <div
              className={`h-full transition-all duration-300 ${
                job.status === 'failed'
                  ? 'bg-rose-400'
                  : job.status === 'completed'
                    ? 'bg-emerald-400'
                    : 'bg-gradient-to-r from-amber-400 to-cyan-400'
              }`}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono text-slate-200">
            <span>Procesados: {job.processedCount} / {job.totalCount}</span>
            {job.mode === 'verify_and_purge' ? (
              <span className="text-cyan-300">
                Verificados y liberados: {job.deletedLocalCount} ({formatBytes(job.freedBytes)})
              </span>
            ) : (
              <span className="text-emerald-300">
                {job.mode === 'resync_yard' ? 'Reubicadas en /yard/' : 'Subidos'}: {job.succeededCount} ({formatBytes(job.succeededBytes)})
              </span>
            )}
            <span className="text-amber-300">Carpetas ORD: {job.foldersTouched.length}</span>
            {job.deletedLocalCount > 0 && job.mode === 'sync' && (
              <span className="text-cyan-300">Liberados: {job.deletedLocalCount}</span>
            )}
            {job.missingOnDiskCount > 0 && (
              <span className="text-slate-400">No en disco: {job.missingOnDiskCount}</span>
            )}
            {job.missingInR2Count > 0 && (
              <span className="text-rose-300">No hallados en R2 (conservados): {job.missingInR2Count}</span>
            )}
            {job.failedCount > 0 && (
              <span className="text-rose-300">Errores: {job.failedCount}</span>
            )}
          </div>

          {job.currentFile && (
            <p className="text-[11px] font-mono text-cyan-200 truncate">
              Procesando ahora: {job.currentFile}
            </p>
          )}

          {job.errors.length > 0 && (
            <div className="space-y-1 pt-2 border-t border-slate-700/60 text-[11px] font-mono text-rose-300">
              {job.errors.slice(0, 6).map((err, idx) => (
                <p key={`${err.filename}-${idx}`}>{err.filename}: {err.error}</p>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Local Computer ZIP Backup Card */}
      <div className="rounded-2xl border border-cyan-500/30 bg-slate-950/60 p-4 space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h3 className="text-xs font-black uppercase tracking-wider text-white flex items-center gap-1.5">
              <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-cyan-400">folder_zip</span>
              <span>Respaldo de Seguridad en tu Computador (.ZIP)</span>
            </h3>
            <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">
              Descarga una copia completa en tu PC/Mac organizada en carpetas <span className="font-mono text-cyan-300">ORD-XXXX/</span> (más <span className="font-mono text-slate-200">manifest.json</span>) sin borrar ni modificar nada en el servidor.
            </p>
          </div>
          <span className="shrink-0 rounded-full border border-cyan-500/35 bg-cyan-500/12 px-2.5 py-0.5 font-mono text-[10px] font-bold text-cyan-300">
            En disco VPS: {(status?.stats.pendingDiskCount ?? 0) + (status?.stats.r2LocalCopiesCount ?? 0)} archivo(s) · {formatBytes((status?.stats.pendingDiskBytes ?? 0) + (status?.stats.r2LocalCopiesBytes ?? 0))}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={downloadingZip !== null || isRunning}
            onClick={() => { void handleDownloadBackupZip('local'); }}
            className="h-9 inline-flex items-center gap-1.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 px-4 text-xs font-black text-slate-950 disabled:opacity-45 cursor-pointer"
          >
            <span aria-hidden="true" className={`material-symbols-outlined text-[16px] ${downloadingZip === 'local' ? 'animate-spin' : ''}`}>
              {downloadingZip === 'local' ? 'sync' : 'download'}
            </span>
            <span>
              {downloadingZip === 'local' ? 'Generando ZIP del VPS…' : 'Descargar imágenes del VPS (.ZIP)'}
            </span>
          </button>

          <button
            type="button"
            disabled={downloadingZip !== null || isRunning}
            onClick={() => { void handleDownloadBackupZip('all'); }}
            className="h-9 inline-flex items-center gap-1.5 rounded-xl border border-cyan-500/40 bg-cyan-500/12 hover:bg-cyan-500/20 px-4 text-xs font-bold text-cyan-200 disabled:opacity-45 cursor-pointer"
          >
            <span aria-hidden="true" className={`material-symbols-outlined text-[16px] ${downloadingZip === 'all' ? 'animate-spin' : ''}`}>
              {downloadingZip === 'all' ? 'sync' : 'cloud_download'}
            </span>
            <span>
              {downloadingZip === 'all' ? 'Empaquetando VPS + R2…' : 'Descargar respaldo completo (VPS + R2)'}
            </span>
          </button>
        </div>
      </div>

      {/* 2-Step Safe Migration Section */}
      <div className="rounded-2xl border border-amber-500/25 bg-slate-950/60 p-4 space-y-4">
        <div>
          <h3 className="text-xs font-black uppercase tracking-wider text-white flex items-center gap-1.5">
            <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-amber-400">drive_file_move</span>
            <span>Migración Segura en 2 Pasos (Segundo Plano · Cero Caída)</span>
          </h3>
          <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">
            Se ejecuta en el servidor aunque cierres esta pestaña. Las órdenes siguen funcionando normal en todo momento.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
          {/* STEP 1 */}
          <div className="rounded-2xl border border-amber-500/30 bg-slate-900/75 p-4 flex flex-col justify-between gap-3">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/40 bg-amber-500/15 px-2.5 py-0.5 font-mono text-[10px] font-black uppercase text-amber-300">
                  Paso 1 · Seguro
                </span>
                <span className="font-mono text-[11px] font-bold text-slate-300">
                  {status?.stats.pendingDiskCount ?? 0} archivo(s) · {formatBytes(status?.stats.pendingDiskBytes ?? 0)}
                </span>
              </div>
              <h4 className="text-xs font-black text-white">
                Sincronizar archivos existentes a Cloudflare R2
              </h4>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Sube todas las imágenes y adjuntos del disco a <span className="font-mono text-amber-300">{cleanBucket}/&lt;ORD-...&gt;/</span> y actualiza la base de datos <strong>conservando las copias locales</strong> hasta que confirmes en el Paso 2.
              </p>

              <label className="flex items-center gap-2 pt-1 text-[11px] text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={deleteImmediatelyInStep1}
                  onChange={(e) => setDeleteImmediatelyInStep1(e.target.checked)}
                  disabled={isRunning}
                  className="h-3.5 w-3.5 rounded border-slate-600 accent-amber-500 cursor-pointer"
                />
                <span>Borrar copia local al instante (omitir Paso 2)</span>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                disabled={simulating || isRunning || saving || testing || !status?.configured}
                onClick={() => { void handleSimulate(); }}
                className="h-9 inline-flex items-center gap-1.5 rounded-xl border border-cyan-500/40 bg-cyan-500/12 px-3 text-xs font-bold text-cyan-300 hover:bg-cyan-500/20 disabled:opacity-45 cursor-pointer"
              >
                <span aria-hidden="true" className={`material-symbols-outlined text-[15px] ${simulating ? 'animate-spin' : ''}`}>
                  {simulating ? 'sync' : 'preview'}
                </span>
                <span>{simulating ? 'Analizando…' : 'Simular'}</span>
              </button>

              <button
                type="button"
                disabled={startingJob !== null || isRunning || saving || testing || !status?.configured}
                onClick={() => { void handleStartJob('sync'); }}
                className="flex-1 h-9 inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 px-3.5 text-xs font-black text-slate-950 disabled:opacity-45 cursor-pointer"
              >
                <span aria-hidden="true" className={`material-symbols-outlined text-[16px] ${startingJob === 'sync' ? 'animate-spin' : ''}`}>
                  {startingJob === 'sync' ? 'sync' : 'cloud_upload'}
                </span>
                <span>{startingJob === 'sync' ? 'Iniciando…' : 'Paso 1: Sincronizar a R2'}</span>
              </button>
            </div>
          </div>

          {/* STEP 2 */}
          <div className="rounded-2xl border border-emerald-500/30 bg-slate-900/75 p-4 flex flex-col justify-between gap-3">
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-500/15 px-2.5 py-0.5 font-mono text-[10px] font-black uppercase text-emerald-300">
                  Paso 2 · Liberar Disco
                </span>
                <span className="font-mono text-[11px] font-bold text-emerald-300">
                  {status?.stats.r2LocalCopiesCount ?? 0} copia(s) · {formatBytes(status?.stats.r2LocalCopiesBytes ?? 0)}
                </span>
              </div>
              <h4 className="text-xs font-black text-white">
                Verificar en R2 y borrar copias locales
              </h4>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Después de confirmar que tus órdenes cargan bien desde R2, verifica cada objeto directamente en Cloudflare R2 (<span className="font-mono text-slate-200">HEAD</span>) y elimina la copia del servidor solo si R2 confirma que existe íntegra.
              </p>
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                disabled={startingJob !== null || isRunning || saving || testing || !status?.configured}
                onClick={() => { void handleStartJob('verify_and_purge'); }}
                className="w-full h-9 inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-400/50 bg-emerald-500/18 hover:bg-emerald-500/28 px-4 text-xs font-black text-emerald-200 disabled:opacity-45 cursor-pointer"
              >
                <span aria-hidden="true" className={`material-symbols-outlined text-[16px] ${startingJob === 'verify_and_purge' ? 'animate-spin' : ''}`}>
                  {startingJob === 'verify_and_purge' ? 'sync' : 'verified'}
                </span>
                <span>
                  {startingJob === 'verify_and_purge'
                    ? 'Iniciando verificación…'
                    : 'Paso 2: Verificar en R2 y liberar disco'}
                </span>
              </button>
            </div>
          </div>
        </div>

        {/* Yard Photos Resync Row */}
        <div className="rounded-2xl border border-indigo-500/30 bg-slate-900/75 p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full border border-indigo-400/40 bg-indigo-500/15 px-2.5 py-0.5 font-mono text-[10px] font-black uppercase text-indigo-300">
                Yard · Motores y Transmisiones
              </span>
              <span className="font-mono text-[11px] font-bold text-slate-300">
                {status?.stats.yardPendingResyncCount ?? 0} foto(s) por ubicar en <span className="text-indigo-300">/yard/</span>
              </span>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Mueve automáticamente las fotos de referencia de Yard (ya estén en R2 en la raíz de la orden o en disco local) a la subcarpeta <span className="font-mono text-indigo-300">{cleanBucket}/&lt;ORD-...&gt;/yard/</span> y las conserva permanentemente.
            </p>
          </div>
          <button
            type="button"
            disabled={startingJob !== null || isRunning || saving || testing || !status?.configured}
            onClick={() => { void handleStartJob('resync_yard'); }}
            className="shrink-0 h-9 inline-flex items-center justify-center gap-1.5 rounded-xl border border-indigo-400/50 bg-indigo-500/20 hover:bg-indigo-500/30 px-4 text-xs font-black text-indigo-200 disabled:opacity-45 cursor-pointer"
          >
            <span aria-hidden="true" className={`material-symbols-outlined text-[16px] ${startingJob === 'resync_yard' ? 'animate-spin' : ''}`}>
              {startingJob === 'resync_yard' ? 'sync' : 'drive_file_move_rtl'}
            </span>
            <span>
              {startingJob === 'resync_yard' ? 'Iniciando…' : 'Resincronizar fotos de Yard'}
            </span>
          </button>
        </div>

        {!status?.configured && (
          <p className="text-[11px] text-amber-300/85">
            Guarda primero tus credenciales de Cloudflare R2 arriba para habilitar el Paso 1 y el Paso 2.
          </p>
        )}

        {dryRunSummary && (
          <div className="rounded-xl border border-cyan-500/30 bg-slate-900/80 p-3 text-[11px] font-mono text-slate-200 space-y-1">
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <span className="text-cyan-300 font-bold">Simulación:</span>
              <span>Por subir: {dryRunSummary.migratedCount} ({formatBytes(dryRunSummary.migratedBytes)})</span>
              <span>Carpetas ORD: {dryRunSummary.foldersTouched.length}</span>
              {dryRunSummary.missingOnDiskCount > 0 && (
                <span className="text-slate-400">No en disco local: {dryRunSummary.missingOnDiskCount}</span>
              )}
            </div>
            {dryRunSummary.foldersTouched.length > 0 && (
              <p className="text-slate-400 break-words">
                Carpetas detectadas: {dryRunSummary.foldersTouched.slice(0, 12).join(', ')}
                {dryRunSummary.foldersTouched.length > 12 ? ` (+${dryRunSummary.foldersTouched.length - 12} más)` : ''}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
