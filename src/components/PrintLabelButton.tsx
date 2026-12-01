import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import { useFeedback } from './FeedbackProvider';
import { useDialogAccessibility } from '../hooks/useDialogAccessibility';
import {
  printJobsApi,
  type CreatePrintJobPayload,
  type PrinterConfigStatus,
  type PrintJob,
  type PrintJobCounts,
  type PrintJobStatus,
} from '../services/printJobsApi';

export interface PrintLabelButtonProps {
  payload: CreatePrintJobPayload;
  label?: string;
  variant?: 'default' | 'compact' | 'yard';
  showQueueTrigger?: boolean;
  className?: string;
  onQueued?: (job: PrintJob) => void;
}

const STATUS_META: Record<
  PrintJobStatus,
  { label: string; icon: string; badgeClass: string }
> = {
  pending: {
    label: 'Pendiente',
    icon: 'schedule',
    badgeClass: 'border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] text-[var(--state-urgency-text)]',
  },
  printing: {
    label: 'Imprimiendo',
    icon: 'print',
    badgeClass: 'border-[var(--border-hover)] bg-[var(--brand-soft)] text-[var(--brand)]',
  },
  printed: {
    label: 'Impreso',
    icon: 'check_circle',
    badgeClass: 'border-[var(--state-success)]/40 bg-[var(--state-success)]/10 text-[var(--state-success)]',
  },
  error: {
    label: 'Error',
    icon: 'error',
    badgeClass: 'border-[var(--danger)]/45 bg-[var(--danger)]/10 text-[var(--danger)]',
  },
};

