import React, { useCallback, useEffect, useRef, useState } from 'react';
import { WorkflowActionForm, WorkflowFilesGallery, workflowResponse, type WorkflowDetail } from './OrderWorkflowPanel';
import { isAllowedTodayTask, workflowTaskAssignee, type WorkflowTask } from '../utils/orderWorkflow';
import { formatYardReadyElapsed, yardReadyAgeMinutes } from '../utils/yardAlerts';
import { apiFetch } from '../services/apiFetch';
import type { Order, PendingFollowupItem } from '../types';

export interface WorkflowQueue {
  followupAdvisors?: { id: number; name: string }[];
  today: string;
  tasks: WorkflowTask[];
  operators: {
    userId: number | null;
    name: string;
    completed: number;
    onTime: number;
    attempts: number;
    overdue: number;
    escalated: number;
    blocked: number;
    unassigned: number;
    penaltyPoints?: number;
    overdueFollowups?: number;
  }[];
}

const FollowupAssignment: React.FC<{
  task: WorkflowTask;
  advisors: { id: number; name: string }[];
  onSaved: () => Promise<void>;
}> = ({ task, advisors, onSaved }) => {
  const [advisor, setAdvisor] = useState(task.order.followupUserId ? String(task.order.followupUserId) : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);

  const save = async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await workflowResponse<{ ok: boolean; version: number }>(
        await apiFetch(`/orders/${task.order.id}/workflow/assignee`, {
          method: 'POST',
          body: JSON.stringify({ version: task.order.version, advisorId: advisor ? Number(advisor) : null }),
        })
      );
      if (!result.ok || result.version !== task.order.version + 1) {
        throw new Error('Respuesta de asignación inválida; actualiza antes de reintentar.');
      }
      window.dispatchEvent(new Event('radar:data-changed'));
      await onSaved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo asignar el seguimiento.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl bg-[var(--bg-card-subtle)] border border-[var(--border-color)] p-3 space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-bold text-cyan-400">
        <span aria-hidden="true" className="material-symbols-outlined text-[15px]">manage_accounts</span>
        <span>Reasignación Post-Entrega (Supervisión)</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={advisor}
          disabled={busy}
          onChange={(event) => setAdvisor(event.target.value)}
          className="flex-1 min-w-[200px] text-xs py-1.5 px-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-color)] text-[var(--text-primary)] focus:outline-none focus:border-cyan-400"
        >
          <option value="">{task.order.isYardSale ? 'Pendiente de asignación' : 'Asesor original de la venta'}</option>
          {task.order.followupUserId && !advisors.some((user) => user.id === task.order.followupUserId) && (
            <option value={String(task.order.followupUserId)} disabled>
              {task.order.followupAdvisor || 'Asesor asignado'} (no disponible)
            </option>
          )}
          {advisors.map((user) => (
            <option key={user.id} value={String(user.id)}>
              {user.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          disabled={busy}
          className="cyber-btn-secondary px-3 py-1.5 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          onClick={() => void save()}
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[15px]">{busy ? 'sync' : 'check'}</span>
          <span>{busy ? 'Asignando…' : 'Guardar'}</span>
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-rose-400 font-semibold">{error}</p>}
    </div>
  );
};

const buckets = {
  all: 'Todas',
  overdue: 'Vencidas',
  today: 'Para hoy',
  waiting: 'Esperando respuesta',
  blocked: 'Bloqueadas',
  upcoming: 'Próximas',
} as const;

const categories = {
  all: { label: 'Todas las tareas', icon: 'dashboard', color: 'cyan' },
  incident: { label: 'Reclamos e Incidencias', icon: 'report_problem', color: 'amber' },
  ready_to_deliver: { label: 'Pieza Lista / p/ Entregar', icon: 'event_available', color: 'amber' },
  post_delivery: { label: 'Seguimiento Post-Entrega', icon: 'support_agent', color: 'emerald' },
} as const;

const getTaskCategory = (task: WorkflowTask): keyof typeof categories => {
  if (task.task === 'incident') return 'incident';
  if (task.task.startsWith('post_')) return 'post_delivery';
  if (task.order.yardPieceReady || task.order.status === 'listo_retiro' || task.order.status === 'listo_despacho') {
    return 'ready_to_deliver';
  }
  return 'all';
};

const getTaskCategoryIcon = (taskKey: string): string => {
  if (taskKey === 'incident') return 'report_problem';
  if (taskKey === 'prepare') return 'event_available';
  if (taskKey === 'delivery') return 'local_shipping';
  if (taskKey === 'post_3') return 'inventory';
  if (taskKey === 'post_7') return 'build_circle';
  if (taskKey === 'post_14') return 'verified_user';
  return 'assignment';
};

const getInitials = (name: string): string => {
  if (!name) return 'OP';
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return name.slice(0, 2).toUpperCase();
};

const resultLabels: Record<string, string> = {
  completed: 'Completado',
  no_response: 'Sin respuesta',
  blocked: 'Bloqueado',
  reopened: 'Reabierto',
  answered: 'Contestó',
  no_answer: 'No contestó',
  busy: 'Ocupado',
  wrong_number: 'Número incorrecto',
  sms_sent: 'SMS enviado',
  sms_replied: 'SMS respondido',
  sms_no_reply: 'SMS sin respuesta',
  not_installed: 'No instalada',
  in_process: 'En proceso',
  installed_ok: 'Instalada y funcionando',
  has_issues: 'Con problemas',
  defect_claim: 'Reclamo por defecto',
};
const resultLabel = (value?: string | null) => (value ? resultLabels[value] || value : 'Registrado');
const pbxStatusLabel = (value?: string | null) => {
  const raw = String(value || '').toLowerCase();
  if (['answered', 'completed', 'connected'].includes(raw)) return 'contestada';
  if (['no_answer', 'no answer', 'unanswered'].includes(raw)) return 'no contestada';
  if (raw === 'busy') return 'ocupada';
  if (['failed', 'canceled', 'cancelled'].includes(raw)) return raw.startsWith('cancel') ? 'cancelada' : 'fallida';
  if (['missed', 'missed_call'].includes(raw)) return 'perdida';
  return raw.replace(/_/g, ' ') || 'sin estado';
};
const pbxDurationLabel = (seconds?: number) => {
  const total = Math.max(0, Number(seconds || 0));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes === 0) return `${rest} s`;
  return `${minutes} min ${String(rest).padStart(2, '0')} s`;
};
const queueDateTimeLabel = (value?: string | null, todayStr?: string) => {
  if (!value) return 'Sin fecha';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Sin fecha';
  const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  const today = todayStr || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const dayLabel = dayKey === today ? 'hoy' : dayKey === yesterday ? 'ayer' : new Intl.DateTimeFormat('es-VE', { timeZone: 'America/New_York', day: '2-digit', month: 'short' }).format(date);
  const timeLabel = new Intl.DateTimeFormat('es-VE', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: true }).format(date);
  return `${dayLabel} ${timeLabel}`;
};
const formatDueDate = (dueDate: string, todayStr?: string) => {
  const today = todayStr || new Date().toISOString().slice(0, 10);
  if (dueDate === today) {
    return { label: 'Vence Hoy', isToday: true, isOverdue: false };
  }
  if (dueDate < today) {
    return { label: `Vencida (${dueDate})`, isToday: false, isOverdue: true };
  }
  return { label: dueDate, isToday: false, isOverdue: false };
};

export const WorkflowTasksView: React.FC<{
  orders?: Order[];
  onSelectOrder: (id: string) => void;
  onNavigateIncident: (screen: 'reclamos' | 'reembolsos') => void;
  userRole: string;
  legacyFollowups?: PendingFollowupItem[];
}> = ({ orders = [], onSelectOrder, onNavigateIncident, userRole, legacyFollowups = [] }) => {
  const [queue, setQueue] = useState<WorkflowQueue | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<keyof typeof buckets>('all');
  const [categoryFilter, setCategoryFilter] = useState<keyof typeof categories>('all');
  const [operator, setOperator] = useState('all');
  const [selected, setSelected] = useState<WorkflowTask | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<WorkflowDetail | null>(null);
  const generation = useRef(0);
  const dialog = useRef<HTMLDivElement | null>(null);

  const reload = useCallback(async () => {
    const request = ++generation.current;
    setError('');
    try {
      const data = await workflowResponse<WorkflowQueue>(await apiFetch('/workflow/tasks'));
      if (request === generation.current) setQueue(data);
    } catch (reason) {
      if (request === generation.current) {
        setQueue(null);
        setError(reason instanceof Error ? reason.message : 'No se pudo cargar la bandeja.');
      }
    }
  }, []);

  useEffect(() => {
    void reload();
    window.addEventListener('radar:data-changed', reload);
    return () => {
      generation.current++;
      window.removeEventListener('radar:data-changed', reload);
    };
  }, [reload]);

  useEffect(() => {
    if (!selected) {
      setSelectedDetail(null);
      return;
    }
    let cancelled = false;
    setSelectedDetail(null);
    void apiFetch(`/orders/${selected.order.id}/workflow`)
      .then((res) => workflowResponse<WorkflowDetail>(res))
      .then((detail) => {
        if (!cancelled) setSelectedDetail(detail);
      })
      .catch(() => {});
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel: HTMLDivElement | null = dialog.current;
    panel?.querySelector<HTMLElement>('select, input, textarea, button')?.focus();
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !panel?.querySelector('button[type="submit"]:disabled')) setSelected(null);
      if (event.key !== 'Tab' || !panel) return;
      const controls = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)'
        )
      );
      const destination =
        event.shiftKey && document.activeElement === controls[0]
          ? controls[controls.length - 1]
          : !event.shiftKey && document.activeElement === controls[controls.length - 1]
          ? controls[0]
          : null;
      if (destination) {
        event.preventDefault();
        destination.focus();
      }
    };
    document.addEventListener('keydown', keyboard);
    return () => {
      cancelled = true;
      document.removeEventListener('keydown', keyboard);
      previous?.focus();
    };
  }, [selected?.order.id]);

  const allowedTasks = (queue?.tasks || []).filter(isAllowedTodayTask);
  const tasks = allowedTasks.filter((task) => {
    const matchesBucket =
      filter === 'all' || (filter === 'overdue' ? task.overdue && task.bucket !== 'blocked' : task.bucket === filter);
    const matchesCategory = categoryFilter === 'all' || getTaskCategory(task) === categoryFilter;
    const assigneeId = workflowTaskAssignee(task.order, task.task).userId;
    const matchesOperator =
      operator === 'all'
      || (operator === 'unassigned' ? assigneeId === null : String(assigneeId) === operator);
    return matchesBucket && matchesCategory && matchesOperator;
  });

  return (
    <div className="radar-view horizon-view horizon-workflow-queue pb-8 space-y-6">
      {/* Header Card */}
      <div className="horizon-view-header">
        <div className="flex items-center gap-3.5">
          <div className="relative w-12 h-12 rounded-2xl bg-cyan-500/15 border border-cyan-500/35 text-cyan-400 flex items-center justify-center shrink-0">
            <span aria-hidden="true" className="material-symbols-outlined text-[26px]">task_alt</span>
            <span className="absolute -bottom-1 -right-1 w-3.5 h-3.5 rounded-full bg-emerald-400" />
          </div>
          <div>
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-bold text-emerald-500">
              <span aria-hidden="true" className="material-symbols-outlined text-[13px]">verified</span>
              <span>Flujo Post-Entrega Activo (Día 3 · 7 · 14)</span>
            </span>
            <p className="text-xs text-[var(--text-secondary)] mt-1">
              Gestión comercial en días hábiles y seguimiento post-entrega para órdenes entregadas a partir de la activación del nuevo flujo. Las entregas previas quedan finalizadas automáticamente por el sistema.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => void reload()}
            className="cyber-btn-secondary px-3.5 py-2 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            title="Recargar tareas desde el servidor"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">sync</span>
            <span>Actualizar tareas</span>
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="p-4 rounded-2xl bg-rose-500/10 border border-rose-500/35 text-rose-400 text-xs font-semibold flex items-center gap-2">
          <span aria-hidden="true" className="material-symbols-outlined text-base">error</span>
          <span>{error}</span>
        </div>
      )}

      {legacyFollowups.length > 0 && (
        <section className="rounded-2xl border border-amber-500/35 bg-amber-500/5 p-4 space-y-3" aria-label="Pendientes de seguimiento heredado">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-black text-[var(--text-primary)] flex items-center gap-1.5">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-amber-500">history</span>
                <span>Pendientes heredados ({legacyFollowups.length})</span>
              </h2>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                Órdenes anteriores al flujo nuevo. Solo lectura aquí; abre la orden para documentar la conversación en su historial.
              </p>
            </div>
          </div>
          <ul className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {legacyFollowups.map((item) => (
              <li key={item.orderId} className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-3 flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-black text-[var(--text-primary)]">{item.orderCode} · {item.customerName}</p>
                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                    {item.advisor} · Día {item.daysSinceDelivery} · {item.urgency === 'atrasada' ? 'Atrasado' : item.urgency === 'hoy' ? 'Vence hoy' : 'Próximo'}
                  </p>
                  {item.lastFollowup?.notes && (
                    <p className="mt-1 text-[11px] text-[var(--text-secondary)] line-clamp-2">Último registro: {item.lastFollowup.notes}</p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onSelectOrder(item.orderId)}
                  className="cyber-btn-secondary px-3 py-1.5 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[15px]">visibility</span>
                  <span>Ver orden</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!queue && !error && (
        <div role="status" className="p-8 rounded-2xl bg-[var(--bg-card)] border border-[var(--border-color)] text-center text-[var(--text-secondary)] text-xs font-semibold flex items-center justify-center gap-2">
          <span aria-hidden="true" className="material-symbols-outlined text-cyan-400 animate-spin">progress_activity</span>
          <span>Cargando tareas del servidor…</span>
        </div>
      )}

      {queue && (
        <>
          {/* KPI Metric Cards */}
          <div className="horizon-view-metrics grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
            {/* Reclamos e Incidencias */}
            <div
              onClick={() => setCategoryFilter('incident')}
              className={`rounded-2xl border p-4 flex items-center justify-between gap-3 cursor-pointer transition-all ${
                categoryFilter === 'incident'
                  ? 'border-amber-500/60 bg-amber-500/15 ring-1 ring-amber-500/30'
                  : 'border-amber-500/30 bg-amber-500/5 hover:border-amber-500/50'
              }`}
            >
              <div>
                <span className="text-xs font-bold text-amber-400 block uppercase tracking-wider">Reclamos</span>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <strong className="text-2xl font-black text-amber-300 tabular-nums">
                    {allowedTasks.filter((t) => getTaskCategory(t) === 'incident').length}
                  </strong>
                  <span className="text-[11px] font-semibold text-amber-400">en seguimiento</span>
                </div>
                <p className="text-[10px] text-slate-400 mt-0.5">Operador que registró el caso</p>
              </div>
              <span className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">report_problem</span>
              </span>
            </div>

            {/* Listas para Entregar */}
            <div
              onClick={() => setCategoryFilter('ready_to_deliver')}
              className={`rounded-2xl border p-4 flex items-center justify-between gap-3 cursor-pointer transition-all ${
                categoryFilter === 'ready_to_deliver'
                  ? 'border-amber-500/60 bg-amber-500/15 ring-1 ring-amber-500/30'
                  : 'border-amber-500/30 bg-amber-500/5 hover:border-amber-500/50'
              }`}
            >
              <div>
                <span className="text-xs font-bold text-amber-400 block uppercase tracking-wider">Listas p/ Entregar</span>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <strong className="text-2xl font-black text-amber-300 tabular-nums">
                    {allowedTasks.filter((t) => getTaskCategory(t) === 'ready_to_deliver').length}
                  </strong>
                  <span className="text-[11px] font-semibold text-amber-400">cierre pendiente</span>
                </div>
                <p className="text-[10px] text-slate-400 mt-0.5">Asesor notifica para Listo Retiro</p>
              </div>
              <span className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">event_available</span>
              </span>
            </div>

            {/* Seguimiento Post-Entrega */}
            <div
              onClick={() => setCategoryFilter('post_delivery')}
              className={`rounded-2xl border p-4 flex items-center justify-between gap-3 cursor-pointer transition-all ${
                categoryFilter === 'post_delivery'
                  ? 'border-emerald-500/60 bg-emerald-500/15 ring-1 ring-emerald-500/30'
                  : 'border-emerald-500/30 bg-emerald-500/5 hover:border-emerald-500/50'
              }`}
            >
              <div>
                <span className="text-xs font-bold text-emerald-400 block uppercase tracking-wider">Post-Entrega</span>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <strong className="text-2xl font-black text-emerald-300 tabular-nums">
                    {allowedTasks.filter((t) => getTaskCategory(t) === 'post_delivery').length}
                  </strong>
                  <span className="text-[11px] font-semibold text-emerald-400">Día 3 · 7 · 14</span>
                </div>
                <p className="text-[10px] text-slate-400 mt-0.5">Asesor de la venta</p>
              </div>
              <span className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-500 shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">support_agent</span>
              </span>
            </div>

            {/* Penalizaciones por Retraso */}
            <div className="rounded-2xl border border-rose-500/40 bg-gradient-to-br from-rose-950/30 to-slate-900/60 p-4 flex items-center justify-between gap-3">
              <div>
                <span className="text-xs font-bold text-rose-400 block uppercase tracking-wider">Puntos Negativos</span>
                <div className="mt-1 flex items-baseline gap-1.5">
                  <strong className="text-2xl font-black text-rose-400 tabular-nums">
                    {queue.tasks
                      .filter((t) => t.task.startsWith('post_') && t.overdue)
                      .reduce((sum, t) => sum + (t.penaltyPoints || 0), 0)}{' '}
                    <span className="text-xs font-normal">pts</span>
                  </strong>
                </div>
                <p className="text-[10px] text-slate-400 mt-0.5">
                  {queue.tasks.filter((t) => t.task.startsWith('post_') && t.overdue).length} seguimientos con retraso (-1 pt/día)
                </p>
              </div>
              <span className="w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-500/40 flex items-center justify-center text-rose-400 shrink-0">
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">gavel</span>
              </span>
            </div>
          </div>

          {/* Area / Category Filter Bar */}
          <div className="rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card)] p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-2">
                {(Object.entries(categories) as [keyof typeof categories, { label: string; icon: string }][]).map(
                  ([key, meta]) => {
                    const count =
                      key === 'all'
                        ? allowedTasks.length
                        : allowedTasks.filter((t) => getTaskCategory(t) === key).length;
                    const active = categoryFilter === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setCategoryFilter(key)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer border ${
                          active
                            ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-400'
                            : 'bg-[var(--bg-card-subtle)] border-[var(--border-color)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span aria-hidden="true" className="material-symbols-outlined text-[15px]">{meta.icon}</span>
                        <span>{meta.label}</span>
                        <span
                          className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold tabular-nums ${
                            active ? 'bg-cyan-500/25 text-cyan-300' : 'bg-[var(--bg-card)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {count}
                        </span>
                      </button>
                    );
                  }
                )}
              </div>

              {(userRole === 'admin' || userRole === 'marketing') && (
                <div className="flex items-center gap-2">
                  <span aria-hidden="true" className="material-symbols-outlined text-[var(--text-secondary)] text-[18px]">filter_alt</span>
                  <select
                    aria-label="Operador de tareas"
                    value={operator}
                    onChange={(event) => setOperator(event.target.value)}
                    className="text-xs py-1.5 px-3 rounded-xl bg-[var(--bg-input)] border border-[var(--border-color)] text-[var(--text-primary)] focus:outline-none focus:border-cyan-400 font-semibold cursor-pointer"
                  >
                    <option value="all">Todos los operadores</option>
                    <option value="unassigned">Sin asignar</option>
                    {queue.operators.filter((item) => item.userId !== null).map((item) => (
                      <option key={String(item.userId)} value={String(item.userId)}>
                        {item.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            {/* Bucket Filter Pills */}
            <div className="horizon-view-toolbar flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border-color)]">
              {Object.entries(buckets).map(([key, label]) => {
                const count =
                  key === 'all'
                    ? queue.tasks.length
                    : key === 'overdue'
                    ? queue.tasks.filter((t) => t.overdue && t.bucket !== 'blocked').length
                    : queue.tasks.filter((t) => t.bucket === key).length;
                const active = filter === key;
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter(key as keyof typeof buckets)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer border ${
                      active
                        ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-500'
                        : 'bg-[var(--bg-card-subtle)] border-[var(--border-color)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span>{label}</span>
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold tabular-nums ${
                        active ? 'bg-emerald-500/25 text-emerald-400' : 'bg-[var(--bg-card)] text-[var(--text-secondary)]'
                      }`}
                    >
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Empty State */}
          {!tasks.length && (
            <div className="rounded-2xl bg-[var(--bg-card)] border border-[var(--border-color)] p-10 text-center space-y-2">
              <span aria-hidden="true" className="material-symbols-outlined text-4xl text-emerald-500/60">task_alt</span>
              <p className="text-sm font-bold text-[var(--text-primary)]">No hay tareas pendientes en este filtro</p>
              <p className="text-xs text-[var(--text-secondary)]">
                Todas las tareas comerciales y de seguimiento post-entrega para el criterio seleccionado están al día.
              </p>
            </div>
          )}

          {/* Modern Visual Tasks Grid */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {tasks.map((task) => {
              const assignee = workflowTaskAssignee(task.order, task.task);
              const isUnassigned = assignee.userId === null;
              const isOverdue = task.overdue && task.bucket !== 'blocked';
              const category = getTaskCategory(task);
              const categoryIcon = getTaskCategoryIcon(task.task);
              const dueInfo = formatDueDate(task.dueDate, queue.today);
              const isPostDelivery = category === 'post_delivery';

              // Asociar con orden completa para enriquecer acciones de CRM
              const associatedOrder = orders.find((o) => o.id === task.order.id || o.code === task.order.code);
              const rawPhone = associatedOrder?.customer?.phone || '';
              const cleanPhone = rawPhone.replace(/\D/g, '');
              const customerName = associatedOrder?.customer?.name || task.order.customerName || 'Cliente';
              const vehicleStr = associatedOrder?.vehicle
                ? `${associatedOrder.vehicle.year ? associatedOrder.vehicle.year + ' ' : ''}${associatedOrder.vehicle.make || ''} ${associatedOrder.vehicle.model || ''}`.trim()
                : [task.order.vehicleYear, task.order.vehicleMake, task.order.vehicleModel].filter(Boolean).join(' ');
              const partStr = task.order.partType || '';

              const postSteps = [
                { key: 'post_3', label: 'Día 3 · Recepción y Montaje', done: Boolean(task.order.post3CompletedAt) },
                { key: 'post_7', label: 'Día 7 · Verificación de Montaje', done: Boolean(task.order.post7CompletedAt) },
                { key: 'post_14', label: 'Día 14 · Cierre de Conformidad', done: Boolean(task.order.post14CompletedAt) },
              ];

              return (
                <article
                  key={task.order.id}
                  className={`rounded-2xl bg-[var(--bg-card)] border p-5 transition-all flex flex-col justify-between gap-4 ${
                    isOverdue
                      ? 'border-amber-500/45'
                      : task.escalated
                      ? 'border-amber-500/40'
                      : task.bucket === 'blocked'
                      ? 'border-purple-500/40'
                      : isPostDelivery
                      ? 'border-emerald-500/30'
                      : 'border-[var(--border-color)]'
                  }`}
                >
                  <div className="space-y-3.5">
                    {/* Top Bar: Code, Customer, Category & Due Date Badge */}
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="px-2.5 py-1 rounded-lg bg-cyan-500/15 border border-cyan-500/30 text-cyan-400 font-bold text-xs flex items-center gap-1.5">
                          <span aria-hidden="true" className="material-symbols-outlined text-[15px]">receipt_long</span>
                          <span>{task.order.code}</span>
                        </span>

                        {task.order.customerName && (
                          <span className="px-2.5 py-1 rounded-lg bg-[var(--bg-card-subtle)] border border-[var(--border-color)] text-[var(--text-primary)] text-xs font-semibold flex items-center gap-1 max-w-[200px] truncate">
                            <span aria-hidden="true" className="material-symbols-outlined text-[14px] text-[var(--text-secondary)]">person</span>
                            <span className="truncate">{task.order.customerName}</span>
                          </span>
                        )}

                        {vehicleStr && (
                          <span
                            className="px-2.5 py-1 rounded-lg bg-blue-500/10 border border-blue-500/25 text-blue-300 text-xs font-mono flex items-center gap-1 max-w-[220px] truncate"
                            title={vehicleStr}
                          >
                            <span aria-hidden="true" className="material-symbols-outlined text-[14px]">directions_car</span>
                            <span className="truncate">{vehicleStr}</span>
                          </span>
                        )}

                        {partStr && (
                          <span
                            className="px-2.5 py-1 rounded-lg bg-[var(--bg-card-subtle)] border border-[var(--border-color)] text-[var(--text-primary)] text-xs flex items-center gap-1 max-w-[220px] truncate"
                            title={partStr}
                          >
                            <span aria-hidden="true" className="material-symbols-outlined text-[14px] text-[var(--text-secondary)]">settings</span>
                            <span className="truncate">{partStr}</span>
                          </span>
                        )}

                        {isPostDelivery && (
                          <span className="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-500 text-[11px] font-bold flex items-center gap-1">
                            <span aria-hidden="true" className="material-symbols-outlined text-[13px]">support_agent</span>
                            <span>Post-Entrega</span>
                          </span>
                        )}

                        {task.order.isYardSale && (
                          <span className="px-2 py-0.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-500 text-[11px] font-bold">
                            Yarda
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          className={`px-2.5 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 border ${
                            task.bucket === 'overdue' || isOverdue
                              ? 'bg-amber-500/15 text-amber-600 dark:text-amber-300 border-amber-500/40'
                              : task.bucket === 'today'
                              ? 'bg-emerald-500/15 text-emerald-500 border-emerald-500/35'
                              : task.bucket === 'waiting'
                              ? 'bg-cyan-500/15 text-cyan-400 border-cyan-500/35'
                              : task.bucket === 'blocked'
                              ? 'bg-purple-500/15 text-purple-400 border-purple-500/35'
                              : 'bg-[var(--bg-card-subtle)] text-[var(--text-secondary)] border-[var(--border-color)]'
                          }`}
                        >
                          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">
                            {task.bucket === 'overdue' || isOverdue
                              ? 'warning'
                              : task.bucket === 'today'
                              ? 'today'
                              : task.bucket === 'waiting'
                              ? 'hourglass_top'
                              : task.bucket === 'blocked'
                              ? 'lock'
                              : 'schedule'}
                          </span>
                          <span>{dueInfo.label}</span>
                        </span>
                      </div>
                    </div>

                    {/* Task Title & Icon */}
                    <div className="flex items-start gap-3">
                      <div
                        className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 mt-0.5 ${
                          isPostDelivery
                            ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-500'
                            : category === 'incident'
                            ? 'bg-amber-500/15 border-amber-500/35 text-amber-400'
                            : 'bg-cyan-500/15 border-cyan-500/35 text-cyan-400'
                        }`}
                      >
                        <span aria-hidden="true" className="material-symbols-outlined text-[20px]">{categoryIcon}</span>
                      </div>
                      <div className="space-y-1 flex-1">
                        <h2 className="text-base font-bold text-[var(--text-primary)] leading-snug">
                          {task.title}
                        </h2>
                        {task.requirement && (
                          <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                            {task.requirement}
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Visual Step Progress Bar */}
                    {isPostDelivery ? (
                      <div className="rounded-xl bg-[var(--bg-card-subtle)] border border-[var(--border-color)] p-3 space-y-2">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-bold text-[var(--text-secondary)] flex items-center gap-1">
                            <span aria-hidden="true" className="material-symbols-outlined text-[14px] text-emerald-500">route</span>
                            <span>Ruta de Seguimiento Post-Entrega</span>
                          </span>
                          {task.order.deliveredAt && (
                            <span className="text-[var(--text-secondary)] tabular-nums">
                              Entregada: {task.order.deliveredAt.slice(0, 10)}
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                          {postSteps.map((step) => {
                            const active = task.task === step.key;
                            return (
                              <div
                                key={step.key}
                                className={`rounded-lg px-2.5 py-1.5 border text-[11px] font-semibold flex items-center gap-1.5 ${
                                  step.done
                                    ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-500'
                                    : active
                                    ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-400'
                                    : 'bg-[var(--bg-card)] border-[var(--border-color)] text-[var(--text-secondary)]'
                                }`}
                              >
                                <span aria-hidden="true" className="material-symbols-outlined text-[14px]">
                                  {step.done ? 'check_circle' : active ? 'radio_button_checked' : 'schedule'}
                                </span>
                                <span className="truncate">{step.label}</span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : category === 'ready_to_deliver' ? (
                      <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-2.5 flex items-center justify-between gap-2 text-xs text-amber-300 font-semibold">
                        <div className="flex items-center gap-2">
                          <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-amber-400">event_available</span>
                          <span>Fase: Notificación al comprador y agendamiento</span>
                        </div>
                        <span className="text-[10px] font-mono bg-amber-500/20 px-2 py-0.5 rounded text-amber-300 border border-amber-500/40 font-bold">
                          Lista para Retiro
                        </span>
                      </div>
                    ) : null}

                    {/* Operational Alerts */}
                    {task.task === 'prepare' && (
                      task.order.yardPieceReady ? (
                        <div className="rounded-xl bg-emerald-500 text-slate-950 border-2 border-emerald-300 px-3 py-3 font-mono flex items-start gap-2.5 shadow-[0_0_18px_rgba(16,185,129,0.35)]">
                          <span aria-hidden="true" className="material-symbols-outlined text-[24px] shrink-0">campaign</span>
                          <div className="space-y-0.5 min-w-0">
                            <p className="font-black text-sm sm:text-base leading-tight">
                              PIEZA LISTA EN YARDA · {formatYardReadyElapsed(yardReadyAgeMinutes(task.order))}
                            </p>
                            <p className="text-[11.5px] font-semibold text-slate-900/80 leading-relaxed">
                              Contacta al cliente, agenda retiro/despacho y pasa la orden a <strong>Listo para Retiro</strong>.
                            </p>
                          </div>
                        </div>
                      ) : (
                        <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-300 text-xs space-y-1">
                          <div className="flex items-center gap-1.5 font-bold text-amber-400">
                            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">notifications_active</span>
                            <span>Aviso de Administración: Pieza lista en Patio</span>
                          </div>
                          <p className="text-[11px] text-amber-200/90 leading-relaxed font-medium">
                            Como asesor que creó esta venta, debes comunicarte con el cliente para acordar cita/retiro y avanzar la orden al estatus <strong>Listo para Retiro</strong>.
                          </p>
                        </div>
                      )
                    )}
                    {(task.task.startsWith('post_') || (task.task === 'ack' && (task.penaltyPoints || 0) < 0)) && task.overdue && (
                      <div className="p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-xs font-bold flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-rose-400 shrink-0">gavel</span>
                          <span>
                            {task.task === 'ack'
                              ? `Retraso en capture de notificación: ${task.daysOverdue || 1} día(s) vencido`
                              : `Retraso en seguimiento: ${task.daysOverdue || 1} día(s) vencido`}
                          </span>
                        </div>
                        <span className="px-2 py-0.5 rounded-md bg-rose-950/80 border border-rose-500/60 text-rose-300 font-mono text-[11px] font-black">
                          {task.penaltyPoints || -1} pts amonestación
                        </span>
                      </div>
                    )}
                    {task.order.yardPieceReady && task.task !== 'prepare' && task.order.status !== 'entregado' && !task.order.deliveredAt && !task.task.startsWith('post_') && (
                      <div className="rounded-xl bg-emerald-500 text-slate-950 border-2 border-emerald-300 px-3 py-2.5 font-black text-xs sm:text-sm flex items-center gap-2 shadow-[0_0_18px_rgba(16,185,129,0.35)]">
                        <span aria-hidden="true" className="material-symbols-outlined text-[20px] shrink-0">campaign</span>
                        <span className="flex-1 min-w-0">¡PIEZA LISTA EN YARDA! — Contactar al comprador para acordar entrega</span>
                      </div>
                    )}
                    {task.order.status === 'espera_confirmacion' && (
                      <div className="px-3 py-2 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-500 text-xs font-bold flex items-center gap-1.5">
                        <span aria-hidden="true" className="material-symbols-outlined text-[16px]">hourglass_top</span>
                        <span>Anticipo Zelle/Cash App pendiente de verificación en banco por Admin</span>
                      </div>
                    )}

                    {/* Assignee & Sales Context Pills */}
                    <div className="flex flex-wrap items-center gap-2">
                      <div
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold border ${
                          isUnassigned
                            ? 'bg-amber-500/15 border-amber-500/35 text-amber-500'
                            : 'bg-[var(--bg-card-subtle)] border-[var(--border-color)] text-[var(--text-primary)]'
                        }`}
                      >
                        <span className="w-5 h-5 rounded-md bg-cyan-500/20 text-cyan-400 flex items-center justify-center text-[10px] font-black shrink-0">
                          {getInitials(assignee.name)}
                        </span>
                        <span>{assignee.name}</span>
                        {isUnassigned && <span className="text-[10px] font-bold">(Sin Asignar)</span>}
                      </div>

                      {task.order.deliveredAt && task.order.advisor && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--bg-card-subtle)] border border-[var(--border-color)] text-[var(--text-secondary)] text-xs font-medium">
                          <span aria-hidden="true" className="material-symbols-outlined text-[13px]">storefront</span>
                          <span>Venta: {task.order.advisor}</span>
                        </span>
                      )}
                    </div>

                    {/* Next Action Callout Box */}
                    <div className="rounded-xl bg-[var(--bg-card-subtle)] border border-[var(--border-color)] p-3 space-y-1">
                      <div className="flex items-center gap-1.5 text-[11px] font-bold text-cyan-400">
                        <span aria-hidden="true" className="material-symbols-outlined text-[14px]">play_circle</span>
                        <span>Próxima Gestión Operativa</span>
                      </div>
                      <p className="text-xs text-[var(--text-primary)] font-medium leading-relaxed">
                        {task.nextAction}
                      </p>
                    </div>

                    {/* Last Record & PBX Context */}
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div className="rounded-xl bg-[var(--bg-card-subtle)] border border-[var(--border-color)] p-3 space-y-1">
                        <div className="flex items-center gap-1.5 text-[11px] font-bold text-[var(--text-secondary)]">
                          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">history</span>
                          <span>Último registro</span>
                        </div>
                        {task.lastRecord ? (
                          <>
                            <p className="text-xs font-semibold text-[var(--text-primary)]">
                              {queueDateTimeLabel(task.lastRecord.at, queue.today)} · {task.lastRecord.actor}
                            </p>
                            <p className="text-[11px] font-bold text-cyan-400">{resultLabel(task.lastRecord.result)}</p>
                            {task.lastRecord.notes && (
                              <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2 leading-relaxed">
                                {task.lastRecord.notes}
                              </p>
                            )}
                          </>
                        ) : (
                          <p className="text-xs text-[var(--text-secondary)]">Todavía no hay registros en esta tarea.</p>
                        )}
                      </div>
                      <div className="rounded-xl bg-[var(--bg-card-subtle)] border border-[var(--border-color)] p-3 space-y-1">
                        <div className="flex items-center gap-1.5 text-[11px] font-bold text-[var(--text-secondary)]">
                          <span aria-hidden="true" className="material-symbols-outlined text-[14px]">call</span>
                          <span>Actividad PBX</span>
                        </div>
                        {task.pbxContext && task.pbxContext.totalCalls > 0 ? (
                          <>
                            <p className="text-xs font-bold text-[var(--text-primary)]">
                              Cliente llamó {task.pbxContext.totalCalls} {task.pbxContext.totalCalls === 1 ? 'vez' : 'veces'}
                            </p>
                            {task.pbxContext.calls[0] && (
                              <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
                                Última: {queueDateTimeLabel(task.pbxContext.calls[0].startedAt, queue.today)},{' '}
                                {pbxStatusLabel(task.pbxContext.calls[0].status)},{' '}
                                {pbxDurationLabel(task.pbxContext.calls[0].durationSeconds)}
                              </p>
                            )}
                          </>
                        ) : (
                          <p className="text-xs text-[var(--text-secondary)]">Sin llamadas registradas en PBX.</p>
                        )}
                      </div>
                    </div>

                    {/* Visual Alerts: Escalated / Blocked / Regularization */}
                    {task.escalated && (
                      <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-400 text-xs font-semibold flex items-center gap-2">
                        <span aria-hidden="true" className="material-symbols-outlined text-[16px] shrink-0">priority_high</span>
                        <span>Aviso a supervisión: Al menos un día hábil de retraso.</span>
                      </div>
                    )}

                    {task.blockedBy && (
                      <div className="p-2.5 rounded-xl bg-purple-500/10 border border-purple-500/30 text-purple-400 text-xs font-semibold flex items-center gap-2">
                        <span aria-hidden="true" className="material-symbols-outlined text-[16px] shrink-0">lock</span>
                        <span>Bloqueo externo: {task.blockedBy} · Revisión: {task.dueDate}</span>
                      </div>
                    )}

                    {task.regularization && (
                      <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-500 text-xs font-semibold flex items-center gap-2">
                        <span aria-hidden="true" className="material-symbols-outlined text-[16px] shrink-0">history_edu</span>
                        <span>Regularización de evidencia histórica pendiente.</span>
                      </div>
                    )}

                    {/* Admin/Supervisor Followup Assignment Control */}
                    {(userRole === 'admin' || userRole === 'marketing') && task.order.deliveredAt && (
                      <FollowupAssignment
                        key={`${task.order.id}-${task.order.version}`}
                        task={task}
                        advisors={queue.followupAdvisors || []}
                        onSaved={reload}
                      />
                    )}
                  </div>

                  {/* Card Action Buttons */}
                  <div className="flex flex-wrap items-center gap-2.5 pt-3 border-t border-[var(--border-color)]">
                    <button
                      type="button"
                      onClick={() => setSelected(task)}
                      className="cyber-btn-primary px-4 py-2 text-xs font-black flex items-center gap-1.5 flex-1 justify-center cursor-pointer"
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[16px]">tune</span>
                      <span>
                        {task.task === 'prepare'
                          ? 'Contactar y Pasar a Listo para Retiro'
                          : task.task === 'incident'
                          ? 'Gestionar Reclamo'
                          : isPostDelivery
                          ? 'Registrar Seguimiento'
                          : 'Gestionar Tarea'}
                      </span>
                    </button>

                    {/* 1-Click Direct Phone Call */}
                    {cleanPhone && (
                      <a
                        href={`tel:${cleanPhone}`}
                        className="p-2 rounded-xl bg-[var(--bg-card-subtle)] hover:bg-[var(--border-color)] text-[var(--text-primary)] border border-[var(--border-color)] flex items-center justify-center cursor-pointer transition-colors"
                        title={`Llamar a ${customerName} (${rawPhone})`}
                      >
                        <span aria-hidden="true" className="material-symbols-outlined text-[17px]">call</span>
                      </a>
                    )}

                    <button
                      type="button"
                      onClick={() => onSelectOrder(task.order.id)}
                      className="cyber-btn-secondary px-3.5 py-2 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                      title="Abrir detalle completo de la orden"
                    >
                      <span aria-hidden="true" className="material-symbols-outlined text-[16px]">visibility</span>
                      <span>Ver Orden</span>
                    </button>

                    {task.needsIncident && (
                      <button
                        type="button"
                        onClick={() =>
                          onNavigateIncident(task.order.status === 'solicitud_reembolso' ? 'reembolsos' : 'reclamos')
                        }
                        className="px-3 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 text-amber-500 border border-amber-500/35 text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                        title="Gestionar reclamo o devolución"
                      >
                        <span aria-hidden="true" className="material-symbols-outlined text-[16px]">warning_amber</span>
                        <span>Incidencia</span>
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>

          {/* Supervisor Metrics Table (Admin & Marketing/Supervisor) */}
          {(userRole === 'admin' || userRole === 'marketing') && (
            <section className="rounded-2xl bg-[var(--bg-card)] border border-[var(--border-color)] p-5 md:p-6 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[var(--border-color)] pb-3">
                <div>
                  <h2 className="text-base font-black text-[var(--text-primary)] flex items-center gap-2">
                    <span aria-hidden="true" className="material-symbols-outlined text-cyan-400 text-[20px]">supervisor_account</span>
                    <span>Supervisión y Rendimiento por Operador</span>
                  </h2>
                  <p className="text-xs text-[var(--text-secondary)] mt-1">
                    Cumplimiento de objetivos confirmados en plazo. Los intentos y bloqueos se contabilizan de forma independiente.
                  </p>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead>
                    <tr className="border-b border-[var(--border-color)] text-[var(--text-secondary)] text-[11px] uppercase tracking-wider">
                      <th className="py-3 px-3">Operador</th>
                      <th className="py-3 px-3 text-center">Confirmados</th>
                      <th className="py-3 px-3 text-center">Cumplimiento</th>
                      <th className="py-3 px-3 text-center">Intentos</th>
                      <th className="py-3 px-3 text-center text-rose-400">Vencidas</th>
                      <th className="py-3 px-3 text-center text-rose-400">Atrasos Post-Entrega</th>
                      <th className="py-3 px-3 text-center text-rose-400 font-black">Puntos Negativos (Amonestaciones)</th>
                      <th className="py-3 px-3 text-center text-amber-500">Escaladas</th>
                      <th className="py-3 px-3 text-center text-purple-400">Bloqueadas</th>
                      <th className="py-3 px-3 text-center text-amber-500">Sin asignar</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-color)]">
                    {queue.operators.map((item) => {
                      const percentage = item.completed ? Math.round((item.onTime / item.completed) * 100) : null;
                      return (
                        <tr key={String(item.userId)} className="hover:bg-[var(--bg-card-subtle)] transition-colors">
                          <td className="py-3 px-3 font-bold text-[var(--text-primary)] flex items-center gap-2">
                            <span className="w-6 h-6 rounded-lg bg-cyan-500/20 text-cyan-400 flex items-center justify-center text-[10px] font-black">
                              {getInitials(item.name)}
                            </span>
                            <span>{item.name}</span>
                          </td>
                          <td className="py-3 px-3 text-center text-[var(--text-primary)] tabular-nums">{item.completed}</td>
                          <td className="py-3 px-3 text-center">
                            {percentage !== null ? (
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                  percentage >= 80
                                    ? 'neon-badge-emerald'
                                    : percentage >= 50
                                    ? 'neon-badge-amber'
                                    : 'neon-badge-rose'
                                }`}
                              >
                                {percentage}%
                              </span>
                            ) : (
                              <span className="text-[var(--text-secondary)] text-[10px]">Sin datos</span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-center text-[var(--text-secondary)] tabular-nums">{item.attempts}</td>
                          <td className="py-3 px-3 text-center font-bold text-rose-400 tabular-nums">{item.overdue}</td>
                          <td className="py-3 px-3 text-center font-bold text-rose-400 tabular-nums">{item.overdueFollowups || 0}</td>
                          <td className="py-3 px-3 text-center">
                            {(item.penaltyPoints || 0) < 0 ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/40 font-mono">
                                <span aria-hidden="true" className="material-symbols-outlined text-[13px]">gavel</span>
                                {item.penaltyPoints} pts
                              </span>
                            ) : (
                              <span className="text-emerald-400 font-mono text-[11px] font-bold">0 pts</span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-center font-bold text-amber-500 tabular-nums">{item.escalated}</td>
                          <td className="py-3 px-3 text-center font-bold text-purple-400 tabular-nums">{item.blocked}</td>
                          <td className="py-3 px-3 text-center font-bold text-amber-500 tabular-nums">{item.unassigned}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}

      {/* Task Action Modal */}
      {selected && (
        <div
          className="horizon-modal fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in overflow-y-auto"
          role="dialog"
          aria-modal="true"
          aria-label="Gestionar tarea de orden"
        >
          <div
            ref={dialog}
            className="relative w-full max-w-3xl my-auto rounded-2xl bg-[var(--bg-card)] border border-[var(--border-color)] p-5 md:p-6 shadow-2xl overflow-hidden max-h-[90vh] overflow-y-auto space-y-4"
          >
            {selectedDetail && (
              <details className="rounded-2xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)]/50 p-3.5">
                <summary className="cursor-pointer text-xs font-bold text-cyan-400 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden="true" className="material-symbols-outlined text-[16px]">folder_open</span>
                    <span>Verificar pasos anteriores y archivos cargados ({selectedDetail.events.length} etapas)</span>
                  </span>
                  <span className="text-[11px] font-normal text-[var(--text-secondary)]">Expandir / Ocultar</span>
                </summary>
                <div className="mt-3 space-y-3">
                  <WorkflowFilesGallery detail={selectedDetail} />
                  {selectedDetail.events.length > 0 && (
                    <div className="space-y-2">
                      {[...selectedDetail.events].reverse().map((ev) => (
                        <div key={ev.id} className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] p-2.5 text-xs space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <strong className="text-[var(--text-primary)]">{ev.task} · {ev.outcome}</strong>
                            <span className="text-[11px] text-[var(--text-secondary)]">
                              {ev.actorName || 'Operador'} · {new Date(ev.createdAt).toLocaleString('es-VE', { timeZone: 'America/Caracas', dateStyle: 'short', timeStyle: 'short' })}
                            </span>
                          </div>
                          {ev.notes && <p className="text-[var(--text-secondary)] whitespace-pre-wrap">{ev.notes}</p>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </details>
            )}

            <WorkflowActionForm
              key={`${selected.order.id}-${selected.order.version}`}
              task={selected}
              onSaved={async () => {
                await reload();
                setSelected(null);
              }}
              onSavedNext={async () => {
                await reload();
                const next = tasks.find((task) => `${task.order.id}-${task.task}` !== `${selected.order.id}-${selected.task}`);
                setSelected(next || null);
              }}
              onCancel={() => setSelected(null)}
            />
          </div>
        </div>
      )}
    </div>
  );
};
