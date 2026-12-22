import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import type { AdvisorNotificationCategory, AdvisorNotificationItem } from '../utils/advisorNotifications';

interface NotificationPanelProps {
  notifications: AdvisorNotificationItem[];
  onClose: () => void;
}

type NotificationFilter = 'all' | AdvisorNotificationCategory;

const CATEGORY_FILTERS: { key: NotificationFilter; label: string }[] = [
  { key: 'all', label: 'Todas' },
  { key: 'yarda', label: 'Yarda' },
  { key: 'reclamo', label: 'Reclamos' },
  { key: 'seguimiento', label: 'Seguimiento' },
  { key: 'llamada', label: 'Llamadas' },
  { key: 'nomina', label: 'Nómina' },
];

const CATEGORY_TONE: Record<AdvisorNotificationCategory, string> = {
  yarda: 'bg-[var(--state-info)]/12 text-[var(--state-info)]',
  reclamo: 'bg-[var(--state-urgency-tint)] text-[var(--state-urgency-text)]',
  seguimiento: 'bg-[var(--brand-soft)] text-[var(--brand)]',
  llamada: 'bg-[var(--positive)]/12 text-[var(--positive)]',
  nomina: 'bg-[var(--state-urgency-tint)] text-[var(--state-urgency-text)]',
};

const safeDomId = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '-');

