import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../services/apiFetch';
import { businessDate, formatDateEt, formatTimeEt } from '../utils/businessCalendar';
import { ORDER_STATUS_LABELS } from '../utils/orderStatusRules';

interface CalendarAppointment {
  id: string;
  code: string;
  appointmentDate: string;
  appointmentTime: string;
  customerName: string;
  advisorName: string;
  advisorId: number | null;
  modality: 'retiro_tienda' | 'envio_domicilio';
  status: string;
  mainPart: string;
  vehicle?: { year?: string | number; make?: string; model?: string };
  appointmentReminderStatus?: string | null;
}

interface PendingAppointment {
  id: string;
  code: string;
  customerName: string;
  advisorName: string;
  advisorId: number | null;
  modality: 'retiro_tienda' | 'envio_domicilio';
  appointmentDate?: string;
  appointmentTime?: string;
  customerNotes?: string;
  updatedAt?: string | null;
}

interface CalendarResponse {
  from: string;
  to: string;
  today: string;
  appointments: CalendarAppointment[];
  pending: PendingAppointment[];
  holidays: Array<{ id: number; holidayDate: string; name: string }>;
  meta?: { canManageAppointments?: boolean };
}

interface DeliveryCalendarViewProps {
  userRole?: string;
  onSelectOrder: (orderId: string) => void;
}