const formatJobTime = (iso?: string | null): string => {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('es-ES', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
};

interface PrintQueueModalProps {
  open: boolean;
  onClose: () => void;
  contextOrderId?: number | null;
  currentPayload?: CreatePrintJobPayload;
  onQueued?: (job: PrintJob) => void;
}

export const PrintQueueModal: React.FC<PrintQueueModalProps> = ({
  open,
  onClose,
  contextOrderId,
  currentPayload,
  onQueued,
}) => {
  const { toast } = useFeedback();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [jobs, setJobs] = useState<PrintJob[]>([]);
  const [counts, setCounts] = useState<PrintJobCounts>({
    pending: 0,
    printing: 0,
    printed: 0,
    error: 0,
  });
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [scope, setScope] = useState<'all' | 'order'>(contextOrderId ? 'order' : 'all');
  const [statusFilter, setStatusFilter] = useState<'all' | PrintJobStatus>('all');
  const [reprintingId, setReprintingId] = useState<number | null>(null);
  const [sendingCurrent, setSendingCurrent] = useState(false);

  useDialogAccessibility({ open, dialogRef, onEscape: onClose });

  useEffect(() => {
    if (open) {
      setScope(contextOrderId ? 'order' : 'all');
      setStatusFilter('all');
    }
  }, [open, contextOrderId]);

  const fetchQueue = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setErrorMessage(null);
    try {
      const data = await printJobsApi.list({
        limit: 30,
        orderId: scope === 'order' && contextOrderId ? contextOrderId : undefined,
        status: statusFilter === 'all' ? undefined : statusFilter,
      });
      setJobs(data.jobs);
      setCounts(data.counts);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'No se pudo cargar la cola de impresión.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [scope, contextOrderId, statusFilter]);

  useEffect(() => {
    if (!open) return;
    void fetchQueue(false);
    const interval = window.setInterval(() => {
      void fetchQueue(true);
    }, 4000);
    return () => window.clearInterval(interval);
  }, [open, fetchQueue]);

  const handleReprint = async (job: PrintJob) => {
    if (reprintingId !== null) return;
    setReprintingId(job.id);
    try {
      const created = await printJobsApi.create({
        order_id: job.order_id,
        pieza: job.pieza,
        vin: job.vin,
        ubicacion: job.ubicacion,
        qr_data: job.qr_data,
      });
      toast({
        title: 'Etiqueta reenviada a la impresora',
        message: `Trabajo #${created.id} en cola (Brother QL-800).`,
        tone: 'success',
      });
      onQueued?.(created);
      await fetchQueue(true);
    } catch (error) {
      toast({
        title: 'Error al reimprimir etiqueta',
        message: error instanceof Error ? error.message : 'Intenta nuevamente.',
        tone: 'error',
      });
    } finally {
      setReprintingId(null);
    }
  };

  const handlePrintCurrentFromModal = async () => {
    if (!currentPayload || sendingCurrent) return;
    setSendingCurrent(true);
    try {
      const created = await printJobsApi.create(currentPayload);
      toast({
        title: 'Etiqueta enviada a cola',
        message: `Trabajo #${created.id} listo para Brother QL-800.`,
        tone: 'success',
      });
      onQueued?.(created);
      await fetchQueue(true);
    } catch (error) {
      toast({
        title: 'No se pudo encolar la etiqueta',
        message: error instanceof Error ? error.message : 'Intenta nuevamente.',
        tone: 'error',
      });
    } finally {
      setSendingCurrent(false);
    }
  };

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="horizon-modal fixed inset-0 z-[140] flex items-end sm:items-center justify-center bg-[#050814]/85 p-0 sm:p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="radar-print-queue-title"
        tabIndex={-1}
        className="flex max-h-[88dvh] w-full sm:max-w-xl flex-col overflow-hidden rounded-t-2xl sm:rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-primary)] outline-none"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-card)] px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--brand)]">
              <Icon name="print" size={20} />
            </span>
            <div className="min-w-0">
              <h2 id="radar-print-queue-title" className="truncate text-sm font-bold text-[var(--text-heading)]">
                Cola de Impresión · Brother QL-800
              </h2>
              <p className="text-[11px] text-[var(--text-secondary)]">
                Actualización automática cada 4s · Rollo continuo 62mm
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void fetchQueue(false)}
              disabled={loading}
              aria-label="Actualizar cola de impresión"
              title="Actualizar cola"
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50"
            >
              <Icon name="refresh" size={18} className={loading ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Cerrar cola de impresión"
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <Icon name="close" size={18} />
            </button>
          </div>
        </div>

        {/* Summary Counters + Filters */}
        <div className="space-y-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-primary)] px-4 py-3 sm:px-5">
          <div className="grid grid-cols-4 gap-2">
            {(['pending', 'printing', 'printed', 'error'] as PrintJobStatus[]).map((statusKey) => {
              const meta = STATUS_META[statusKey];
              const active = statusFilter === statusKey;
              return (
                <button
                  key={statusKey}
                  type="button"
                  onClick={() => setStatusFilter((prev) => (prev === statusKey ? 'all' : statusKey))}
                  className={`flex flex-col items-start rounded-xl border px-2.5 py-2 text-left transition-colors cursor-pointer ${
                    active
                      ? 'border-[var(--border-hover)] bg-[var(--brand-soft)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:border-[var(--border-color)]'
                  }`}
                >
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                    {meta.label}
                  </span>
                  <span className="mt-0.5 font-data-mono text-base font-bold text-[var(--text-heading)]">
                    {counts[statusKey]}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {contextOrderId ? (
              <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-0.5">
                <button
                  type="button"
                  onClick={() => setScope('order')}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                    scope === 'order'
                      ? 'bg-[var(--brand-solid)] text-white'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  Esta orden
                </button>
                <button
                  type="button"
                  onClick={() => setScope('all')}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                    scope === 'all'
                      ? 'bg-[var(--brand-solid)] text-white'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  Toda la cola
                </button>
              </div>
            ) : (
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                Últimos trabajos de impresión
              </span>
            )}

            {currentPayload && (
              <button
                type="button"
                onClick={handlePrintCurrentFromModal}
                disabled={sendingCurrent}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-solid)] px-3 py-1.5 text-xs font-bold text-white transition-colors hover:bg-[var(--brand-hover)] disabled:opacity-50 cursor-pointer"
              >
                <Icon name={sendingCurrent ? 'sync' : 'add'} size={15} className={sendingCurrent ? 'animate-spin' : ''} />
                <span>{sendingCurrent ? 'Enviando…' : 'Imprimir ahora'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Job List */}
        <div className="flex-1 overflow-y-auto px-4 py-3 sm:px-5 space-y-2.5 bg-[var(--bg-primary)]">
          {errorMessage && (
            <div className="rounded-xl border border-[var(--danger)]/40 bg-[var(--bg-card)] px-3 py-2.5 text-xs text-[var(--danger)] flex items-center gap-2">
              <Icon name="error" size={16} />
              <span>{errorMessage}</span>
            </div>
          )}

          {loading && jobs.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--text-secondary)]">
              Cargando cola de impresión…
            </div>
          ) : jobs.length === 0 ? (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] py-10 px-4 text-center">
              <Icon name="print_disabled" size={28} className="text-[var(--text-secondary)]" />
              <p className="mt-2 text-xs font-semibold text-[var(--text-primary)]">
                No hay trabajos de impresión en esta vista
              </p>
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                Toca &quot;Etiqueta&quot; en cualquier orden o pieza para enviar a la Brother QL-800.
              </p>
            </div>
          ) : (
            jobs.map((job) => {
              const meta = STATUS_META[job.status] || STATUS_META.pending;
              const isFailed = job.status === 'error';
              const isBusy = reprintingId === job.id;
              return (
                <div
                  key={job.id}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 transition-colors"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-data-mono text-[11px] font-bold text-[var(--text-secondary)]">
                          #{job.id}
                        </span>
                        {job.order_code && (
                          <span className="rounded-md border border-[var(--border-color)] bg-[var(--bg-card-subtle)] px-1.5 py-0.5 font-data-mono text-[10px] font-semibold text-[var(--text-primary)]">
                            {job.order_code}
                          </span>
                        )}
                        <span
                          className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${meta.badgeClass}`}
                        >
                          <Icon name={meta.icon} size={12} />
                          <span>{meta.label}</span>
                        </span>
                      </div>

                      <p className="mt-1.5 text-xs font-bold text-[var(--text-heading)] break-words">
                        {job.pieza}
                      </p>

                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-secondary)] font-data-mono">
                        {job.vin && <span>VIN: {job.vin}</span>}
                        {job.ubicacion && <span>Ubic: {job.ubicacion}</span>}
                      </div>

                      {job.error_msg && (
                        <p className="mt-2 rounded-lg border border-[var(--danger)]/40 bg-[var(--bg-card-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--danger)]">
                          {job.error_msg}
                        </p>
                      )}
                    </div>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleReprint(job)}
                      className={`shrink-0 inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-[11px] font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                        isFailed
                          ? 'border-[var(--danger)]/50 bg-[var(--danger)]/15 text-[var(--danger)] hover:bg-[var(--danger)]/25'
                          : 'border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--text-primary)] hover:border-[var(--border-hover)]'
                      }`}
                      title="Reenviar esta etiqueta a la cola de impresión"
                    >
                      <Icon name={isBusy ? 'sync' : 'replay'} size={14} className={isBusy ? 'animate-spin' : ''} />
                      <span>{isBusy ? 'Enviando…' : 'Reimprimir'}</span>
                    </button>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-1.5 text-[10px] text-[var(--text-secondary)]">
                    <span>
                      Enviado: {formatJobTime(job.created_at)}
                      {job.created_by_name ? ` · ${job.created_by_name}` : ''}
                    </span>
                    {job.printed_at && <span>Procesado: {formatJobTime(job.printed_at)}</span>}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};

export const PrintLabelButton: React.FC<PrintLabelButtonProps> = ({
  payload,
  label = 'Etiqueta',
  variant = 'default',
  showQueueTrigger = true,
  className = '',
  onQueued,
}) => {
  const { toast } = useFeedback();
  const [isSending, setIsSending] = useState(false);
  const [isQueueOpen, setIsQueueOpen] = useState(false);

  const handlePrint = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (isSending) return;
    setIsSending(true);
    try {
      const job = await printJobsApi.create(payload);
      toast({
        title: 'Etiqueta enviada a la impresora',
        message: `Trabajo #${job.id} en cola para Brother QL-800.`,
        tone: 'success',
      });
      onQueued?.(job);
    } catch (error) {
      toast({
        title: 'No se pudo imprimir la etiqueta',
        message: error instanceof Error ? error.message : 'Verifica la conexión con el servidor.',
        tone: 'error',
      });
    } finally {
      setIsSending(false);
    }
  };

  const handleOpenQueue = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setIsQueueOpen(true);
  };

  if (variant === 'compact') {
    return (
      <>
        <button
          type="button"
          onClick={handlePrint}
          disabled={isSending}
          aria-label="Imprimir etiqueta térmica Brother QL-800"
          title="Imprimir etiqueta térmica (Brother QL-800)"
          className={`inline-flex items-center justify-center rounded-lg border border-[var(--border-color)] bg-[var(--bg-card-subtle)] p-1.5 text-[var(--brand)] transition-colors hover:border-[var(--border-hover)] hover:bg-[var(--brand-soft)] cursor-pointer disabled:opacity-50 ${className}`}
        >
          <Icon name={isSending ? 'sync' : 'print'} size={16} className={isSending ? 'animate-spin' : ''} />
        </button>
        {isQueueOpen && (
          <PrintQueueModal
            open={isQueueOpen}
            onClose={() => setIsQueueOpen(false)}
            contextOrderId={payload.order_id}
            currentPayload={payload}
            onQueued={onQueued}
          />
        )}
      </>
    );
  }

  if (variant === 'yard') {
    return (
      <>
        <div className={`inline-flex items-stretch gap-1.5 ${className}`}>
          <button
            type="button"
            onClick={handlePrint}
            disabled={isSending}
            title="Enviar etiqueta térmica a la Brother QL-800"
            className="yard-btn yard-btn--secondary flex-1 px-3.5"
          >
            <Icon name={isSending ? 'sync' : 'print'} size={18} className={isSending ? 'animate-spin' : ''} />
            <span>{isSending ? 'Enviando…' : label}</span>
          </button>
          {showQueueTrigger && (
            <button
              type="button"
              onClick={handleOpenQueue}
              aria-label="Ver cola de impresión"
              title="Ver estado de la cola de impresión"
              className="yard-btn yard-btn--ghost px-3"
            >
              <Icon name="queue" size={18} />
            </button>
          )}
        </div>
        <PrintQueueModal
          open={isQueueOpen}
          onClose={() => setIsQueueOpen(false)}
          contextOrderId={payload.order_id}
          currentPayload={payload}
          onQueued={onQueued}
        />
      </>
    );
  }

  return (
    <>
      <div className={`inline-flex items-stretch overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] ${className}`}>
        <button
          type="button"
          onClick={handlePrint}
          disabled={isSending}
          title="Enviar etiqueta a la impresora térmica Brother QL-800"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] transition-colors hover:bg-[var(--brand-soft)] hover:text-[var(--brand)] cursor-pointer disabled:opacity-50"
        >
          <Icon name={isSending ? 'sync' : 'print'} size={16} className={isSending ? 'animate-spin' : 'text-[var(--brand)]'} />
          <span>{isSending ? 'Enviando…' : label}</span>
        </button>
        {showQueueTrigger && (
          <button
            type="button"
            onClick={handleOpenQueue}
            aria-label="Ver cola de impresión"
            title="Ver cola de impresión y reimprimir"
            className="inline-flex items-center justify-center border-l border-[var(--border-color)] px-2 text-[var(--text-secondary)] transition-colors hover:bg-[var(--brand-soft)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Icon name="queue" size={16} />
          </button>
        )}
      </div>

      <PrintQueueModal
        open={isQueueOpen}
        onClose={() => setIsQueueOpen(false)}
        contextOrderId={payload.order_id}
        currentPayload={payload}
        onQueued={onQueued}
      />
    </>
  );
};

