import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Order, RefundRequest } from '../types';
import { apiFetch } from '../services/apiFetch';
import { RefundRequestView } from './RefundRequestView';
import { OrderAftersalesPanel } from './OrderAftersales';
import { FlowDialog } from './FlowDialog';

interface RefundsViewProps {
  orders: Order[];
  userRole?: string;
  onSelectOrder?: (orderId: string) => void;
}

const fieldClass =
  'rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] px-3.5 py-2 text-xs sm:text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand)] transition-colors';
const buttonClass =
  'cyber-btn-secondary rounded-xl px-3.5 py-2 text-xs font-bold disabled:opacity-50 cursor-pointer transition-all';

const STAGE_BADGES: Record<string, { label: string; cls: string }> = {
  requested: { label: '1. Solicitado', cls: 'bg-[var(--state-urgency-tint)] border-[var(--state-urgency-border)] text-[var(--state-urgency-text)]' },
  pending: { label: 'Pendiente de revisión', cls: 'bg-[var(--state-urgency-tint)] border-[var(--state-urgency-border)] text-[var(--state-urgency-text)]' },
  review: { label: '2. En revisión', cls: 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand)]' },
  approved: { label: '3. Aprobado · Listo para devolver', cls: 'bg-[var(--bg-card-subtle)] border-[var(--positive)] text-[var(--positive)]' },
  completed: { label: '4. Dinero devuelto', cls: 'bg-[var(--bg-card-subtle)] border-[var(--positive)] text-[var(--positive)]' },
  rejected: { label: 'Rechazado', cls: 'bg-[var(--bg-card-subtle)] border-[var(--state-destructive)] text-[var(--state-destructive)]' },
  cancelled: { label: 'Cancelado', cls: 'bg-[var(--bg-card-subtle)] border-[var(--border-color)] text-[var(--text-secondary)]' },
};

const refundNextResponsible = (refund: RefundRequest): string => {
  const stage = refund.reviewStage || refund.status;
  if (refund.status === 'completed') return 'Cerrado · devolución registrada';
  if (refund.status === 'cancelled' || stage === 'rejected') return 'Cerrado · sin acción pendiente';
  if (stage === 'approved') return 'Administración · registrar dinero devuelto';
  if (stage === 'review') return 'Administración · aprobar importe';
  return 'Administración · revisión inicial';
};

const refundRequestedBy = (refund: RefundRequest): string =>
  refund.requestedByName || refund.advisorName || 'Sin registrar';

const refundStatusNotice = (refund: RefundRequest): string => {
  const stage = refund.reviewStage || refund.status;
  if (refund.status !== 'pending') return '';
  if (stage === 'review') return 'En revisión por administración';
  if (stage === 'approved') return 'Aprobada por administración; falta registrar la devolución del dinero';
  return 'Solicitud enviada, esperando revisión de administración';
};

const refundStamp = (value?: string): string => {
  if (!value) return 'Fecha no registrada';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Fecha no registrada';
  return new Intl.DateTimeFormat('es-VE', {
    timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short',
  }).format(date);
};

