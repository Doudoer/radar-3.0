import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PrefillOrderData, WebRequestCounts, WebRequestRecord, WebRequestStatus } from '../types';
import { apiFetch } from '../services/apiFetch';

interface WebRequestsViewProps {
  userRole?: string;
  onConvertToOrder: (request: WebRequestRecord, prefill: PrefillOrderData) => void;
  onSelectOrder?: (orderId: string) => void;
}

const STATUS_META: Record<WebRequestStatus, { label: string; cls: string }> = {
  nueva: { label: 'Nueva', cls: 'bg-[var(--state-urgency-tint)] border-[var(--state-urgency-border)] text-[var(--state-urgency-text)]' },
  contactada: { label: 'Contactada', cls: 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand)]' },
  cotizada: { label: 'Cotizada', cls: 'bg-[var(--bg-card-subtle)] border-[var(--brand)] text-[var(--brand)]' },
  convertida: { label: 'Convertida', cls: 'bg-[var(--bg-card-subtle)] border-[var(--positive)] text-[var(--positive)]' },
  cerrada: { label: 'Cerrada', cls: 'bg-[var(--bg-card-subtle)] border-[var(--border-color)] text-[var(--text-secondary)]' },
};

const TYPE_LABEL: Record<WebRequestRecord['type'], string> = {
  part_lookup: 'Búsqueda de pieza',
  cart_reservation: 'Reserva de carrito',
  yard_pull: 'Extracción de patio',
};

const FULFILLMENT_LABEL: Record<string, string> = {
  will_call: 'Will-call (patio)',
  freight: 'Flete en tarima',
  parcel: 'Paquetería',
};

const emptyCounts: WebRequestCounts = { nueva: 0, contactada: 0, cotizada: 0, convertida: 0, cerrada: 0, total: 0 };

const formatDate = (iso: string) => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('es-MX', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true }).format(date);
};

const buildPrefill = (request: WebRequestRecord): PrefillOrderData => {
  const partLabel = request.part || request.items.map((item) => `${item.quantity}× ${item.name}`).join(', ');
  const notes = [
    `Solicitud web ${request.code}`,
    request.vehicle,
    request.vin ? `VIN ${request.vin}` : '',
    request.oem ? `OEM ${request.oem}` : '',
    request.donorInfo,
  ].filter(Boolean).join(' · ');
  return {
    customerName: request.customerName,
    customerPhone: request.customerPhone,
    customerEmail: request.customerEmail ?? undefined,
    customerAddress: request.shippingAddress ?? undefined,
    mainPart: partLabel || undefined,
    vin: request.vin ?? undefined,
    warrantyDays: 60,
    notes: notes || undefined,
  };
};

const fieldClass =
  'rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] px-3.5 py-2 text-xs sm:text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand)] transition-colors';
const buttonClass =
  'cyber-btn-secondary rounded-xl px-3.5 py-2 text-xs font-bold disabled:opacity-50 cursor-pointer transition-all';

