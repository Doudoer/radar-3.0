import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../services/apiFetch';
import { formatDateEt, formatTimeEt } from '../utils/businessCalendar';

interface TimelineOrder {
  id: string;
  code: string;
  status: string;
  customerName: string;
  customerPhone: string;
  advisorName: string;
  followupAdvisorName?: string | null;
  vehicle?: { year?: string | number; make?: string; model?: string; vin?: string };
  mainPart?: string;
  promisedDeliveryFrom?: string | null;
  promisedDeliveryDate?: string | null;
  promisedDeliverySource?: string | null;
  promisedDeliveryNote?: string | null;
  deliveryPromise?: { state: 'upcoming' | 'today' | 'overdue' | 'none'; label: string; days?: number; from?: string | null; date?: string | null } | null;
  appointmentStatus?: string;
  appointmentDate?: string | null;
  appointmentTime?: string | null;
  appointmentChangeReason?: string | null;
  appointmentReminderStatus?: string | null;
  appointmentReminderSentAt?: string | null;
  appointmentReminderLastError?: string | null;
  modality?: string;
  notes?: string;
}

interface TimelineEvent {
  id: string;
  type: string;
  timestamp: string;
  author: string;
  title: string;
  summary: string;
  channel?: string;
  status?: string;
  direction?: string;
  durationSeconds?: number;
  isCurrentOrder?: boolean;
  orderCode?: string | null;
  action?: string;
}

interface TimelinePayload {
  order: TimelineOrder;
  events: TimelineEvent[];
  lastConversation: TimelineEvent | null;
  today: string;
  canEditPromise: boolean;
  canRegisterConversation: boolean;
}

interface OrderConversationsPanelProps {
  orderId: string;
  onOrderUpdated?: () => void;
  compact?: boolean;
}

const CHANNEL_OPTIONS = [
  { value: 'call', label: 'Llamada' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'sms', label: 'SMS' },
  { value: 'in_person', label: 'Presencial' },
] as const;

const TYPE_META: Record<string, { icon: string; label: string }> = {
  conversation_note: { icon: 'edit_note', label: 'Conversación' },
  pbx_call: { icon: 'call', label: 'Llamada PBX' },
  call_note: { icon: 'phone_in_talk', label: 'Registro de llamada' },
  followup: { icon: 'fact_check', label: 'Seguimiento' },
  workflow: { icon: 'account_tree', label: 'Flujo' },
  aftersales: { icon: 'support_agent', label: 'Posventa' },
  status_change: { icon: 'flag', label: 'Estado' },
  schedule_change: { icon: 'event', label: 'Agenda' },
};