export const RefundsView: React.FC<RefundsViewProps> = ({ orders, userRole = 'operador', onSelectOrder }) => {
  const [refunds, setRefunds] = useState<RefundRequest[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [creating, setCreating] = useState(false);
  const [managingId, setManagingId] = useState('');
  const [selectedOrderId, setSelectedOrderId] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const generation = useRef(0);
  const [scopeFilter, setScopeFilter] = useState<'all' | 'purchase' | 'core'>('all');
  const [advisorFilter, setAdvisorFilter] = useState('all');
  const [view, setView] = useState<'board' | 'list'>(() => {
    try {
      const saved = typeof window !== 'undefined' ? window.localStorage.getItem('radar.refunds.view') : null;
      return saved === 'list' ? 'list' : 'board';
    } catch {
      return 'board';
    }
  });

  const changeView = (next: 'board' | 'list') => {
    setView(next);
    if (next === 'board') setStatus('all');
    try {
      window.localStorage.setItem('radar.refunds.view', next);
    } catch {
      // optional
    }
  };

  const load = useCallback(async () => {
    const requestId = ++generation.current;
    try {
      const response = await apiFetch('/refunds');
      if (!response.ok) throw new Error('No se pudieron cargar las solicitudes de reembolso.');
      const data = await response.json();
      if (requestId === generation.current) {
        setRefunds(data);
        setHasLoaded(true);
        setError('');
      }
    } catch (error) {
      if (requestId === generation.current)
        setError(error instanceof Error ? error.message : 'No se pudieron cargar los reembolsos.');
    }
  }, []);

  useEffect(() => {
    void load();
    const refresh = () => {
      void load();
    };
    window.addEventListener('radar:data-changed', refresh);
    return () => {
      generation.current++;
      window.removeEventListener('radar:data-changed', refresh);
    };
  }, [load, orders]);

  const filtered = useMemo(
    () =>
      refunds.filter((refund) => {
        const matchesStatus = status === 'all' || refund.status === status;
        const isCore = refund.refundScope === 'core';
        const matchesScope =
          scopeFilter === 'all' || (scopeFilter === 'core' ? isCore : !isCore);
        const matchesSearch = [
          refund.id,
          refund.orderCode,
          refund.customerName,
          refund.vehicle,
          refund.part,
          refund.reason,
        ]
          .join(' ')
          .toLowerCase()
          .includes(search.toLowerCase());
        const matchesAdvisor = advisorFilter === 'all' || refundRequestedBy(refund) === advisorFilter;
        return matchesStatus && matchesScope && matchesSearch && matchesAdvisor;
      }),
    [refunds, search, status, scopeFilter, advisorFilter]
  );

  const advisorOptions = useMemo(
    () => [...new Set<string>(refunds.map(refundRequestedBy).filter((name) => name && name !== 'Sin registrar'))].sort((a, b) => a.localeCompare(b)),
    [refunds]
  );

  const stats = useMemo(() => {
    const pendingList = refunds.filter((r) => r.status === 'pending');
    const requestedList = pendingList.filter((r) => !r.reviewStage || r.reviewStage === 'requested' || r.reviewStage === 'pending');
    const inReviewList = pendingList.filter((r) => r.reviewStage === 'review' || r.reviewStage === 'approved');
    const completedList = refunds.filter((r) => r.status === 'completed');
    const requestedAmount = requestedList.reduce((acc, r) => acc + Number(r.amount || 0), 0);
    const inReviewAmount = inReviewList.reduce((acc, r) => acc + Number(r.amount || 0), 0);
    const completedAmount = completedList.reduce((acc, r) => acc + Number(r.amount || 0), 0);
    return {
      totalCount: refunds.length,
      requestedCount: requestedList.length,
      requestedAmount,
      inReviewCount: inReviewList.length,
      inReviewAmount,
      completedCount: completedList.length,
      completedAmount,
    };
  }, [refunds]);

  const legacyOrders = useMemo(
    () =>
      orders.filter(
        (order) =>
          order.status === 'reembolsado' &&
          !refunds.some((refund) => String(refund.orderId) === String(order.id) || refund.orderCode === order.code)
      ),
    [orders, refunds]
  );

  const selectedOrder = orders.find((order) => String(order.id) === selectedOrderId);
  const managingOrder = orders.find((order) => String(order.id) === managingId);

  if (managingOrder) {
    return (
      <FlowDialog
        open
        onClose={() => setManagingId('')}
        labelledBy="refund-manage-title"
        icon="currency_exchange"
        title="Gestión de reembolso"
        badge={
          <span className="rounded-lg border border-[var(--brand)] bg-[var(--brand-soft)] px-2.5 py-0.5 font-mono text-xs font-bold text-[var(--brand)]">
            #{managingOrder.code}
          </span>
        }
        subtitle={`${managingOrder.customer?.name || ''} · ${managingOrder.vehicle?.make || ''} ${managingOrder.vehicle?.model || ''}`.trim()}
        isBlocked={() => Boolean(document.querySelector('[role="dialog"][aria-modal="true"]:not([data-flow-dialog])'))}
      >
        <OrderAftersalesPanel order={managingOrder} />
      </FlowDialog>
    );
  }

  return (
    <div className="radar-view horizon-view space-y-5 pb-10 text-[var(--text-primary)]">
      {/* Header */}
      <header className="horizon-view-header flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="w-11 h-11 rounded-2xl bg-[var(--brand-soft)] border border-[var(--border-color)] text-[var(--brand)] flex items-center justify-center shrink-0">
            <span aria-hidden="true" className="material-symbols-outlined text-[24px]">currency_exchange</span>
          </span>
          <div>
            <h1 className="text-xl sm:text-2xl font-black text-[var(--text-primary)]">Reembolsos</h1>
            <p className="text-xs sm:text-sm text-[var(--text-secondary)]">
              Solicitudes de devolución de compra, depósitos de Core y pagos registrados
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] p-0.5">
            <button
              type="button"
              onClick={() => changeView('board')}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-bold transition-colors cursor-pointer ${
                view === 'board'
                  ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[15px]">view_kanban</span>
              <span>Tablero</span>
            </button>
            <button
              type="button"
              onClick={() => changeView('list')}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-bold transition-colors cursor-pointer ${
                view === 'list'
                  ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span aria-hidden="true" className="material-symbols-outlined text-[15px]">view_list</span>
              <span>Lista</span>
            </button>
          </div>
          <button
            type="button"
            className="horizon-primary rounded-xl px-4 py-2 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
            onClick={() => setCreating(true)}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">add_circle</span>
            <span>Nueva solicitud</span>
          </button>
        </div>
      </header>

      {error && (
        <p role="alert" className="rounded-xl border border-[var(--danger)] bg-[var(--bg-card-subtle)] p-3 text-xs sm:text-sm font-semibold text-[var(--danger)]">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="rounded-xl border border-[var(--positive)] bg-[var(--bg-card-subtle)] p-3 text-xs sm:text-sm font-semibold text-[var(--positive)]">
          {message}
        </p>
      )}

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="horizon-view-card p-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <span className="text-xs text-[var(--text-secondary)] block truncate">Solicitados</span>
            <strong className="text-lg sm:text-xl font-black text-[var(--state-urgency-text)] tabular-nums">
              {stats.requestedCount} · ${stats.requestedAmount.toFixed(0)}
            </strong>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[var(--state-urgency-tint)] border border-[var(--state-urgency-border)] text-[var(--state-urgency-text)] flex items-center justify-center shrink-0">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">hourglass_top</span>
          </span>
        </div>

        <div className="horizon-view-card p-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <span className="text-xs text-[var(--text-secondary)] block truncate">En revisión / Aprob.</span>
            <strong className="text-lg sm:text-xl font-black text-[var(--brand)] tabular-nums">
              {stats.inReviewCount} · ${stats.inReviewAmount.toFixed(0)}
            </strong>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[var(--brand-soft)] border border-[var(--brand)] text-[var(--brand)] flex items-center justify-center shrink-0">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">rate_review</span>
          </span>
        </div>

        <div className="horizon-view-card p-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <span className="text-xs text-[var(--text-secondary)] block truncate">Completados</span>
            <strong className="text-lg sm:text-xl font-black text-[var(--positive)] tabular-nums">
              {stats.completedCount} · ${stats.completedAmount.toFixed(0)}
            </strong>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[var(--bg-card-subtle)] border border-[var(--positive)] text-[var(--positive)] flex items-center justify-center shrink-0">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">paid</span>
          </span>
        </div>

        <div className="horizon-view-card p-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <span className="text-xs text-[var(--text-secondary)] block truncate">Total registrados</span>
            <strong className="text-lg sm:text-xl font-black text-[var(--text-primary)] tabular-nums">
              {stats.totalCount}
            </strong>
          </div>
          <span className="w-10 h-10 rounded-xl bg-[var(--brand-soft)] border border-[var(--border-color)] text-[var(--brand)] flex items-center justify-center shrink-0">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">receipt_long</span>
          </span>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="horizon-view-toolbar horizon-view-card p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <input
            className={`${fieldClass} flex-1 min-w-[240px]`}
            aria-label="Buscar reembolsos"
            placeholder="Buscar por orden, cliente, pieza o motivo..."
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <select
            className={fieldClass}
            aria-label="Estado del reembolso"
            value={status}
            onChange={(event) => setStatus(event.target.value)}
          >
            <option value="all">Estado: todos</option>
            <option value="pending">Pendientes</option>
            <option value="completed">Completados</option>
            <option value="cancelled">Cancelados</option>
          </select>
          <select
            className={fieldClass}
            aria-label="Asesor solicitante"
            value={advisorFilter}
            onChange={(event) => setAdvisorFilter(event.target.value)}
          >
            <option value="all">Asesor: todos</option>
            {advisorOptions.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: 'Tipo: Todos' },
                { id: 'purchase', label: '🛒 Compra' },
                { id: 'core', label: '⚙️ Depósito Core' },
              ] as const
            ).map((sc) => (
              <button
                key={sc.id}
                type="button"
                onClick={() => setScopeFilter(sc.id)}
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                  scopeFilter === sc.id
                    ? 'bg-[var(--bg-card-subtle)] border-[var(--positive)] text-[var(--positive)]'
                    : 'bg-[var(--bg-card-subtle)] border-[var(--border-color)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {sc.label}
              </button>
            ))}
          </div>
        </div>

        {/* 1-Click Status Filter Pills (List Mode) */}
        {view === 'list' && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-color)]">
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { id: 'all', label: 'Todos los estados' },
                { id: 'pending', label: '⏳ Pendientes' },
                { id: 'completed', label: '✅ Completados' },
                { id: 'cancelled', label: '🚫 Cancelados' },
              ].map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setStatus(pill.id)}
                  className={`rounded-lg border px-2.5 py-1 text-xs font-bold transition-all cursor-pointer ${
                    status === pill.id
                      ? 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand)] shadow-sm'
                      : 'bg-[var(--bg-card-subtle)] border-[var(--border-color)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>
            <span className="text-[11px] font-semibold text-[var(--text-secondary)] tabular-nums">
              {filtered.length} de {refunds.length}
            </span>
          </div>
        )}
      </div>

      {/* Refund Board or Cards List */}
      {view === 'board' ? (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
          {[
            {
              id: 'requested',
              label: 'Solicitados',
              icon: 'pending_actions',
              match: (r: RefundRequest) =>
                r.status === 'pending' && (!r.reviewStage || r.reviewStage === 'requested' || r.reviewStage === 'pending'),
            },
            {
              id: 'in_review',
              label: 'En revisión / Aprobados',
              icon: 'rate_review',
              match: (r: RefundRequest) =>
                r.status === 'pending' && (r.reviewStage === 'review' || r.reviewStage === 'approved'),
            },
            {
              id: 'closed',
              label: 'Completados / Cerrados',
              icon: 'task_alt',
              match: (r: RefundRequest) => r.status !== 'pending',
            },
          ].map((column) => {
            const items = filtered.filter(column.match);
            return (
              <section
                key={column.id}
                className="flex min-h-[220px] flex-col rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)]"
              >
                <header className="flex items-center justify-between gap-2 border-b border-[var(--border-color)] px-3.5 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <span aria-hidden="true" className="material-symbols-outlined text-[17px] text-[var(--brand)]">{column.icon}</span>
                    <h2 className="truncate text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)]">{column.label}</h2>
                    <span className="rounded-full border border-[var(--border-color)] bg-[var(--bg-card)] px-1.5 py-0.5 text-[10.5px] font-bold tabular-nums text-[var(--text-primary)]">
                      {items.length}
                    </span>
                  </div>
                </header>
                <div className="flex flex-1 flex-col gap-2 p-2.5">
                  {items.map((refund) => {
                    const isCore = refund.refundScope === 'core';
                    const stageKey = refund.reviewStage || refund.status;
                    const badge = STAGE_BADGES[stageKey] || {
                      label: stageKey,
                      cls: 'bg-[var(--bg-card-subtle)] border-[var(--border-color)] text-[var(--text-secondary)]',
                    };
                    return (
                      <article
                        key={refund.id}
                        className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-3 space-y-2 shadow-sm hover:border-[var(--brand)]/60 transition-colors"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <strong className="font-mono text-xs font-black text-[var(--brand)]">
                                {refund.id} · {refund.orderCode}
                              </strong>
                              <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                                isCore
                                  ? 'bg-purple-500/15 border-purple-500/35 text-purple-400'
                                  : 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand)]'
                              }`}>
                                {isCore ? 'Core' : 'Compra'}
                              </span>
                            </div>
                            <p className="mt-1 text-xs font-bold text-[var(--text-primary)] truncate">
                              {refund.customerName}
                            </p>
                            <p className="text-[11px] text-[var(--text-secondary)] truncate">
                              {refund.vehicle} · {refund.part}
                            </p>
                          </div>
                          <span className="font-mono text-sm font-black text-[var(--text-primary)] tabular-nums shrink-0">
                            ${Number(refund.amount).toFixed(2)}
                          </span>
                        </div>

                        <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2">
                          {refund.reason}
                        </p>

                        {refundStatusNotice(refund) && (
                          <p className="rounded-lg border border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] px-2 py-1.5 text-[10.5px] font-bold text-[var(--state-urgency-text)]">
                            {refundStatusNotice(refund)}
                          </p>
                        )}
                        <div className="space-y-0.5 text-[10.5px] text-[var(--text-secondary)]">
                          <p>Solicitó: <strong className="text-[var(--text-primary)]">{refundRequestedBy(refund)}</strong> · {refundStamp(refund.createdAt)}</p>
                          <p>Siguiente responsable: <strong className="text-[var(--text-primary)]">{refundNextResponsible(refund)}</strong></p>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-[var(--border-color)]">
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${badge.cls}`}>
                            {badge.label}
                          </span>
                          <div className="flex items-center gap-1.5">
                            {onSelectOrder && (
                              <button
                                type="button"
                                className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-card-subtle)] px-2 py-1 text-[10.5px] font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                                onClick={() => onSelectOrder(String(refund.orderId))}
                              >
                                Ver orden
                              </button>
                            )}
                            {userRole === 'admin' && refund.status === 'pending' && (
                              <button
                                type="button"
                                className="horizon-primary rounded-lg px-2.5 py-1 text-[10.5px] font-bold cursor-pointer"
                                onClick={() => setManagingId(String(refund.orderId))}
                              >
                                Gestionar revisión, aprobación y devolución
                              </button>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                  {!items.length && (
                    <p className="px-2 py-10 text-center text-[11px] text-[var(--text-secondary)]">
                      Sin solicitudes en esta etapa.
                    </p>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      ) : (
      <div className="space-y-3">
        {filtered.map((refund) => {
          const isCore = refund.refundScope === 'core';
          const stageKey = refund.reviewStage || refund.status;
          const badge = STAGE_BADGES[stageKey] || {
            label: stageKey,
            cls: 'bg-[var(--bg-card-subtle)] border-[var(--border-color)] text-[var(--text-secondary)]',
          };

          return (
            <article
              key={refund.id}
              className="horizon-view-card rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card)] p-4 sm:p-5 space-y-3.5 shadow-sm"
            >
              {/* Card Header */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--border-color)]">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="font-mono text-sm font-black text-[var(--brand)]">
                    {refund.id} · {refund.orderCode} · {isCore ? 'Core' : 'Compra'}
                  </strong>
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${
                      isCore
                        ? 'bg-purple-500/15 border-purple-500/35 text-purple-400'
                        : 'bg-[var(--brand-soft)] border-[var(--brand)] text-[var(--brand)]'
                    }`}
                  >
                    {isCore ? '⚙️ Depósito de Core' : '🛒 Reembolso de Compra'}
                  </span>
                  <span className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${badge.cls}`}>
                    {badge.label}
                  </span>
                </div>

                <span className="text-lg sm:text-xl font-black font-mono text-[var(--text-primary)] tabular-nums">
                  ${Number(refund.amount).toFixed(2)}
                </span>
              </div>

              {refundStatusNotice(refund) && (
                <div className="rounded-xl border border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] p-3 text-xs text-[var(--state-urgency-text)] space-y-1">
                  <p className="font-black">{refundStatusNotice(refund)}</p>
                  <p>
                    Fecha: <strong>{refundStamp(refund.createdAt)}</strong> · Monto: <strong>${Number(refund.amount).toFixed(2)}</strong>
                  </p>
                  <p>Motivo: {refund.reason}</p>
                  <p>Siguiente responsable: <strong>{refundNextResponsible(refund)}</strong></p>
                </div>
              )}

              {/* Details Grid */}
              <div className="grid gap-3 md:grid-cols-3 text-xs">
                <div className="rounded-xl bg-[var(--bg-card-subtle)] border border-[var(--border-color)] p-3 space-y-1">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)] block">
                    Cliente y pieza
                  </span>
                  <strong className="font-bold text-[var(--text-primary)] block">
                    {refund.customerName}
                  </strong>
                  <p className="text-[var(--brand)] font-semibold">
                    {refund.vehicle} · {refund.part}
                  </p>
                </div>

                <div className="rounded-xl bg-[var(--bg-card-subtle)] border border-[var(--border-color)] p-3 space-y-1">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)] block">
                    Motivo registrado
                  </span>
                  <p className="text-[var(--text-primary)] leading-relaxed">{refund.reason}</p>
                  <p className="pt-1 text-[11px] text-[var(--text-secondary)]">
                    Solicitó: <strong className="text-[var(--text-primary)]">{refundRequestedBy(refund)}</strong> · {refundStamp(refund.createdAt)}
                  </p>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    Siguiente responsable: <strong className="text-[var(--text-primary)]">{refundNextResponsible(refund)}</strong>
                  </p>
                </div>

                <div className="rounded-xl bg-[var(--bg-card-subtle)] border border-[var(--border-color)] p-3 space-y-1">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-secondary)] block">
                    Método y referencia
                  </span>
                  <p className="font-semibold text-[var(--text-primary)]">
                    ${Number(refund.amount).toFixed(2)} · {refund.paymentMethod} · {refund.paymentDetails}
                  </p>
                </div>
              </div>

              {/* Actions */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap gap-2">
                  {onSelectOrder && (
                    <button
                      type="button"
                      className={buttonClass}
                      onClick={() => onSelectOrder(String(refund.orderId))}
                    >
                      Ver orden
                    </button>
                  )}
                </div>
                {userRole === 'admin' && refund.status === 'pending' && (
                  <button
                    type="button"
                    className="horizon-primary rounded-xl px-4 py-2 text-xs font-bold cursor-pointer"
                    onClick={() => setManagingId(String(refund.orderId))}
                  >
                    Gestionar revisión, aprobación y devolución
                  </button>
                )}
              </div>
            </article>
          );
        })}

        {!filtered.length && (
          <div className="horizon-view-card p-8 text-center text-sm text-[var(--text-secondary)]">
            No hay solicitudes para estos filtros.
          </div>
        )}
      </div>
      )}

      {/* Legacy Informative Accordion */}
      {hasLoaded && (status === 'all' || status === 'completed') && legacyOrders.length > 0 && (
        <section className="rounded-2xl border border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] p-4 space-y-2.5">
          <div className="flex items-center gap-2">
            <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-[var(--state-urgency-text)]">inventory</span>
            <h2 className="font-bold text-sm text-[var(--state-urgency-text)]">Histórico legado — solo informativo</h2>
          </div>
          <p className="text-xs text-[var(--text-secondary)]">
            Órdenes reembolsadas sin solicitud registrada. No representan solicitudes ni permiten acciones de pago.
          </p>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 text-xs pt-1">
            {legacyOrders
              .filter((order) => `${order.code} ${order.customer.name}`.toLowerCase().includes(search.toLowerCase()))
              .map((order) => (
                <div
                  key={order.id}
                  className="rounded-xl bg-[var(--bg-card)] border border-[var(--border-color)] px-3 py-2 font-medium text-[var(--text-primary)]"
                >
                  {order.code} · {order.customer.name} · Reembolsado (legado)
                </div>
              ))}
          </div>
        </section>
      )}

      <FlowDialog
        open={creating}
        onClose={() => {
          setCreating(false);
          setSelectedOrderId('');
        }}
        labelledBy="refund-request-title"
        icon={selectedOrder ? 'currency_exchange' : 'add_card'}
        title={selectedOrder ? 'Solicitud de reembolso' : 'Nueva solicitud de reembolso'}
        badge={
          selectedOrder ? (
            <span className="rounded-lg border border-[var(--brand)] bg-[var(--brand-soft)] px-2.5 py-0.5 font-mono text-xs font-bold text-[var(--brand)]">
              #{selectedOrder.code}
            </span>
          ) : null
        }
        subtitle={
          selectedOrder
            ? `${selectedOrder.customer?.name || ''} · ${selectedOrder.vehicle?.make || ''} ${selectedOrder.vehicle?.model || ''}`.trim()
            : 'Elige la orden y se abrirá su panel de posventa con el saldo cobrado disponible.'
        }
        isBlocked={() => Boolean(document.querySelector('[role="dialog"][aria-modal="true"]:not([data-flow-dialog])'))}
        headerActions={
          selectedOrder ? (
            <button
              type="button"
              onClick={() => setSelectedOrderId('')}
              className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] transition-colors hover:border-[var(--brand)] hover:text-[var(--brand)] cursor-pointer"
            >
              Cambiar orden
            </button>
          ) : null
        }
      >
        {selectedOrder ? (
          <RefundRequestView
            key={selectedOrder.id}
            embedded
            order={selectedOrder}
            onBack={() => setSelectedOrderId('')}
            onSuccess={(message) => {
              setMessage(message);
              setCreating(false);
              setSelectedOrderId('');
            }}
          />
        ) : (
          <div className="space-y-3">
            <label className="block text-xs font-semibold text-[var(--text-secondary)]">
              Orden a reembolsar
              <select
                className={`${fieldClass} mt-1 w-full`}
                aria-label="Orden a reembolsar"
                value={selectedOrderId}
                onChange={(event) => setSelectedOrderId(event.target.value)}
              >
                <option value="">Selecciona una orden</option>
                {orders
                  .filter((order) => !['reembolsado', 'solicitud_reembolso'].includes(order.status))
                  .map((order) => (
                    <option key={order.id} value={order.id}>
                      {order.code} · {order.customer.name}
                    </option>
                  ))}
              </select>
            </label>
            <p className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] p-3 text-xs text-[var(--text-secondary)]">
              Al elegir la orden se habilita el panel de posventa con su saldo cobrado disponible para
              devolución.
            </p>
          </div>
        )}
      </FlowDialog>
    </div>
  );
};