export const PrinterAgentAdminPanel: React.FC = () => {
  const { toast } = useFeedback();
  const [downloadingPrintAgent, setDownloadingPrintAgent] = useState(false);
  const [isPrintQueueOpen, setIsPrintQueueOpen] = useState(false);
  const [printerConfig, setPrinterConfig] = useState<PrinterConfigStatus | null>(null);
  const [showPrinterTokenConfig, setShowPrinterTokenConfig] = useState(false);
  const [printerTokenDraft, setPrinterTokenDraft] = useState('');
  const [showPrinterTokenValue, setShowPrinterTokenValue] = useState(false);
  const [savingPrinterToken, setSavingPrinterToken] = useState(false);
  const [revealedPrinterToken, setRevealedPrinterToken] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    printJobsApi
      .getConfig()
      .then((cfg) => {
        if (active) setPrinterConfig(cfg);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const handleSavePrinterToken = async (generate = false) => {
    if (savingPrinterToken) return;
    const trimmed = printerTokenDraft.trim();
    if (!generate && trimmed.length < 12) {
      toast({
        title: 'Token demasiado corto',
        message: 'Usa al menos 12 caracteres sin espacios o pulsa "Generar seguro".',
        tone: 'error',
      });
      return;
    }
    setSavingPrinterToken(true);
    try {
      const saved = await printJobsApi.saveConfig(generate ? { generate: true } : { token: trimmed });
      setPrinterConfig(saved);
      setRevealedPrinterToken(saved.token || null);
      setPrinterTokenDraft('');
      toast({
        title: generate ? 'Token seguro generado y activo' : 'Token de impresora guardado',
        message: 'Ya está activo en el servidor y se incluirá automáticamente al descargar el ZIP.',
        tone: 'success',
      });
    } catch (error) {
      toast({
        title: 'No se pudo guardar el token',
        message: error instanceof Error ? error.message : 'Intenta nuevamente.',
        tone: 'error',
      });
    } finally {
      setSavingPrinterToken(false);
    }
  };

  const handleCopyRevealedToken = async () => {
    if (!revealedPrinterToken) return;
    try {
      await navigator.clipboard.writeText(revealedPrinterToken);
      toast({ title: 'Token copiado al portapapeles', tone: 'info' });
    } catch {
      toast({ title: 'No se pudo copiar automáticamente', tone: 'error' });
    }
  };

  const handleDownloadPrinterAgent = async () => {
    if (downloadingPrintAgent) return;
    setDownloadingPrintAgent(true);
    try {
      await printJobsApi.downloadAgentPackage();
      toast({
        title: 'Paquete printer-agent descargado',
        message: 'Descomprime radar-printer-agent.zip en la PC conectada a la Brother QL-800.',
        tone: 'success',
      });
    } catch (error) {
      toast({
        title: 'No se pudo descargar el agente',
        message: error instanceof Error ? error.message : 'Intenta nuevamente.',
        tone: 'error',
      });
    } finally {
      setDownloadingPrintAgent(false);
    }
  };

  return (
    <>
      <section
        aria-label="Agente de impresión térmica Brother QL-800"
        className="rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card)] px-4 py-3.5 sm:px-5 sm:py-4 space-y-3"
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3 min-w-0">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--brand)]">
              <Icon name="print" size={20} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-bold text-[var(--text-heading)]">
                  Agente de Impresión Remota · Brother QL-800
                </h3>
                <span className="rounded-md border border-[var(--border-hover)] bg-[var(--brand-soft)] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[var(--brand)]">
                  Super Admin
                </span>
                {printerConfig && (
                  printerConfig.configured ? (
                    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--state-success)]/40 bg-[var(--state-success)]/10 px-2 py-0.5 font-data-mono text-[10px] font-bold text-[var(--state-success)]">
                      <Icon name="verified_user" size={12} />
                      <span>
                        Token activo ({printerConfig.source === 'database' ? 'Panel' : '.env'}): {printerConfig.maskedToken}
                      </span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] px-2 py-0.5 text-[10px] font-bold text-[var(--state-urgency-text)]">
                      <Icon name="warning" size={12} />
                      <span>Sin token configurado</span>
                    </span>
                  )
                )}
              </div>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                Configura el token de autenticación y descarga el paquete <code className="font-data-mono text-[var(--text-primary)]">printer-agent</code> preconfigurado para la PC conectada a la impresora USB.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowPrinterTokenConfig((prev) => !prev)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-bold transition-colors cursor-pointer ${
                showPrinterTokenConfig
                  ? 'border-[var(--border-hover)] bg-[var(--brand-soft)] text-[var(--brand)]'
                  : 'border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--text-primary)] hover:border-[var(--border-hover)] hover:text-[var(--brand)]'
              }`}
            >
              <Icon name="key" size={16} />
              <span>{showPrinterTokenConfig ? 'Ocultar Token' : 'Configurar Token'}</span>
            </button>
            <button
              type="button"
              onClick={() => setIsPrintQueueOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--brand)] cursor-pointer"
            >
              <Icon name="queue" size={16} />
              <span>Cola</span>
            </button>
            <button
              type="button"
              disabled={downloadingPrintAgent}
              onClick={() => void handleDownloadPrinterAgent()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-solid)] px-3.5 py-2 text-xs font-bold text-white transition-colors hover:bg-[var(--brand-hover)] disabled:opacity-50 cursor-pointer"
            >
              <Icon
                name={downloadingPrintAgent ? 'sync' : 'download'}
                size={16}
                className={downloadingPrintAgent ? 'animate-spin' : ''}
              />
              <span>{downloadingPrintAgent ? 'Generando ZIP…' : 'Descargar Agente (.zip)'}</span>
            </button>
          </div>
        </div>

        {showPrinterTokenConfig && (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-primary)] p-3.5 space-y-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative flex-1">
                <input
                  type={showPrinterTokenValue ? 'text' : 'password'}
                  value={printerTokenDraft}
                  onChange={(event) => setPrinterTokenDraft(event.target.value)}
                  placeholder="Nuevo token secreto (mín. 12 caracteres sin espacios)"
                  autoComplete="new-password"
                  className="w-full rounded-xl border border-[var(--input-border)] bg-[var(--input-bg)] py-2 pl-3 pr-10 font-data-mono text-xs text-[var(--input-text)] outline-none focus:border-[var(--border-hover)]"
                />
                <button
                  type="button"
                  onClick={() => setShowPrinterTokenValue((prev) => !prev)}
                  aria-label={showPrinterTokenValue ? 'Ocultar token' : 'Mostrar token'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <Icon name={showPrinterTokenValue ? 'visibility_off' : 'visibility'} size={16} />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={savingPrinterToken}
                  onClick={() => void handleSavePrinterToken(false)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--brand-solid)] px-3.5 py-2 text-xs font-bold text-white transition-colors hover:bg-[var(--brand-hover)] disabled:opacity-50 cursor-pointer"
                >
                  <Icon name={savingPrinterToken ? 'sync' : 'save'} size={15} className={savingPrinterToken ? 'animate-spin' : ''} />
                  <span>Guardar token</span>
                </button>
                <button
                  type="button"
                  disabled={savingPrinterToken}
                  onClick={() => void handleSavePrinterToken(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--brand)] disabled:opacity-50 cursor-pointer"
                >
                  <Icon name="autorenew" size={15} />
                  <span>Generar seguro</span>
                </button>
              </div>
            </div>

            {revealedPrinterToken && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--state-success)]/40 bg-[var(--bg-card)] px-3 py-2">
                <div className="min-w-0 flex-1">
                  <span className="block text-[10px] font-bold uppercase tracking-wide text-[var(--state-success)]">
                    Token activo recién guardado (cópialo o descarga el ZIP)
                  </span>
                  <code className="block truncate font-data-mono text-xs text-[var(--text-heading)]">
                    {revealedPrinterToken}
                  </code>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopyRevealedToken()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-card-subtle)] px-2.5 py-1.5 text-[11px] font-bold text-[var(--text-primary)] hover:border-[var(--border-hover)] cursor-pointer"
                >
                  <Icon name="content_copy" size={14} />
                  <span>Copiar</span>
                </button>
              </div>
            )}

            <p className="text-[11px] text-[var(--text-secondary)]">
              Al guardar o generar un token nuevo, se activa de inmediato sin reiniciar Radar y se incrusta automáticamente en el archivo <code className="font-data-mono text-[var(--text-primary)]">.env</code> al pulsar <strong>Descargar Agente (.zip)</strong>.
            </p>
          </div>
        )}
      </section>

      <PrintQueueModal
        open={isPrintQueueOpen}
        onClose={() => setIsPrintQueueOpen(false)}
      />
    </>
  );
};