export const NotificationPanel: React.FC<NotificationPanelProps> = ({ notifications, onClose }) => {
  const [filter, setFilter] = useState<NotificationFilter>('all');
  const counts: Record<string, number> = {};
  for (const item of notifications) {
    counts[item.category] = (counts[item.category] || 0) + 1;
  }
  const activeFilter: NotificationFilter = filter === 'all' || counts[filter] > 0 ? filter : 'all';
  const filters = CATEGORY_FILTERS.filter((entry) => entry.key === 'all' || counts[entry.key] > 0);
  const visible = activeFilter === 'all'
    ? notifications
    : notifications.filter((item) => item.category === activeFilter);

  const runAction = (action: () => void) => {
    onClose();
    action();
  };

  return (
    <div
      data-testid="advisor-notification-panel"
      role="region"
      aria-label="Centro de notificaciones"
      className="flex max-h-[min(72vh,580px)] w-[min(440px,calc(100vw-16px))] flex-col overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] text-[var(--text-primary)] shadow-[var(--modal-shadow)]"
    >
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
        <div className="min-w-0">
          <p className="text-sm font-black text-[var(--text-heading)]">Notificaciones</p>
          <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
            {notifications.length > 0
              ? `${notifications.length} ${notifications.length === 1 ? 'pendiente' : 'pendientes'} · elige una alerta para actuar`
              : 'Aquí verás las alertas de yarda, reclamos, seguimiento, llamadas y nómina.'}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          autoFocus
          aria-label="Cerrar notificaciones"
          title="Cerrar notificaciones"
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] transition hover:bg-[var(--bg-card-subtle)] hover:text-[var(--text-heading)] cursor-pointer"
        >
          <Icon name="close" size={17} />
        </button>
      </div>

      {filters.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] px-3 py-2">
          {filters.map((entry) => {
            const selected = activeFilter === entry.key;
            const count = entry.key === 'all' ? notifications.length : counts[entry.key] || 0;
            return (
              <button
                key={entry.key}
                type="button"
                aria-pressed={selected}
                onClick={() => setFilter(entry.key)}
                className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-bold transition cursor-pointer ${
                  selected
                    ? 'border-[var(--brand)] bg-[var(--brand-soft)] text-[var(--brand)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-card-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-heading)]'
                }`}
              >
                <span>{entry.label}</span>
                <span className="rounded-full bg-[var(--bg-card)] px-1.5 text-[10px] font-black">{count}</span>
              </button>
            );
          })}
        </div>
      )}

      {notifications.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card-subtle)] text-[var(--text-secondary)]">
            <Icon name="notifications_off" size={22} />
          </span>
          <p className="text-xs font-bold text-[var(--text-heading)]">Sin notificaciones pendientes</p>
          <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
            Cuando haya una pieza lista, un reclamo, un seguimiento o una apelación por atender aparecerá listado aquí.
          </p>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-2.5 custom-scrollbar">
          <ul className="space-y-2" aria-label="Listado de notificaciones">
            {visible.map((item) => {
              const headingId = `advisor-notification-${safeDomId(item.id)}`;
              return (
                <li key={item.id}>
                  <article
                    data-testid="advisor-notification-item"
                    data-category={item.category}
                    aria-labelledby={headingId}
                    className={`rounded-xl border p-3 transition ${
                      item.urgent
                        ? 'border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-card-subtle)]'
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      <span
                        className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${
                          item.urgent
                            ? 'border-[var(--state-urgency-border)] bg-[var(--bg-card)] text-[var(--state-urgency-text)]'
                            : `border-[var(--border-subtle)] ${CATEGORY_TONE[item.category]}`
                        }`}
                      >
                        <Icon name={item.icon} size={19} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-card)] px-2 py-0.5 text-[10px] font-bold text-[var(--text-secondary)]">
                            {item.categoryLabel}
                          </span>
                          {item.urgent && (
                            <span className="rounded-full bg-amber-400 px-2 py-0.5 text-[9px] font-black uppercase tracking-wide text-slate-950">
                              Urgente
                            </span>
                          )}
                        </div>
                        <p id={headingId} className="mt-1.5 text-[13px] font-black leading-snug text-[var(--text-heading)]">
                          {item.title}
                        </p>
                        <p className="mt-0.5 text-[11px] font-medium leading-snug text-[var(--text-secondary)]">
                          {item.subtitle}
                        </p>
                        {item.detail && (
                          <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--text-secondary)]" title={item.detail}>
                            {item.detail}
                          </p>
                        )}
                        {item.meta && (
                          <p className="mt-1 text-[10px] font-mono font-bold uppercase tracking-wide text-[var(--text-secondary)]">
                            {item.meta}
                          </p>
                        )}
                        <div className="mt-2.5 flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => runAction(item.onAction)}
                            className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[var(--brand-solid)] px-3 text-[11px] font-bold text-white transition hover:brightness-110 cursor-pointer"
                          >
                            <Icon name={item.actionIcon} size={15} />
                            <span>{item.actionLabel}</span>
                          </button>
                          {item.secondaryLabel && item.onSecondaryAction && (
                            <button
                              type="button"
                              onClick={() => runAction(item.onSecondaryAction!)}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-card)] px-3 text-[11px] font-bold text-[var(--text-secondary)] transition hover:text-[var(--text-heading)] cursor-pointer"
                            >
                              <Icon name={item.secondaryIcon || 'open_in_new'} size={15} />
                              <span>{item.secondaryLabel}</span>
                            </button>
                          )}
                          {item.dismissLabel && item.onDismiss && (
                            <button
                              type="button"
                              onClick={item.onDismiss}
                              aria-label={`${item.dismissLabel}: ${item.title}`}
                              title={item.dismissLabel}
                              className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-lg px-2 text-[11px] font-bold text-[var(--text-secondary)] transition hover:bg-[var(--bg-card)] hover:text-[var(--text-heading)] cursor-pointer"
                            >
                              <Icon name="close" size={15} />
                              <span>{item.dismissLabel}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </article>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
};

interface NotificationCenterProps {
  notifications: AdvisorNotificationItem[];
}

interface PanelPosition {
  top: number;
  right: number;
}

export const NotificationCenter: React.FC<NotificationCenterProps> = ({ notifications }) => {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<PanelPosition>({ top: 82, right: 16 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const total = notifications.length;
  const urgent = notifications.some((item) => item.urgent);
  const urgentCount = notifications.filter((item) => item.urgent).length;
  const summary = total === 0
    ? 'sin notificaciones pendientes'
    : `${total} ${total === 1 ? 'notificación pendiente' : 'notificaciones pendientes'}${urgentCount > 0 ? `, ${urgentCount} urgente${urgentCount === 1 ? '' : 's'}` : ''}`;

  const updatePosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect || typeof window === 'undefined') return;
    const viewportWidth = window.innerWidth;
    const panelWidth = Math.min(440, viewportWidth - 16);
    const alignedRight = viewportWidth - rect.right;
    const maxRight = Math.max(8, viewportWidth - panelWidth - 8);
    setPosition({
      top: Math.round(rect.bottom + 10),
      right: Math.max(8, Math.min(alignedRight, maxRight)),
    });
  }, []);

  const toggle = () => {
    if (!open) updatePosition();
    setOpen((current) => !current);
  };

  const closePanel = useCallback(() => {
    setOpen(false);
    if (typeof window !== 'undefined') {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePosition();
    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  const triggerClasses = total > 0 && urgent
    ? 'bg-[var(--state-urgency-tint)] border border-[var(--state-urgency-border)] text-[var(--state-urgency-text)] hover:bg-amber-500/25 shadow-[0_0_12px_rgba(245,158,11,0.18)]'
    : total > 0
      ? 'bg-[var(--brand-soft)] border border-[var(--brand)]/35 text-[var(--brand)] hover:brightness-105'
      : 'bg-transparent border border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-primary)] hover:text-[var(--text-heading)]';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="advisor-notification-trigger"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls="advisor-notification-panel"
        aria-label={`Notificaciones: ${summary}`}
        title={`Notificaciones: ${summary}`}
        onClick={toggle}
        className={`relative inline-flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-bold transition-all cursor-pointer active:scale-95 ${triggerClasses}`}
      >
        <Icon name={total > 0 ? 'notifications' : 'notifications_none'} size={19} />
        <span className="hidden min-[1600px]:inline">Alertas</span>
        {total > 0 && (
          <>
            <span
              aria-hidden="true"
              className={`absolute -right-1.5 -top-1.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] font-black sm:hidden ${
                urgent ? 'bg-amber-400 text-slate-950' : 'bg-[var(--brand-solid)] text-white'
              }`}
            >
              {total > 99 ? '99+' : total}
            </span>
            <span
              className={`hidden h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10px] font-black sm:inline-flex ${
                urgent ? 'bg-amber-400 text-slate-950' : 'bg-[var(--brand-solid)] text-white'
              }`}
            >
              {total > 99 ? '99+' : total}
            </span>
          </>
        )}
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={panelRef}
          className="fixed z-[120]"
          style={{ top: position.top, right: position.right }}
        >
          <NotificationPanel notifications={notifications} onClose={closePanel} />
        </div>,
        document.getElementById('root') ?? document.body
      )}
    </>
  );
};