function formatStamp(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('es-MX', {
    timeZone: 'America/New_York', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(date);
}

function digitsOnly(phone: string) {
  return String(phone || '').replace(/\D/g, '');
}

export const OrderConversationsPanel: React.FC<OrderConversationsPanelProps> = ({ orderId, onOrderUpdated, compact }) => {
  const [data, setData] = useState<TimelinePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  const [channel, setChannel] = useState<'call' | 'whatsapp' | 'sms' | 'in_person'>('call');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [success, setSuccess] = useState('');

  const [showPromiseForm, setShowPromiseForm] = useState(false);
  const [promiseFrom, setPromiseFrom] = useState('');
  const [promiseTo, setPromiseTo] = useState('');
  const [promiseNote, setPromiseNote] = useState('');
  const [copiedTemplate, setCopiedTemplate] = useState(false);
  const [showAppointmentForm, setShowAppointmentForm] = useState(false);
  const [appointmentStatus, setAppointmentStatus] = useState<'confirmed' | 'pending_confirmation'>('confirmed');
  const [appointmentDate, setAppointmentDate] = useState('');
  const [appointmentTime, setAppointmentTime] = useState('');
  const [appointmentReason, setAppointmentReason] = useState('');
  const [appointmentSaving, setAppointmentSaving] = useState(false);
  const [appointmentError, setAppointmentError] = useState('');
  const [appointmentSuccess, setAppointmentSuccess] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    apiFetch(`/orders/${orderId}/timeline`)
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.message || 'No se pudo cargar el historial de conversaciones.');
        }
        return res.json();
      })
      .then((payload: TimelinePayload) => {
        if (cancelled) return;
        setData(payload);
        setPromiseFrom(payload.order.promisedDeliveryFrom || '');
        setPromiseTo(payload.order.promisedDeliveryDate || '');
        setAppointmentStatus(payload.order.appointmentStatus === 'pending_confirmation' ? 'pending_confirmation' : 'confirmed');
        setAppointmentDate(payload.order.appointmentDate || '');
        setAppointmentTime(payload.order.appointmentTime || '');
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'No se pudo cargar el historial de conversaciones.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [orderId, reloadKey]);

  const order = data?.order;
  const promise = order?.deliveryPromise;
  const templateText = useMemo(() => {
    if (!order) return '';
    const vehicle = [order.vehicle?.year, order.vehicle?.make, order.vehicle?.model].filter(Boolean).join(' ');
    const promiseText = order.promisedDeliveryFrom && order.promisedDeliveryDate
      ? ` Su ventana de entrega es del ${formatDateEt(order.promisedDeliveryFrom)} al ${formatDateEt(order.promisedDeliveryDate)}.`
      : '';
    return `Hola ${order.customerName}, le saluda Rodriguez Auto Salvage por su orden #${order.code}${vehicle ? ` (${vehicle})` : ''}.${promiseText} ¿En qué podemos ayudarle hoy?`;
  }, [order]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setFormError('');
    setSuccess('');
    if (note.trim().length < 5) {
      setFormError('Escribe un resumen de la conversación (mínimo 5 caracteres).');
      return;
    }
    const promisesGiven = showPromiseForm && Boolean(promiseFrom || promiseTo);
    if (promisesGiven) {
      if (!promiseFrom || !promiseTo) {
        setFormError('Indica la fecha inicial y final de la nueva ventana prometida.');
        return;
      }
      if (promiseNote.trim().length < 5) {
        setFormError('Documenta el motivo del ajuste de la fecha prometida.');
        return;
      }
    }
    setSaving(true);
    try {
      const response = await apiFetch(`/orders/${orderId}/conversations`, {
        method: 'POST',
        body: JSON.stringify({
          note: note.trim(),
          channel,
          ...(promisesGiven ? { promisedDeliveryFrom: promiseFrom, promisedDeliveryDate: promiseTo, promisedNote: promiseNote.trim() } : {}),
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message || 'No se pudo guardar la conversación. Intenta de nuevo.');
      setNote('');
      setSuccess(promisesGiven ? 'Conversación registrada y fecha prometida actualizada.' : 'Conversación registrada en el historial de la orden.');
      setShowPromiseForm(false);
      setPromiseNote('');
      setReloadKey((value) => value + 1);
      window.dispatchEvent(new Event('radar:data-changed'));
      onOrderUpdated?.();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'No se pudo guardar la conversación. Intenta de nuevo.');
    } finally {
      setSaving(false);
    }
  };

  const saveAppointment = async (event: React.FormEvent) => {
    event.preventDefault();
    if (appointmentSaving) return;
    setAppointmentError('');
    setAppointmentSuccess('');
    setAppointmentSaving(true);
    try {
      const response = await apiFetch(`/orders/${orderId}/appointment`, {
        method: 'POST',
        body: JSON.stringify({
          status: appointmentStatus,
          date: appointmentDate || null,
          time: appointmentTime || null,
          reason: appointmentReason.trim() || undefined,
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message || 'No se pudo guardar la cita. Intenta de nuevo.');
      setAppointmentSuccess(appointmentStatus === 'pending_confirmation'
        ? 'Cita guardada como pendiente de confirmación de fecha y hora.'
        : 'Cita confirmada y actualizada en el calendario.');
      setShowAppointmentForm(false);
      setAppointmentReason('');
      setReloadKey((value) => value + 1);
      window.dispatchEvent(new Event('radar:data-changed'));
      onOrderUpdated?.();
    } catch (err) {
      setAppointmentError(err instanceof Error ? err.message : 'No se pudo guardar la cita. Intenta de nuevo.');
    } finally {
      setAppointmentSaving(false);
    }
  };

  const copyTemplate = async () => {
    try {
      await navigator.clipboard.writeText(templateText);
      setCopiedTemplate(true);
      window.setTimeout(() => setCopiedTemplate(false), 2000);
    } catch {
      setFormError('No se pudo copiar la plantilla. Selecciónala manualmente.');
    }
  };

  if (loading && !data) {
    return (
      <section className="space-y-3" aria-label="Conversaciones de la orden">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-5 text-sm text-[var(--text-secondary)]">
          Cargando conversaciones…
        </div>
      </section>
    );
  }

  if (error && !data) {
    return (
      <section className="space-y-3" aria-label="Conversaciones de la orden">
        <div role="alert" className="rounded-2xl border border-amber-500/50 bg-amber-500/10 p-5 text-sm text-amber-800 dark:text-amber-200">
          <p className="font-bold">No se pudo cargar el historial de conversaciones.</p>
          <p className="mt-1">{error}</p>
          <button
            type="button"
            onClick={() => setReloadKey((v) => v + 1)}
            className="mt-3 rounded-xl border border-amber-500/60 px-3 py-1.5 text-xs font-bold hover:bg-amber-500/20"
          >
            Reintentar
          </button>
        </div>
      </section>
    );
  }

  if (!data || !order) return null;

  const pbxEvents = data.events.filter((ev) => ev.type === 'pbx_call');
  const missedCalls = pbxEvents.filter((ev) => ev.status === 'missed' || ev.status === 'no_answer' || (ev.title || '').toLowerCase().includes('no contestada')).length;

  return (
    <section className="space-y-3" aria-label="Conversaciones de la orden">
      {promise && promise.state !== 'none' && (
        <div className={`rounded-2xl border p-4 ${
          promise.state === 'overdue'
            ? 'border-amber-500/50 bg-amber-500/10'
            : 'border-[var(--border-subtle)] bg-[var(--bg-card)]'
        }`}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-[11px] font-mono font-bold uppercase tracking-wider text-[var(--text-muted)]">Entrega prometida</p>
              <p className={`mt-1 text-base font-black ${
                promise.state === 'overdue' ? 'text-amber-700 dark:text-amber-300' : 'text-[var(--text-heading)]'
              }`}>
                {promise.label}
              </p>
              {order.promisedDeliveryFrom && order.promisedDeliveryDate && (
                <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                  Ventana: {formatDateEt(order.promisedDeliveryFrom)} – {formatDateEt(order.promisedDeliveryDate)}
                  {order.promisedDeliverySource === 'manual' ? ' · ajustada manualmente' : ' · calculada'}
                </p>
              )}
              {order.promisedDeliveryNote && (
                <p className="mt-1 text-xs text-[var(--text-secondary)]">Nota: {order.promisedDeliveryNote}</p>
              )}
            </div>
            {data.canEditPromise && (
              <button
                type="button"
                onClick={() => setShowPromiseForm((v) => !v)}
                className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]"
              >
                {showPromiseForm ? 'Cancelar ajuste' : 'Ajustar fecha prometida'}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-[11px] font-mono font-bold uppercase tracking-wider text-[var(--text-muted)]">Cita de entrega</p>
            {order.appointmentStatus === 'pending_confirmation' ? (
              <p className="mt-1 text-sm font-bold text-amber-700 dark:text-amber-300">En espera de confirmación de fecha y hora</p>
            ) : order.appointmentStatus === 'confirmed' ? (
              <p className="mt-1 text-sm font-bold text-[var(--text-heading)]">
                {formatDateEt(order.appointmentDate || '')} {order.appointmentTime ? `· ${formatTimeEt(order.appointmentTime)}` : ''}
                {order.modality === 'envio_domicilio' ? ' · Envío a domicilio' : ' · Retiro en yarda'}
              </p>
            ) : (
              <p className="mt-1 text-sm text-[var(--text-secondary)]">Sin cita programada todavía.</p>
            )}
            {order.appointmentReminderStatus && (
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                Aviso automático: {order.appointmentReminderStatus === 'sent' ? 'enviado' : order.appointmentReminderStatus === 'failed' ? 'con error, pendiente de reintento' : order.appointmentReminderStatus === 'skipped' ? 'omitido' : 'pendiente'}
                {order.appointmentReminderSentAt ? ` · ${formatStamp(order.appointmentReminderSentAt)}` : ''}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => setShowAppointmentForm((v) => !v)}
            className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]"
          >
            {showAppointmentForm ? 'Cerrar' : order.appointmentStatus === 'confirmed' ? 'Reprogramar cita' : 'Programar cita'}
          </button>
        </div>
        {appointmentSuccess && <p role="status" className="mt-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">{appointmentSuccess}</p>}
        {showAppointmentForm && (
          <form onSubmit={saveAppointment} className="mt-3 space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Estado de la cita">
              <button type="button" onClick={() => setAppointmentStatus('confirmed')} aria-pressed={appointmentStatus === 'confirmed'} className={`rounded-xl border px-3 py-1.5 text-xs font-bold ${appointmentStatus === 'confirmed' ? 'border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'}`}>Cita confirmada</button>
              <button type="button" onClick={() => setAppointmentStatus('pending_confirmation')} aria-pressed={appointmentStatus === 'pending_confirmation'} className={`rounded-xl border px-3 py-1.5 text-xs font-bold ${appointmentStatus === 'pending_confirmation' ? 'border-amber-500 bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'}`}>En espera de confirmación</button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="text-xs font-bold text-[var(--text-secondary)]">
                Fecha {appointmentStatus === 'pending_confirmation' ? '(opcional)' : ''}
                <input type="date" required={appointmentStatus === 'confirmed'} value={appointmentDate} onChange={(e) => setAppointmentDate(e.target.value)} className="mt-1 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-2 text-sm font-normal text-[var(--text-primary)]" />
              </label>
              <label className="text-xs font-bold text-[var(--text-secondary)]">
                Hora estimada ET {appointmentStatus === 'pending_confirmation' ? '(opcional)' : ''}
                <input type="time" required={appointmentStatus === 'confirmed'} value={appointmentTime} onChange={(e) => setAppointmentTime(e.target.value)} className="mt-1 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-2 text-sm font-normal text-[var(--text-primary)]" />
              </label>
            </div>
            <label className="block text-xs font-bold text-[var(--text-secondary)]">
              Motivo del cambio {order.appointmentStatus === 'confirmed' ? '(obligatorio al reprogramar)' : '(opcional)'}
              <input type="text" value={appointmentReason} onChange={(e) => setAppointmentReason(e.target.value)} placeholder="Ej.: el cliente solicitó otra fecha" className="mt-1 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2.5 py-2 text-sm font-normal text-[var(--text-primary)]" />
            </label>
            {appointmentError && <p role="alert" className="rounded-xl border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">{appointmentError}</p>}
            <div className="flex justify-end">
              <button type="submit" disabled={appointmentSaving} className="rounded-xl bg-[var(--brand-solid)] px-4 py-2 text-xs font-bold text-white hover:opacity-90 disabled:opacity-60">
                {appointmentSaving ? 'Guardando…' : 'Guardar cita'}
              </button>
            </div>
          </form>
        )}
      </div>

      {order.customerPhone && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
          <p className="text-[11px] font-mono font-bold uppercase tracking-wider text-[var(--text-muted)]">Plantilla de contacto</p>
          <p className="mt-1.5 rounded-xl bg-[var(--bg-surface)] p-3 text-xs leading-relaxed text-[var(--text-secondary)]">{templateText}</p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            <button type="button" onClick={copyTemplate} className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]">
              {copiedTemplate ? 'Plantilla copiada' : 'Copiar plantilla'}
            </button>
            <a
              href={`https://wa.me/${digitsOnly(order.customerPhone)}?text=${encodeURIComponent(templateText)}`}
              target="_blank"
              rel="noreferrer"
              className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20"
            >
              Abrir WhatsApp
            </a>
            <a
              href={`sms:${order.customerPhone}?&body=${encodeURIComponent(templateText)}`}
              className="rounded-xl border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]"
            >
              Abrir SMS
            </a>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-black text-[var(--text-heading)]">Registrar conversación</h3>
          <span className="text-[11px] text-[var(--text-muted)]">
            {pbxEvents.length > 0 ? `${pbxEvents.length} llamada(s) PBX · ${missedCalls} no contestada(s)` : 'Sin llamadas PBX registradas'}
          </span>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Canal de contacto">
          {CHANNEL_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => setChannel(option.value)}
              aria-pressed={channel === option.value}
              className={`rounded-xl border px-3 py-1.5 text-xs font-bold transition ${
                channel === option.value
                  ? 'border-cyan-500 bg-cyan-500/15 text-cyan-700 dark:text-cyan-300'
                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <label className="block text-xs font-bold text-[var(--text-secondary)]" htmlFor={`conversation-note-${orderId}`}>
          Resumen de lo conversado
          <textarea
            id={`conversation-note-${orderId}`}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            rows={compact ? 3 : 4}
            maxLength={3000}
            placeholder="Ej.: El cliente confirma que recogerá la pieza mañana a las 10:00 a. m. Se le informó el saldo pendiente."
            className="mt-1.5 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-sm font-normal text-[var(--text-primary)] outline-none focus:border-cyan-500"
          />
        </label>
        <p className="text-[11px] text-[var(--text-muted)]">Se guarda con tu nombre, fecha y hora. No requiere audio ni capturas.</p>
        {data.canEditPromise && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
            <span className="text-xs font-bold text-[var(--text-secondary)]">¿Se acordó una nueva fecha de entrega?</span>
            <button
              type="button"
              onClick={() => setShowPromiseForm((v) => !v)}
              aria-expanded={showPromiseForm}
              className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-card)]"
            >
              {showPromiseForm ? 'Ocultar' : 'Ajustar fecha prometida'}
            </button>
          </div>
        )}
        {showPromiseForm && data.canEditPromise && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="text-xs font-bold text-[var(--text-secondary)]">
              Desde
              <input type="date" value={promiseFrom} onChange={(e) => setPromiseFrom(e.target.value)} className="mt-1 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-sm font-normal text-[var(--text-primary)]" />
            </label>
            <label className="text-xs font-bold text-[var(--text-secondary)]">
              Hasta
              <input type="date" value={promiseTo} onChange={(e) => setPromiseTo(e.target.value)} className="mt-1 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-sm font-normal text-[var(--text-primary)]" />
            </label>
            <label className="text-xs font-bold text-[var(--text-secondary)]">
              Motivo
              <input type="text" value={promiseNote} onChange={(e) => setPromiseNote(e.target.value)} placeholder="Ej.: pieza en subasta" className="mt-1 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-sm font-normal text-[var(--text-primary)]" />
            </label>
          </div>
        )}
        {formError && <p role="alert" className="rounded-xl border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">{formError}</p>}
        {success && <p role="status" className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">{success}</p>}
        <div className="flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="rounded-xl bg-[var(--brand-solid)] px-4 py-2 text-xs font-bold text-white hover:opacity-90 disabled:opacity-60"
          >
            {saving ? 'Guardando…' : 'Guardar conversación'}
          </button>
        </div>
      </form>

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-black text-[var(--text-heading)]">Historial de la orden</h3>
          <span className="text-[11px] text-[var(--text-muted)]">{data.events.length} evento(s)</span>
        </div>
        {data.events.length === 0 ? (
          <p className="mt-3 rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-sm text-[var(--text-secondary)]">
            Aún no hay llamadas, mensajes ni seguimientos registrados para esta orden.
          </p>
        ) : (
          <ol className="mt-3 space-y-2">
            {data.events.map((ev) => {
              const meta = TYPE_META[ev.type] || { icon: 'history', label: 'Evento' };
              return (
                <li key={ev.id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-cyan-600 dark:text-cyan-400">{meta.icon}</span>
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-[var(--text-heading)]">
                          {ev.title}
                          <span className="ml-2 rounded-md border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] font-mono text-[var(--text-muted)]">{meta.label}</span>
                        </p>
                        <p className="mt-1 whitespace-pre-wrap text-xs text-[var(--text-secondary)]">{ev.summary || 'Sin detalle.'}</p>
                      </div>
                    </div>
                    <div className="text-right text-[10.5px] font-mono text-[var(--text-muted)] shrink-0">
                      <p>{ev.author}</p>
                      <p>{formatStamp(ev.timestamp)}</p>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
};