const MONTH_FORMAT = new Intl.DateTimeFormat('es-MX', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function monthKeyOf(dateText: string) {
  return dateText.slice(0, 7);
}

function monthRange(monthKey: string) {
  const [year, month] = monthKey.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${monthKey}-01`, to: `${monthKey}-${String(lastDay).padStart(2, '0')}` };
}

function shiftMonth(monthKey: string, delta: number) {
  const [year, month] = monthKey.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1 + delta, 1, 12));
  return date.toISOString().slice(0, 7);
}

function monthLabel(monthKey: string) {
  const text = MONTH_FORMAT.format(new Date(`${monthKey}-15T12:00:00Z`));
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function dayNumber(dateText: string) {
  return Number(dateText.slice(8, 10));
}

function buildMonthDays(monthKey: string) {
  const [year, month] = monthKey.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1, 1, 12));
  const offset = (first.getUTCDay() + 6) % 7; // Monday = 0
  const start = new Date(first);
  start.setUTCDate(start.getUTCDate() - offset);
  return Array.from({ length: 42 }, (_, index) => {
    const cell = new Date(start);
    cell.setUTCDate(cell.getUTCDate() + index);
    return cell.toISOString().slice(0, 10);
  });
}

const MODALITY_LABEL: Record<string, string> = {
  retiro_tienda: 'Retiro en yarda',
  envio_domicilio: 'Envío a domicilio',
};
const MODALITY_SHORT: Record<string, string> = {
  retiro_tienda: 'Yarda',
  envio_domicilio: 'Envío',
};
const statusLabel = (value?: string | null) => {
  if (!value) return '';
  return ORDER_STATUS_LABELS[value as keyof typeof ORDER_STATUS_LABELS] || value;
};
const appointmentsCountLabel = (count: number) => `${count} ${count === 1 ? 'cita confirmada' : 'citas confirmadas'}`;

export const DeliveryCalendarView: React.FC<DeliveryCalendarViewProps> = ({ onSelectOrder }) => {
  const initialToday = businessDate(new Date());
  const [today, setToday] = useState(initialToday);
  const [monthKey, setMonthKey] = useState(monthKeyOf(initialToday));
  const [data, setData] = useState<CalendarResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [modality, setModality] = useState<'all' | 'retiro_tienda' | 'envio_domicilio'>('all');
  const [advisorId, setAdvisorId] = useState('');
  const [selectedDate, setSelectedDate] = useState<string>(initialToday);

  useEffect(() => {
    let cancelled = false;
    const { from, to } = monthRange(monthKey);
    setLoading(true);
    setError('');
    apiFetch(`/deliveries/calendar?from=${from}&to=${to}`)
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.message || 'No se pudo cargar el calendario de entregas.');
        }
        return res.json();
      })
      .then((payload: CalendarResponse) => {
        if (cancelled) return;
        setData(payload);
        if (payload.today) setToday(payload.today);
        const firstAppointmentDate = (payload.appointments || [])
          .map((item) => item.appointmentDate)
          .filter((date) => date.startsWith(monthKey))
          .sort()[0];
        setSelectedDate((current) => (current.startsWith(monthKey) ? current : firstAppointmentDate || `${monthKey}-01`));
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'No se pudo cargar el calendario de entregas.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [monthKey, reloadKey]);

  const advisors = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of [...(data?.appointments || []), ...(data?.pending || [])]) {
      if (item.advisorId) map.set(String(item.advisorId), item.advisorName || 'Asesor');
    }
    return [...map.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [data]);

  const visibleAppointments = useMemo(() => {
    return (data?.appointments || []).filter((item) => {
      if (modality !== 'all' && item.modality !== modality) return false;
      if (advisorId && String(item.advisorId || '') !== advisorId) return false;
      return true;
    });
  }, [data, modality, advisorId]);

  const visiblePending = useMemo(() => {
    return (data?.pending || []).filter((item) => {
      if (modality !== 'all' && item.modality !== modality) return false;
      if (advisorId && String(item.advisorId || '') !== advisorId) return false;
      return true;
    });
  }, [data, modality, advisorId]);

  const appointmentsByDate = useMemo(() => {
    const map = new Map<string, CalendarAppointment[]>();
    for (const item of visibleAppointments) {
      const list = map.get(item.appointmentDate) || [];
      list.push(item);
      map.set(item.appointmentDate, list);
    }
    return map;
  }, [visibleAppointments]);

  const holidaysByDate = useMemo(() => {
    const map = new Map<string, string>();
    for (const holiday of data?.holidays || []) map.set(holiday.holidayDate, holiday.name);
    return map;
  }, [data]);

  const days = useMemo(() => buildMonthDays(monthKey), [monthKey]);
  const selectedDayAppointments = appointmentsByDate.get(selectedDate) || [];
  const selectedHoliday = holidaysByDate.get(selectedDate) || '';
  const monthHolidays = useMemo(
    () => (data?.holidays || []).filter((holiday) => holiday.holidayDate.startsWith(monthKey)).sort((a, b) => a.holidayDate.localeCompare(b.holidayDate)),
    [data, monthKey]
  );

  const goPrev = useCallback(() => {
    setMonthKey((current) => shiftMonth(current, -1));
  }, []);
  const goNext = useCallback(() => {
    setMonthKey((current) => shiftMonth(current, 1));
  }, []);
  const goToday = useCallback(() => {
    const key = monthKeyOf(today);
    setMonthKey(key);
    setSelectedDate(today);
  }, [today]);

  const todayMonth = monthKeyOf(today);

  return (
    <div className="radar-view horizon-view space-y-3">
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4 sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <p className="text-[11px] font-mono font-bold uppercase tracking-wider text-[var(--text-muted)]">Agenda operativa · Carolina del Norte (ET)</p>
            <h1 className="mt-1 text-xl sm:text-2xl font-black text-[var(--text-heading)]">{monthLabel(monthKey)}</h1>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              {appointmentsCountLabel(visibleAppointments.length)} · {visiblePending.length} en espera de confirmación de fecha y hora
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1">
              <button type="button" onClick={goPrev} aria-label="Mes anterior" className="rounded-lg px-2.5 py-1.5 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-card)]">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] leading-none">chevron_left</span>
              </button>
              <button type="button" onClick={goToday} className={`rounded-lg px-3 py-1.5 text-xs font-bold ${monthKey === todayMonth ? 'bg-[var(--bg-card)] text-[var(--text-heading)]' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-card)]'}`}>
                Hoy
              </button>
              <button type="button" onClick={goNext} aria-label="Mes siguiente" className="rounded-lg px-2.5 py-1.5 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-card)]">
                <span aria-hidden="true" className="material-symbols-outlined text-[18px] leading-none">chevron_right</span>
              </button>
            </div>
            <select
              aria-label="Filtrar por modalidad"
              value={modality}
              onChange={(event) => setModality(event.target.value as typeof modality)}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-bold text-[var(--text-secondary)]"
            >
              <option value="all">Todas las modalidades</option>
              <option value="retiro_tienda">Retiro en yarda</option>
              <option value="envio_domicilio">Envío a domicilio</option>
            </select>
            <select
              aria-label="Filtrar por asesor"
              value={advisorId}
              onChange={(event) => setAdvisorId(event.target.value)}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-bold text-[var(--text-secondary)]"
            >
              <option value="">Todos los asesores</option>
              {advisors.map((advisor) => (
                <option key={advisor.id} value={advisor.id}>{advisor.name}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setReloadKey((v) => v + 1)}
              className="rounded-xl border border-[var(--border-subtle)] px-3 py-2 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]"
            >
              Actualizar
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-2xl border border-amber-500/50 bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-200">
          <p className="font-bold">No se pudo cargar el calendario de entregas.</p>
          <p className="mt-1">{error}</p>
          <button type="button" onClick={() => setReloadKey((v) => v + 1)} className="mt-2 rounded-xl border border-amber-500/60 px-3 py-1.5 text-xs font-bold hover:bg-amber-500/20">
            Reintentar
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[1fr_340px]">
        <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3 sm:p-4" aria-label="Calendario mensual de entregas">
          {loading && !data ? (
            <div className="flex min-h-[320px] items-center justify-center text-sm text-[var(--text-secondary)]">Cargando calendario…</div>
          ) : (
            <>
              {monthHolidays.length > 0 && (
                <div className="mb-2 flex flex-wrap gap-1.5">
                  {monthHolidays.map((holiday) => (
                    <span
                      key={holiday.holidayDate}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:text-amber-200"
                    >
                      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                      {formatDateEt(holiday.holidayDate)} · {holiday.name}
                    </span>
                  ))}
                </div>
              )}
              <div className="hidden md:grid md:grid-cols-7 md:gap-1.5">
                {['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'].map((label) => (
                  <div key={label} className="pb-1 text-center text-[10.5px] font-mono font-bold uppercase tracking-wider text-[var(--text-muted)]">{label}</div>
                ))}
              </div>
              <div className="hidden md:grid md:grid-cols-7 md:gap-1.5" role="grid" aria-label={`Días de ${monthLabel(monthKey)}`}>
                {days.map((date) => {
                  const inMonth = date.slice(0, 7) === monthKey;
                  const dayAppointments = appointmentsByDate.get(date) || [];
                  const isToday = date === today;
                  const isSelected = date === selectedDate;
                  const holidayName = holidaysByDate.get(date);
                  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
                  const isSunday = weekday === 0;
                  return (
                    <div
                      key={date}
                      role="gridcell"
                      onClick={() => setSelectedDate(date)}
                      aria-label={`${formatDateEt(date)}${holidayName ? `, feriado ${holidayName}` : ''}, ${dayAppointments.length} cita(s)`}
                      className={`min-h-[112px] rounded-xl border p-1.5 text-left align-top transition ${
                        isSelected ? 'border-cyan-500 ring-1 ring-cyan-500/40' : 'border-[var(--border-subtle)]'
                      } ${
                        !inMonth ? 'bg-[var(--bg-primary)]' : isSunday ? 'bg-[var(--bg-surface)]' : 'bg-[var(--bg-card)]'
                      } hover:border-cyan-500/60`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <button
                          type="button"
                          onClick={(event) => { event.stopPropagation(); setSelectedDate(date); }}
                          aria-label={`Seleccionar día ${formatDateEt(date)}`}
                          className={`inline-flex h-5 min-w-5 cursor-pointer items-center justify-center rounded-md px-1 text-[11px] font-black ${
                            isToday ? 'bg-cyan-500 text-white' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]'
                          }`}
                        >
                          {dayNumber(date)}
                        </button>
                        {holidayName && (
                          <span className="min-w-0 max-w-[76px] truncate rounded-md border border-amber-500/40 bg-amber-500/10 px-1 py-0.5 text-[9px] font-bold text-amber-700 dark:text-amber-300" title={holidayName}>
                            {holidayName}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 space-y-1">
                        {dayAppointments.slice(0, 3).map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            onClick={(event) => { event.stopPropagation(); onSelectOrder(item.id); }}
                            className="w-full cursor-pointer rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1 text-left transition hover:border-cyan-500/60 hover:bg-[var(--bg-card)]"
                            title={`${item.code} · ${item.customerName} · ${item.advisorName} · ${MODALITY_LABEL[item.modality]} · ${statusLabel(item.status)}`}
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="truncate text-[10px] font-black text-[var(--text-heading)]">{formatTimeEt(item.appointmentTime)}</span>
                              <span className="shrink-0 rounded bg-cyan-500/15 px-1 text-[8.5px] font-black uppercase text-cyan-800 dark:text-cyan-200">
                                {MODALITY_SHORT[item.modality] || MODALITY_LABEL[item.modality]}
                              </span>
                            </div>
                            <p className="truncate font-mono text-[10px] font-black text-[var(--text-heading)]">{item.code}</p>
                            <p className="truncate text-[9.5px] text-[var(--text-secondary)]">{item.customerName}</p>
                            <p className="truncate text-[9px] text-[var(--text-muted)]">{item.advisorName}</p>
                          </button>
                        ))}
                        {dayAppointments.length > 3 && (
                          <button
                            type="button"
                            onClick={(event) => { event.stopPropagation(); setSelectedDate(date); }}
                            className="w-full rounded-md px-1 py-0.5 text-left text-[9.5px] font-bold text-cyan-700 hover:bg-cyan-500/10 dark:text-cyan-300 cursor-pointer"
                          >
                            +{dayAppointments.length - 3} más · ver día
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="space-y-3 md:hidden">
                <div>
                  <div className="grid grid-cols-7 gap-1 pb-1">
                    {['L', 'M', 'X', 'J', 'V', 'S', 'D'].map((label, index) => (
                      <div key={`${label}-${index}`} className="text-center text-[10px] font-mono font-bold uppercase text-[var(--text-muted)]">{label}</div>
                    ))}
                  </div>
                  <div className="grid grid-cols-7 gap-1" role="grid" aria-label={`Días de ${monthLabel(monthKey)}`}>
                    {days.map((date) => {
                      const inMonth = date.slice(0, 7) === monthKey;
                      const dayAppointments = appointmentsByDate.get(date) || [];
                      const isToday = date === today;
                      const isSelected = date === selectedDate;
                      const holidayName = holidaysByDate.get(date);
                      const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
                      const isSunday = weekday === 0;
                      return (
                        <button
                          key={date}
                          type="button"
                          role="gridcell"
                          onClick={() => setSelectedDate(date)}
                          aria-label={`${formatDateEt(date)}${holidayName ? `, feriado ${holidayName}` : ''}, ${appointmentsCountLabel(dayAppointments.length)}`}
                          aria-selected={isSelected}
                          className={`flex min-h-[46px] flex-col items-center justify-center rounded-lg border py-1 transition ${
                            isSelected ? 'border-cyan-500 bg-cyan-500/10 ring-1 ring-cyan-500/40' : holidayName ? 'border-amber-500/40 bg-amber-500/5' : 'border-[var(--border-subtle)]'
                          } ${
                            !inMonth ? 'bg-[var(--bg-primary)]' : isSunday ? 'bg-[var(--bg-surface)]' : 'bg-[var(--bg-card)]'
                          }`}
                        >
                          <span className={`inline-flex h-5 min-w-5 items-center justify-center rounded-md px-1 text-[11px] font-black ${
                            isToday ? 'bg-cyan-500 text-white' : 'text-[var(--text-secondary)]'
                          }`}>
                            {dayNumber(date)}
                          </span>
                          <span className="mt-0.5 flex h-3 items-center gap-0.5">
                            {holidayName && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" title={holidayName} />}
                            {dayAppointments.length > 0 && (
                              <span className="rounded-full bg-cyan-600 px-1 text-[8px] font-black leading-3 text-white">{dayAppointments.length}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <p className="mt-2 flex flex-wrap items-center gap-3 text-[10px] text-[var(--text-muted)]">
                    <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-amber-500" /> Feriado</span>
                    <span className="inline-flex items-center gap-1"><span className="inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-cyan-600 px-1 text-[8px] font-black text-white">1</span> Citas confirmadas</span>
                  </p>
                </div>

                <div>
                  <p className="mb-2 text-[11px] font-mono font-bold uppercase tracking-wider text-[var(--text-muted)]">Entregas confirmadas del mes</p>
                  {visibleAppointments.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-sm text-[var(--text-secondary)]">
                      No hay entregas confirmadas en este mes.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {visibleAppointments.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => onSelectOrder(item.id)}
                          className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-left"
                        >
                          <p className="text-xs font-black text-[var(--text-heading)]">{formatDateEt(item.appointmentDate)} · {formatTimeEt(item.appointmentTime)}</p>
                          <p className="mt-1 text-sm font-bold text-[var(--text-heading)]">{item.code} · {item.customerName}</p>
                          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">{item.advisorName} · {MODALITY_LABEL[item.modality]}</p>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </section>

        <aside className="space-y-3">
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4" aria-label="Detalle del día seleccionado">
            <h2 className="text-sm font-black text-[var(--text-heading)]">{formatDateEt(selectedDate) || selectedDate}</h2>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">{appointmentsCountLabel(selectedDayAppointments.length)}</p>
            {selectedHoliday && (
              <div className="mt-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2">
                <p className="text-[11px] font-black text-amber-800 dark:text-amber-200">Feriado · {selectedHoliday}</p>
                <p className="mt-0.5 text-[10px] text-amber-700 dark:text-amber-300">Día no laborable en Carolina del Norte.</p>
              </div>
            )}
            {selectedDayAppointments.length === 0 ? (
              <p className="mt-3 rounded-xl border border-dashed border-[var(--border-subtle)] p-3 text-xs text-[var(--text-secondary)]">
                Sin entregas confirmadas para este día.
              </p>
            ) : (
              <ul className="mt-3 space-y-2">
                {selectedDayAppointments.map((item) => (
                  <li key={item.id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-black text-[var(--text-heading)]">{item.code}</p>
                        <p className="truncate text-xs text-[var(--text-secondary)]">{item.customerName}</p>
                        <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">{item.advisorName} · {MODALITY_LABEL[item.modality]}</p>
                        <p className="mt-1 text-[11px] font-bold text-[var(--text-primary)]">Hora estimada: {formatTimeEt(item.appointmentTime)} (ET)</p>
                        <p className="text-[11px] text-[var(--text-muted)]">{item.mainPart}{item.vehicle?.year ? ` · ${item.vehicle.year} ${item.vehicle.make || ''} ${item.vehicle.model || ''}` : ''}</p>
                        {item.status && <p className="mt-0.5 text-[11px] font-semibold text-cyan-700 dark:text-cyan-300">Estatus: {statusLabel(item.status)}</p>}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onSelectOrder(item.id)}
                      className="mt-2 w-full rounded-lg bg-[var(--brand-solid)] px-3 py-1.5 text-xs font-bold text-white hover:opacity-90"
                    >
                      Ver orden
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-4" aria-label="Pendientes de confirmación de fecha y hora">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-black text-[var(--text-heading)]">En espera de confirmación</h2>
              <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">{visiblePending.length}</span>
            </div>
            <p className="mt-1 text-[11px] text-[var(--text-muted)]">Estas órdenes no tienen fecha y hora completas; no aparecen en el calendario ni generan aviso.</p>
            {visiblePending.length === 0 ? (
              <p className="mt-3 rounded-xl border border-dashed border-[var(--border-subtle)] p-3 text-xs text-[var(--text-secondary)]">
                No hay citas pendientes de confirmar.
              </p>
            ) : (
              <ul className="mt-3 space-y-2">
                {visiblePending.map((item) => (
                  <li key={item.id} className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3">
                    <p className="text-xs font-black text-[var(--text-heading)]">{item.code} · {item.customerName}</p>
                    <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">{item.advisorName} · {MODALITY_LABEL[item.modality]}</p>
                    {(item.appointmentDate || item.appointmentTime) && (
                      <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                        Tentativa: {item.appointmentDate ? formatDateEt(item.appointmentDate) : 'sin fecha'}{item.appointmentTime ? ` · ${formatTimeEt(item.appointmentTime)}` : ' · sin hora'}
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={() => onSelectOrder(item.id)}
                      className="mt-2 w-full rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]"
                    >
                      Completar cita
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
};