export const WebRequestsView: React.FC<WebRequestsViewProps> = ({ userRole = 'operador', onConvertToOrder, onSelectOrder }) => {
  const [requests, setRequests] = useState<WebRequestRecord[]>([]);
  const [counts, setCounts] = useState<WebRequestCounts>(emptyCounts);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [statusFilter, setStatusFilter] = useState<WebRequestStatus | 'all'>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [notesDraft, setNotesDraft] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const generation = useRef(0);
  const canManage = ['admin', 'operator', 'dispatcher', 'rct', 'marketing'].includes(userRole);

  const selected = useMemo(
    () => requests.find((request) => request.id === selectedId) ?? requests[0] ?? null,
    [requests, selectedId],
  );

  useEffect(() => {
    setNotesDraft(selected?.adminNotes ?? '');
  }, [selected?.id, selected?.adminNotes]);

  const filterRef = useRef({ status: statusFilter, query: search });
  filterRef.current = { status: statusFilter, query: search };

  const load = useCallback(async (options?: { silent?: boolean }) => {
    if (!canManage) return;
    const requestId = ++generation.current;
    const { status, query } = filterRef.current;
    if (options?.silent) setRefreshing(true);
    try {
      const params = new URLSearchParams({ limit: '100', status });
      if (query.trim()) params.set('q', query.trim());
      const response = await apiFetch(`/web-requests?${params.toString()}`);
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.message || 'No se pudieron cargar las solicitudes web.');
      }
      const data = await response.json() as { requests: WebRequestRecord[]; counts: WebRequestCounts };
      if (requestId !== generation.current) return;
      setRequests(data.requests ?? []);
      setCounts(data.counts ?? emptyCounts);
      setSelectedId((current) => (data.requests ?? []).some((request) => request.id === current)
        ? current
        : data.requests?.[0]?.id ?? null);
      setHasLoaded(true);
      setError('');
    } catch (loadError) {
      if (requestId !== generation.current) return;
      setError(loadError instanceof Error ? loadError.message : 'No se pudieron cargar las solicitudes web.');
    } finally {
      if (requestId === generation.current) setRefreshing(false);
    }
  }, [canManage]);

  // Recarga con retardo corto al cambiar filtro o búsqueda.
  useEffect(() => {
    const timeout = setTimeout(() => { void load(); }, 250);
    return () => clearTimeout(timeout);
  }, [statusFilter, search, load]);

  useEffect(() => {
    const refresh = () => { void load({ silent: true }); };
    window.addEventListener('radar:data-changed', refresh);
    window.addEventListener('radar:web-requests-changed', refresh);
    return () => {
      generation.current++;
      window.removeEventListener('radar:data-changed', refresh);
      window.removeEventListener('radar:web-requests-changed', refresh);
    };
  }, [load]);

  const patch = async (request: WebRequestRecord, payload: Record<string, unknown>, successMessage: string) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const response = await apiFetch(`/web-requests/${request.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message || 'No se pudo actualizar la solicitud.');
      const updated = body as WebRequestRecord;
      setRequests((previous) => previous.map((entry) => (entry.id === updated.id ? updated : entry)));
      setCounts((previous) => {
        if (updated.status === request.status) return previous;
        return {
          ...previous,
          [request.status]: Math.max(0, previous[request.status] - 1),
          [updated.status]: previous[updated.status] + 1,
        };
      });
      setMessage(successMessage);
      window.dispatchEvent(new CustomEvent('radar:web-requests-changed'));
    } catch (patchError) {
      setError(patchError instanceof Error ? patchError.message : 'No se pudo actualizar la solicitud.');
    } finally {
      setBusy(false);
    }
  };

  const handleConvert = (request: WebRequestRecord) => {
    onConvertToOrder(request, buildPrefill(request));
  };

  const filters: { id: WebRequestStatus | 'all'; label: string; value: number }[] = [
    { id: 'all', label: 'Todas', value: counts.total },
    { id: 'nueva', label: 'Nuevas', value: counts.nueva },
    { id: 'contactada', label: 'Contactadas', value: counts.contactada },
    { id: 'cotizada', label: 'Cotizadas', value: counts.cotizada },
    { id: 'convertida', label: 'Convertidas', value: counts.convertida },
    { id: 'cerrada', label: 'Cerradas', value: counts.cerrada },
  ];

  if (!canManage) {
    return (
      <div className="horizon-card p-8 text-center text-sm text-[var(--text-secondary)]">
        Esta bandeja está disponible para el equipo de ventas y administración.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <header className="horizon-card p-4 sm:p-5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <span aria-hidden="true" className="material-symbols-outlined text-[22px] text-[var(--brand)]">support_agent</span>
            <h1 className="text-lg sm:text-xl font-black text-[var(--text-primary)]">Solicitudes web</h1>
          </div>
          <p className="mt-1 text-xs text-[var(--text-secondary)]">
            Cotizaciones, reservas del carrito y extracciones de patio recibidas desde el sitio público.
          </p>
        </div>
        <button
          type="button"
          onClick={() => { void load({ silent: true }); }}
          disabled={refreshing}
          className={buttonClass}
        >
          {refreshing ? 'Actualizando…' : 'Actualizar'}
        </button>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        {filters.map((filter) => (
          <button
            key={filter.id}
            type="button"
            onClick={() => { setStatusFilter(filter.id); }}
            aria-pressed={statusFilter === filter.id}
            className={`rounded-xl border px-3 py-1.5 text-xs font-bold transition-colors cursor-pointer ${
              statusFilter === filter.id
                ? 'border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]'
                : 'border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            {filter.label} · {filter.value}
          </button>
        ))}
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Código, cliente, teléfono, vehículo o pieza…"
          aria-label="Buscar solicitudes web"
          className={`${fieldClass} ml-auto w-full sm:w-72`}
        />
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-[var(--state-destructive)] bg-[var(--bg-card)] px-4 py-2.5 text-xs text-[var(--state-destructive)]">
          {error}
        </div>
      )}
      {message && (
        <div role="status" className="rounded-xl border border-[var(--positive)] bg-[var(--bg-card)] px-4 py-2.5 text-xs text-[var(--positive)]">
          {message}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="lg:col-span-5 space-y-2">
          {!hasLoaded && <div className="horizon-card p-6 text-xs text-[var(--text-secondary)]">Cargando solicitudes…</div>}
          {hasLoaded && requests.length === 0 && (
            <div className="horizon-card p-6 text-xs text-[var(--text-secondary)]">
              No hay solicitudes con este filtro. Cuando alguien envíe el formulario del sitio aparecerá aquí.
            </div>
          )}
          {requests.map((request) => {
            const active = selected?.id === request.id;
            return (
              <button
                key={request.id}
                type="button"
                onClick={() => setSelectedId(request.id)}
                className={`w-full text-left horizon-card p-3.5 transition-colors cursor-pointer border ${
                  active ? 'border-[var(--brand)]' : 'border-transparent hover:border-[var(--border-color)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-bold text-[var(--text-primary)]">{request.code || `#${request.id}`}</span>
                  <span className={`rounded-lg border px-2 py-0.5 text-[10px] font-bold ${STATUS_META[request.status].cls}`}>
                    {STATUS_META[request.status].label}
                  </span>
                </div>
                <p className="mt-1.5 text-sm font-semibold text-[var(--text-primary)] truncate">{request.customerName}</p>
                <p className="text-[11px] text-[var(--text-secondary)] truncate">
                  {request.customerPhone} · {TYPE_LABEL[request.type]}
                </p>
                <p className="mt-1 text-[11px] text-[var(--text-secondary)] truncate">
                  {request.vehicle || request.donorInfo || request.items.map((item) => item.name).join(', ') || request.part || '—'}
                </p>
                <p className="mt-1 font-mono text-[10px] text-[var(--text-secondary)]">{formatDate(request.createdAt)}</p>
              </button>
            );
          })}
        </div>

        <div className="lg:col-span-7">
          {selected ? (
            <article className="horizon-card p-4 sm:p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-mono text-xs text-[var(--text-secondary)]">{TYPE_LABEL[selected.type]} · {formatDate(selected.createdAt)}</p>
                  <h2 className="mt-1 font-mono text-lg font-black text-[var(--text-primary)]">{selected.code || `#${selected.id}`}</h2>
                </div>
                <div className="flex items-center gap-2">
                  <label htmlFor="web-request-status" className="sr-only">Estatus</label>
                  <select
                    id="web-request-status"
                    value={selected.status}
                    disabled={busy}
                    onChange={(event) => {
                      void patch(selected, { status: event.target.value }, `Estatus actualizado a ${STATUS_META[event.target.value as WebRequestStatus].label.toLowerCase()}.`);
                    }}
                    className={fieldClass}
                  >
                    {(Object.keys(STATUS_META) as WebRequestStatus[]).map((status) => (
                      <option key={status} value={status}>{STATUS_META[status].label}</option>
                    ))}
                  </select>
                </div>
              </div>

              <dl className="grid grid-cols-1 gap-x-6 gap-y-2.5 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">Cliente</dt>
                  <dd className="mt-0.5 font-semibold text-[var(--text-primary)]">{selected.customerName}</dd>
                </div>
                <div>
                  <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">Teléfono</dt>
                  <dd className="mt-0.5">
                    <a href={`tel:${selected.customerPhone.replace(/[^\d+]/g, '')}`} className="font-mono text-[var(--brand)] hover:underline">
                      {selected.customerPhone}
                    </a>
                  </dd>
                </div>
                {selected.customerEmail && (
                  <div>
                    <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">Correo</dt>
                    <dd className="mt-0.5 break-all text-[var(--text-primary)]">{selected.customerEmail}</dd>
                  </div>
                )}
                {selected.vehicle && (
                  <div>
                    <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">Vehículo</dt>
                    <dd className="mt-0.5 text-[var(--text-primary)]">{selected.vehicle}</dd>
                  </div>
                )}
                {selected.vin && (
                  <div>
                    <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">VIN</dt>
                    <dd className="mt-0.5 font-mono text-[var(--text-primary)]">{selected.vin}</dd>
                  </div>
                )}
                {selected.oem && (
                  <div>
                    <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">OEM / referencia</dt>
                    <dd className="mt-0.5 font-mono text-[var(--text-primary)]">{selected.oem}</dd>
                  </div>
                )}
                <div>
                  <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">Entrega</dt>
                  <dd className="mt-0.5 text-[var(--text-primary)]">
                    {selected.fulfillment ? FULFILLMENT_LABEL[selected.fulfillment] ?? selected.fulfillment : 'Por confirmar'}
                  </dd>
                </div>
                {selected.shippingAddress && (
                  <div className="sm:col-span-2">
                    <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">Dirección de envío</dt>
                    <dd className="mt-0.5 text-[var(--text-primary)]">{selected.shippingAddress}</dd>
                  </div>
                )}
                {selected.donorInfo && (
                  <div className="sm:col-span-2">
                    <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">Donante / fila</dt>
                    <dd className="mt-0.5 text-[var(--text-primary)]">{selected.donorInfo}</dd>
                  </div>
                )}
                {selected.part && (
                  <div className="sm:col-span-2">
                    <dt className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">Pieza solicitada</dt>
                    <dd className="mt-0.5 text-[var(--text-primary)]">{selected.part}</dd>
                  </div>
                )}
              </dl>

              {selected.items.length > 0 && (
                <div className="rounded-xl border border-[var(--border-color)]">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-[var(--border-color)] text-left text-[10px] uppercase tracking-wide text-[var(--text-secondary)]">
                        <th className="px-3 py-2 font-bold">Pieza</th>
                        <th className="px-3 py-2 font-bold">OEM</th>
                        <th className="px-3 py-2 text-right font-bold">Cant.</th>
                        <th className="px-3 py-2 text-right font-bold">Precio ref.</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selected.items.map((item, index) => (
                        <tr key={`${item.partId ?? item.name}-${index}`} className="border-b border-[var(--border-color)] last:border-0 text-[var(--text-primary)]">
                          <td className="px-3 py-2">{item.name}</td>
                          <td className="px-3 py-2 font-mono text-[var(--text-secondary)]">{item.oem ?? '—'}</td>
                          <td className="px-3 py-2 text-right font-mono">{item.quantity}</td>
                          <td className="px-3 py-2 text-right font-mono">
                            {typeof item.unitPrice === 'number' ? `$${item.unitPrice.toLocaleString('en-US', { minimumFractionDigits: 2 })}` : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {selected.message && (
                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">Mensaje del cliente</p>
                  <p className="mt-1 whitespace-pre-wrap text-sm text-[var(--text-primary)]">{selected.message}</p>
                </div>
              )}

              <div>
                <label htmlFor="web-request-notes" className="text-[11px] font-bold uppercase tracking-wide text-[var(--text-secondary)]">
                  Notas internas
                </label>
                <textarea
                  id="web-request-notes"
                  value={notesDraft}
                  onChange={(event) => setNotesDraft(event.target.value)}
                  rows={3}
                  placeholder="Llamadas realizadas, precio cotizado, pieza reservada…"
                  className={`${fieldClass} mt-1 w-full resize-y`}
                />
                <div className="mt-2 flex justify-end">
                  <button
                    type="button"
                    disabled={busy || notesDraft === (selected.adminNotes ?? '')}
                    onClick={() => { void patch(selected, { adminNotes: notesDraft }, 'Nota guardada.'); }}
                    className={buttonClass}
                  >
                    Guardar nota
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-color)] pt-4">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleConvert(selected)}
                  className="cyber-btn-primary rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-50 cursor-pointer"
                >
                  Crear orden desde solicitud
                </button>
                {selected.orderId && onSelectOrder && (
                  <button type="button" onClick={() => onSelectOrder(selected.orderId!)} className={buttonClass}>
                    Ver orden vinculada
                  </button>
                )}
                {selected.status !== 'cerrada' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => { void patch(selected, { status: 'cerrada' }, 'Solicitud cerrada.'); }}
                    className={buttonClass}
                  >
                    Cerrar solicitud
                  </button>
                )}
                {selected.orderId && (
                  <span className="ml-auto font-mono text-[11px] text-[var(--text-secondary)]">Orden: {selected.orderId}</span>
                )}
              </div>
            </article>
          ) : (
            <div className="horizon-card p-8 text-center text-sm text-[var(--text-secondary)]">
              Selecciona una solicitud para ver el detalle y darle seguimiento.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
