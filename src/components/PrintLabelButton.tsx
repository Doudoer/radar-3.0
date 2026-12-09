import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import { useFeedback } from './FeedbackProvider';
import { useDialogAccessibility } from '../hooks/useDialogAccessibility';
import {
  parseThermalLabelSpec,
  printJobsApi,
  type CreatePrintJobPayload,
  type PrinterConfigStatus,
  type PrintJob,
  type PrintJobCounts,
  type PrintJobStatus,
  type ThermalLabelSpec,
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

export interface ThermalLabelData {
  pieza: string;
  vin?: string | null;
  ubicacion?: string | null;
  qr_data?: string | null;
  order_id?: number | null;
  order_code?: string | null;
  job_id?: number | null;
}

const getSpecMeta = (spec: ThermalLabelSpec) => {
  const isTransmission = spec.partType.toLowerCase().includes('transm');
  const isMotor = spec.partType.toLowerCase().includes('motor') || spec.partType.toLowerCase().includes('engine');
  const detailLabel = isMotor ? 'TAMAÑO MOTOR' : isTransmission ? 'TRANSMISIÓN' : 'ESPECIFICACIÓN';
  const detailValue = isMotor
    ? (spec.engineSize || 'N/A')
    : isTransmission
      ? (spec.transmissionType || 'AT / MT')
      : (spec.engineSize || spec.transmissionType || 'N/A');
  return { isTransmission, isMotor, detailLabel, detailValue };
};

export const ThermalLabelPreview: React.FC<{ data: ThermalLabelData; specOverride?: ThermalLabelSpec }> = ({
  data,
  specOverride,
}) => {
  const spec = useMemo(() => specOverride || parseThermalLabelSpec(data), [data, specOverride]);
  const { detailLabel, detailValue } = getSpecMeta(spec);
  const vehicleTitle = (spec.vehicle || data.pieza || 'Sin descripción').toUpperCase();
  const partTypeDisplay = (spec.partType || 'Motor').toUpperCase();
  const vinDisplay = spec.vin || 'N/A';
  const ubicDisplay = spec.ubicacion || 'SIN ASIGNAR';
  const notesDisplay = spec.notes || '—';

  return (
    <div
      data-testid="thermal-label-preview"
      className="mx-auto w-full max-w-[560px] rounded-lg border-2 border-dashed border-slate-300 bg-white p-4 sm:p-5 shadow-[0_12px_32px_rgba(0,0,0,0.28)] select-text"
      style={{ fontFamily: 'Arial, Helvetica, sans-serif', backgroundColor: '#ffffff', color: '#000000' }}
    >
      {/* 1. Año, Marca, Modelo */}
      <div
        className="border-b-[3px] border-black pb-2 text-[22px] sm:text-[28px] font-black leading-[1.1] tracking-tight break-words"
        style={{ color: '#000000', borderColor: '#000000' }}
      >
        {vehicleTitle}
      </div>

      {/* 2. Tipo de pieza + Tamaño del motor / AT-MT */}
      <div
        className="grid grid-cols-2 border-b-2 border-black py-2.5 gap-3"
        style={{ borderColor: '#000000' }}
      >
        <div className="min-w-0 pr-2 border-r-2 border-black" style={{ borderColor: '#000000' }}>
          <span className="block text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wider" style={{ color: '#000000' }}>
            TIPO DE PIEZA
          </span>
          <span className="mt-0.5 block text-[17px] sm:text-[21px] font-black leading-tight break-words" style={{ color: '#000000' }}>
            {partTypeDisplay}
          </span>
        </div>
        <div className="min-w-0 pl-1">
          <span className="block text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wider" style={{ color: '#000000' }}>
            {detailLabel}
          </span>
          <span className="mt-0.5 block text-[17px] sm:text-[21px] font-black leading-tight break-words" style={{ color: '#000000' }}>
            {detailValue}
          </span>
        </div>
      </div>

      {/* 3. VIN */}
      <div className="py-2.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-[11px] sm:text-[12px] font-extrabold uppercase tracking-wider" style={{ color: '#000000' }}>
          VIN:
        </span>
        <span className="font-mono text-[15px] sm:text-[19px] font-bold tracking-wide break-all" style={{ color: '#000000' }}>
          {vinDisplay}
        </span>
      </div>

      {/* 4. Fila / Paleta (caja negra, texto blanco puro) */}
      <div
        className="px-3 py-2 text-[17px] sm:text-[21px] font-black leading-tight tracking-wide truncate"
        style={{ backgroundColor: '#000000', color: '#ffffff' }}
      >
        FILA / PALETA: {ubicDisplay}
      </div>

      {/* 5. Nota */}
      <div
        className="mt-2.5 border-2 border-black px-2.5 py-2"
        style={{ borderColor: '#000000', backgroundColor: '#ffffff' }}
      >
        <span className="text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wider" style={{ color: '#000000' }}>
          NOTA:{' '}
        </span>
        <span className="text-[13px] sm:text-[15px] font-semibold leading-snug break-words" style={{ color: '#000000' }}>
          {notesDisplay}
        </span>
      </div>
    </div>
  );
};

// 4x6 in @ 203 dpi = 812 x 1218 px, exact MUNBYN ST425 media
const LABEL_4X6_WIDTH = 812;
const LABEL_4X6_HEIGHT = 1218;
// 4x6 in = 288 x 432 pt; the PNG is embedded 1:1, so 812 px over 288 pt = 203 dpi
const LABEL_4X6_WIDTH_PT = 288;
const LABEL_4X6_HEIGHT_PT = 432;

export const renderThermalLabelCanvas = (
  effectiveSpec: ThermalLabelSpec,
  fallbackTitle?: string,
): HTMLCanvasElement | null => {
  if (typeof document === 'undefined') return null;
  const LABEL_WIDTH = LABEL_4X6_WIDTH;
  const s = LABEL_WIDTH / 696;
  const px = (value: number) => Math.max(1, Math.round(value * s));
  const PADDING_X = px(24);
  const PADDING_Y = px(22);
  const contentWidth = LABEL_WIDTH - PADDING_X * 2;
  const halfWidth = Math.floor((contentWidth - px(24)) / 2);
  const { detailLabel, detailValue } = getSpecMeta(effectiveSpec);

  const wrapLines = (ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] => {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const words = clean.split(' ');
    const lines: string[] = [];
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        current = candidate;
      } else {
        if (current) {
          lines.push(current);
          if (lines.length >= maxLines) break;
          current = word;
        } else {
          let chunk = '';
          for (const ch of word) {
            if (ctx.measureText(chunk + ch).width <= maxWidth) chunk += ch;
            else {
              if (chunk) lines.push(chunk);
              if (lines.length >= maxLines) break;
              chunk = ch;
            }
          }
          current = chunk;
        }
      }
      if (lines.length >= maxLines) {
        current = '';
        break;
      }
    }
    if (current && lines.length < maxLines) lines.push(current);
    return lines;
  };

  const canvas = document.createElement('canvas');
  canvas.width = LABEL_WIDTH;
  canvas.height = px(900);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const vehicleTitle = (effectiveSpec.vehicle || fallbackTitle || 'Sin descripción').toUpperCase();
  const partTypeDisplay = (effectiveSpec.partType || 'Motor').toUpperCase();
  const vinDisplay = effectiveSpec.vin || 'N/A';
  const ubicDisplay = `FILA / PALETA: ${effectiveSpec.ubicacion || 'SIN ASIGNAR'}`;
  const noteText = effectiveSpec.notes ? `NOTA: ${effectiveSpec.notes}` : 'NOTA: —';

  ctx.font = `bold ${px(42)}px Arial, Helvetica, sans-serif`;
  const vehicleLines = wrapLines(ctx, vehicleTitle, contentWidth, 2);
  ctx.font = `bold ${px(28)}px monospace`;
  const vinLines = wrapLines(ctx, `VIN: ${vinDisplay}`, contentWidth, 2);
  ctx.font = `bold ${px(24)}px Arial, Helvetica, sans-serif`;
  const noteLines = wrapLines(ctx, noteText, contentWidth - px(24), 3);

  const totalHeight =
    PADDING_Y +
    vehicleLines.length * px(48) +
    px(14) +
    px(78) +
    px(14) +
    vinLines.length * px(36) +
    px(14) +
    px(58) +
    px(16) +
    Math.max(px(48), noteLines.length * px(30) + px(20)) +
    PADDING_Y;

  canvas.height = Math.max(px(300), totalHeight);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  let y = PADDING_Y;
  ctx.fillStyle = '#000000';
  ctx.strokeStyle = '#000000';
  ctx.textBaseline = 'top';

  // 1. Año, Marca, Modelo
  ctx.font = `bold ${px(42)}px Arial, Helvetica, sans-serif`;
  for (const line of vehicleLines) {
    ctx.fillText(line, PADDING_X, y);
    y += px(48);
  }
  y += px(4);
  ctx.lineWidth = px(4);
  ctx.beginPath();
  ctx.moveTo(PADDING_X, y);
  ctx.lineTo(LABEL_WIDTH - PADDING_X, y);
  ctx.stroke();
  y += px(14);

  // 2. Tipo de pieza + Tamaño Motor / AT-MT
  const specTop = y;
  const midX = PADDING_X + halfWidth + px(12);
  ctx.font = `bold ${px(18)}px Arial, Helvetica, sans-serif`;
  ctx.fillText('TIPO DE PIEZA', PADDING_X, specTop);
  ctx.fillText(detailLabel, midX + px(14), specTop);

  ctx.font = `bold ${px(32)}px Arial, Helvetica, sans-serif`;
  const leftType = wrapLines(ctx, partTypeDisplay, halfWidth, 1)[0] || partTypeDisplay;
  const rightSpec = wrapLines(ctx, detailValue, halfWidth, 1)[0] || detailValue;
  ctx.fillText(leftType, PADDING_X, specTop + px(26));
  ctx.fillText(rightSpec, midX + px(14), specTop + px(26));

  ctx.lineWidth = px(2);
  ctx.beginPath();
  ctx.moveTo(midX, specTop);
  ctx.lineTo(midX, specTop + px(66));
  ctx.stroke();

  y = specTop + px(74);
  ctx.beginPath();
  ctx.moveTo(PADDING_X, y);
  ctx.lineTo(LABEL_WIDTH - PADDING_X, y);
  ctx.stroke();
  y += px(14);

  // 3. VIN
  ctx.font = `bold ${px(28)}px monospace`;
  for (const line of vinLines) {
    ctx.fillText(line, PADDING_X, y);
    y += px(36);
  }
  y += px(10);

  // 4. Fila / Paleta (caja negra + texto blanco)
  ctx.fillStyle = '#000000';
  ctx.fillRect(PADDING_X, y, contentWidth, px(54));
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${px(32)}px Arial, Helvetica, sans-serif`;
  const locLine = wrapLines(ctx, ubicDisplay, contentWidth - px(24), 1)[0] || ubicDisplay;
  ctx.fillText(locLine, PADDING_X + px(14), y + px(11));
  y += px(68);

  // 5. Nota
  const noteBoxHeight = Math.max(px(48), noteLines.length * px(30) + px(18));
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = px(2);
  ctx.strokeRect(PADDING_X, y, contentWidth, noteBoxHeight);
  ctx.fillStyle = '#000000';
  ctx.font = `bold ${px(24)}px Arial, Helvetica, sans-serif`;
  let ny = y + px(10);
  for (const line of noteLines) {
    ctx.fillText(line, PADDING_X + px(12), ny);
    ny += px(30);
  }

  const label = document.createElement('canvas');
  label.width = LABEL_4X6_WIDTH;
  label.height = LABEL_4X6_HEIGHT;
  const labelCtx = label.getContext('2d');
  if (!labelCtx) return canvas;
  labelCtx.fillStyle = '#ffffff';
  labelCtx.fillRect(0, 0, label.width, label.height);
  labelCtx.drawImage(canvas, 0, Math.max(PADDING_Y, Math.round((label.height - canvas.height) / 2)));
  return label;
};

// MUNBYN documents PDF as the phone printing format: a real 4x6" page lets the
// MUNBYN Print app (Bluetooth, no AirPrint on the ST425) route it to Quick Print.
export const buildThermalLabelPdfFromPng = async (pngBytes: Uint8Array): Promise<Uint8Array> => {
  const { PDFDocument } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([LABEL_4X6_WIDTH_PT, LABEL_4X6_HEIGHT_PT]);
  const image = await pdf.embedPng(pngBytes);
  page.drawImage(image, { x: 0, y: 0, width: LABEL_4X6_WIDTH_PT, height: LABEL_4X6_HEIGHT_PT });
  return pdf.save();
};

export const renderThermalLabelPdf = async (
  effectiveSpec: ThermalLabelSpec,
  fallbackTitle?: string,
): Promise<Uint8Array | null> => {
  const canvas = renderThermalLabelCanvas(effectiveSpec, fallbackTitle);
  if (!canvas) return null;
  const dataUrl = canvas.toDataURL('image/png');
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const pngBytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  return buildThermalLabelPdfFromPng(pngBytes);
};

interface LabelPreviewModalProps {
  open: boolean;
  onClose: () => void;
  data: ThermalLabelData;
}

export const LabelPreviewModal: React.FC<LabelPreviewModalProps> = ({ open, onClose, data }) => {
  const { toast } = useFeedback();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [downloadingPng, setDownloadingPng] = useState(false);
  const [sharingApp, setSharingApp] = useState(false);

  const baseSpec = useMemo(() => parseThermalLabelSpec(data), [data]);
  const [transOverride, setTransOverride] = useState<string>(baseSpec.transmissionType);
  const [notesOverride, setNotesOverride] = useState<string>(baseSpec.notes);

  useEffect(() => {
    if (open) {
      setTransOverride(baseSpec.transmissionType);
      setNotesOverride(baseSpec.notes);
    }
  }, [open, baseSpec.transmissionType, baseSpec.notes]);

  const effectiveSpec = useMemo<ThermalLabelSpec>(
    () => ({
      ...baseSpec,
      transmissionType: transOverride.trim(),
      notes: notesOverride.trim(),
    }),
    [baseSpec, transOverride, notesOverride],
  );

  const { isTransmission } = getSpecMeta(effectiveSpec);

  useDialogAccessibility({ open, dialogRef, onEscape: onClose });

  const buildFileSlug = () =>
    (effectiveSpec.ubicacion || effectiveSpec.vehicle || 'etiqueta').replace(/[^a-zA-Z0-9_-]+/g, '-');

  const handleDownloadPng = async () => {
    if (downloadingPng || typeof document === 'undefined') return;
    setDownloadingPng(true);
    try {
      const canvas = renderThermalLabelCanvas(effectiveSpec, data.pieza);
      if (!canvas) return;
      const link = document.createElement('a');
      link.href = canvas.toDataURL('image/png');
      link.download = `etiqueta-4x6-${buildFileSlug()}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      setDownloadingPng(false);
    }
  };

  // Shares a real 4x6 PDF to the MUNBYN Print app over Bluetooth (Quick Print, 203 dpi).
  // PDF is the vendor-documented phone format; a raw PNG share sheet file is rejected by the app.
  const handleShareToPrinterApp = async () => {
    if (sharingApp || typeof document === 'undefined') return;
    setSharingApp(true);
    try {
      const pdfBytes = await renderThermalLabelPdf(effectiveSpec, data.pieza);
      if (!pdfBytes) throw new Error('No se pudo generar el PDF de la etiqueta.');
      const fileName = `etiqueta-4x6-${buildFileSlug()}.pdf`;
      const file = new File([pdfBytes], fileName, { type: 'application/pdf' });
      const appHint = 'Ábrela en MUNBYN Print → Quick Print (papel 4×6, 203 dpi).';

      const nav = navigator as Navigator & {
        canShare?: (shareData?: ShareData) => boolean;
      };
      if (typeof nav.share === 'function' && (!nav.canShare || nav.canShare({ files: [file] }))) {
        await nav.share({
          title: `Etiqueta ${effectiveSpec.vehicle || data.pieza}`,
          files: [file],
        });
      } else {
        // Clean fallback: download the PDF so the user can open it in the MUNBYN Print app
        const blob = new Blob([pdfBytes], { type: 'application/pdf' });
        const url = URL.createObjectURL(blob);
        try {
          const link = document.createElement('a');
          link.href = url;
          link.download = fileName;
          document.body.appendChild(link);
          link.click();
          link.remove();
        } finally {
          URL.revokeObjectURL(url);
        }
        toast({
          title: 'Etiqueta descargada (PDF)',
          message: appHint,
          tone: 'success',
        });
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      toast({
        title: 'No se pudo compartir la etiqueta',
        message: error instanceof Error ? error.message : 'Descarga el PDF y ábrelo en MUNBYN Print.',
        tone: 'error',
      });
    } finally {
      setSharingApp(false);
    }
  };

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="horizon-modal fixed inset-0 z-[150] flex items-end sm:items-center justify-center bg-[#050814]/85 p-0 sm:p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="radar-label-preview-title"
        tabIndex={-1}
        className="flex max-h-[92dvh] w-full sm:max-w-2xl flex-col overflow-hidden rounded-t-3xl sm:rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-primary)] outline-none shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-card)] px-4 py-3.5 sm:px-5">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--brand)]">
              <Icon name="label" size={20} />
            </span>
            <div className="min-w-0">
              <h2 id="radar-label-preview-title" className="truncate text-sm font-bold text-[var(--text-heading)]">
                Vista Previa de Etiqueta Térmica
              </h2>
              <p className="text-[11px] text-[var(--text-secondary)]">
                Etiqueta 4×6" (102×152 mm · 203 dpi · PDF · App MUNBYN Print vía Bluetooth)
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar vista previa de etiqueta"
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        {/* Thermal Sticker Preview Stage */}
        <div className="flex-1 overflow-y-auto bg-[var(--bg-primary)] px-4 py-4 sm:px-6 sm:py-5 space-y-4">
          <div className="flex items-center justify-between text-[11px] font-mono text-[var(--text-secondary)] max-w-[560px] mx-auto">
            <span className="inline-flex items-center gap-1.5">
              <Icon name="straighten" size={14} />
              <span>4×6": 102×152 mm (812×1218 px)</span>
            </span>
            <span>B/N Térmico Directo</span>
          </div>

          <ThermalLabelPreview data={data} specOverride={effectiveSpec} />

          {/* Fixed destination: MUNBYN ST425 via the MUNBYN Print app */}
          <div className="max-w-[560px] mx-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 space-y-2">
            <div className="flex items-center gap-2.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--brand-solid)]/40 bg-[var(--brand-soft)] text-[var(--brand)]">
                <Icon name="print" size={18} />
              </span>
              <div className="min-w-0">
                <p className="text-xs font-black text-[var(--text-heading)] leading-tight">
                  MUNBYN ST425
                </p>
                <p className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] leading-tight">
                  Etiqueta 4×6" · PDF · Bluetooth · App MUNBYN Print
                </p>
              </div>
            </div>

            <p className="rounded-xl border border-cyan-500/35 bg-cyan-500/10 px-2.5 py-1.5 text-[11px] text-cyan-700 dark:text-cyan-300 leading-snug">
              Pulsa <strong>Enviar PDF a MUNBYN Print</strong>: el PDF 4×6 se abre en el menú de compartir;
              elige <strong>MUNBYN Print</strong> y toca <strong>Quick Print</strong> (papel 4×6 · 203 dpi).
            </p>
          </div>

          {/* Quick adjustments before printing (AT/MT for Transmission & Note) */}
          <div className="max-w-[560px] mx-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5 space-y-3">
            {isTransmission && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-bold text-[var(--text-primary)]">
                  Tipo de transmisión en etiqueta:
                </span>
                <div className="inline-flex items-center gap-1.5">
                  {(['AT', 'MT'] as const).map((mode) => {
                    const isActive = transOverride.toUpperCase().startsWith(mode);
                    return (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setTransOverride(mode)}
                        className={`rounded-lg border px-3 py-1.5 text-xs font-black transition-colors cursor-pointer ${
                          isActive
                            ? 'border-[var(--brand-solid)] bg-[var(--brand-solid)] !text-white'
                            : 'border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--text-primary)] hover:border-[var(--border-hover)]'
                        }`}
                      >
                        {mode === 'AT' ? 'AT (Automática)' : 'MT (Manual)'}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <label className="block space-y-1">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">
                Nota en etiqueta (opcional)
              </span>
              <input
                type="text"
                maxLength={240}
                value={notesOverride}
                onChange={(e) => setNotesOverride(e.target.value)}
                placeholder="Ej. Probado, completo, detalles para patio…"
                className="w-full h-10 rounded-xl border border-[var(--border-color)] bg-[var(--bg-primary)] px-3 text-[16px] sm:text-xs text-[var(--text-primary)] outline-none focus:border-[var(--brand-solid)]"
              />
            </label>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-card)] px-4 py-3 pb-[calc(0.875rem+env(safe-area-inset-bottom))] sm:px-5 space-y-2.5">
          {/* Primary print action row */}
          <button
            type="button"
            onClick={() => { void handleShareToPrinterApp(); }}
            disabled={sharingApp}
            className="w-full h-12 inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--brand-solid)] px-4 text-sm font-bold !text-white transition-colors hover:bg-[var(--brand-hover)] disabled:opacity-50 cursor-pointer"
          >
            <Icon name={sharingApp ? 'sync' : 'share'} size={19} className={sharingApp ? 'animate-spin' : ''} />
            <span>{sharingApp ? 'Generando PDF…' : 'Enviar PDF a MUNBYN Print'}</span>
          </button>

          {/* Secondary utility row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => { void handleDownloadPng(); }}
              disabled={downloadingPng}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] transition-colors hover:border-[var(--border-hover)] cursor-pointer disabled:opacity-50"
            >
              <Icon name={downloadingPng ? 'sync' : 'download'} size={15} className={downloadingPng ? 'animate-spin' : ''} />
              <span>Descargar PNG</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--border-subtle)] px-3.5 py-1.5 text-xs font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              Cerrar
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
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
  const [previewJob, setPreviewJob] = useState<PrintJob | null>(null);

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

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setPreviewJob(job)}
                        aria-label={`Ver vista previa de etiqueta #${job.id}`}
                        title="Ver vista previa de la etiqueta"
                        className="inline-flex items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] p-1.5 text-[var(--text-secondary)] transition-colors hover:border-[var(--border-hover)] hover:text-[var(--brand)] cursor-pointer"
                      >
                        <Icon name="visibility" size={15} />
                      </button>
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

      {previewJob && (
        <LabelPreviewModal
          open={Boolean(previewJob)}
          onClose={() => setPreviewJob(null)}
          data={{
            pieza: previewJob.pieza,
            vin: previewJob.vin,
            ubicacion: previewJob.ubicacion,
            qr_data: previewJob.qr_data,
            order_id: previewJob.order_id,
            order_code: previewJob.order_code,
            job_id: previewJob.id,
          }}
        />
      )}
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
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [isQueueOpen, setIsQueueOpen] = useState(false);

  const handleOpenPreview = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setIsPreviewOpen(true);
  };

  const handleOpenQueue = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setIsQueueOpen(true);
  };

  const previewModal = (
    <LabelPreviewModal
      open={isPreviewOpen}
      onClose={() => setIsPreviewOpen(false)}
      data={payload}
    />
  );

  if (variant === 'compact') {
    return (
      <>
        <button
          type="button"
          onClick={handleOpenPreview}
          aria-label="Ver vista previa y enviar etiqueta a MUNBYN Print"
          title="Vista previa y envío a MUNBYN Print (ST425 · 4×6)"
          className={`inline-flex items-center justify-center rounded-lg border border-[var(--border-color)] bg-[var(--bg-card-subtle)] p-1.5 text-[var(--brand)] transition-colors hover:border-[var(--border-hover)] hover:bg-[var(--brand-soft)] cursor-pointer disabled:opacity-50 ${className}`}
        >
          <Icon name="print" size={16} />
        </button>
        {previewModal}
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
            onClick={handleOpenPreview}
            title="Ver vista previa y enviar etiqueta a MUNBYN Print (ST425 · 4×6)"
            className="yard-btn yard-btn--secondary flex-1 px-3.5"
          >
            <Icon name="print" size={18} />
            <span>{label}</span>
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
        {previewModal}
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
          onClick={handleOpenPreview}
          title="Ver vista previa y enviar etiqueta a MUNBYN Print (ST425 · 4×6)"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] transition-colors hover:bg-[var(--brand-soft)] hover:text-[var(--brand)] cursor-pointer disabled:opacity-50"
        >
          <Icon name="print" size={16} className="text-[var(--brand)]" />
          <span>{label}</span>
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

      {previewModal}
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
