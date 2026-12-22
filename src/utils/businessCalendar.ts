export const BUSINESS_TIME_ZONE = 'America/New_York';
export const DEFAULT_DELIVERY_CUTOFF_HOUR = 14;

export interface ZonedParts {
  date: string;
  time: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}
export interface PromisedDeliveryWindow {
  from: string;
  date: string;
  cutoffHour: number;
}
export interface DeliveryPromiseState {
  state: 'upcoming' | 'today' | 'overdue';
  days: number;
  label: string;
}

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
function dateFormatter(timeZone: string) {
  let formatter = dateFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    dateFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export function zonedParts(value: Date | string, timeZone = BUSINESS_TIME_ZONE): ZonedParts {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Fecha inválida');
  const parts = dateFormatter(timeZone).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)?.value || 0);
  const year = get('year'); const month = get('month'); const day = get('day');
  const hour = get('hour'); const minute = get('minute');
  const dateText = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const timeText = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return {
    date: dateText, time: timeText, year, month, day, hour, minute,
    weekday: new Date(`${dateText}T12:00:00Z`).getUTCDay(),
  };
}

export const businessDate = (value: Date | string = new Date(), timeZone = BUSINESS_TIME_ZONE) => zonedParts(value, timeZone).date;
export const businessTime = (value: Date | string = new Date(), timeZone = BUSINESS_TIME_ZONE) => zonedParts(value, timeZone).time;

export function isValidDateText(value?: string | null): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
export function isValidTimeText(value?: string | null): value is string {
  return Boolean(value && /^([01]\d|2[0-3]):[0-5]\d$/.test(value));
}
export function normalizeTimeText(value?: string | null): string | null {
  if (!value) return null;
  const match = String(value).match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!match) return null;
  const hour = Number(match[1]); const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
/** Normaliza un valor DATE de MariaDB/mysql2 (Date o texto) a YYYY-MM-DD. */
export function dbDateText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    const iso = value.toISOString().slice(0, 10);
    return isValidDateText(iso) ? iso : null;
  }
  const match = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match && isValidDateText(match[1]) ? match[1] : null;
}

/** Normaliza un valor TIME de MariaDB/mysql2 (texto o Date) a HH:mm. */
export function dbTimeText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    return value.toISOString().slice(11, 16);
  }
  return normalizeTimeText(String(value).trim());
}

export function shiftDate(date: string, days: number): string {  const value = new Date(`${date}T12:00:00Z`);
  if (!Number.isFinite(value.getTime())) throw new Error('Fecha inválida');
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
export function weekdayOf(date: string) {
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}
export function isBusinessDay(date: string, holidays: Iterable<string> = []) {
  const weekday = weekdayOf(date);
  if (weekday === 0) return false;
  const holidaySet = holidays instanceof Set ? holidays : new Set(holidays);
  return !holidaySet.has(date);
}
export function nextBusinessDay(date: string, holidays: Iterable<string> = [], includeSame = false): string {
  const holidaySet = holidays instanceof Set ? holidays : new Set(holidays);
  let current = date;
  if (includeSame && isBusinessDay(current, holidaySet)) return current;
  for (let guard = 0; guard < 400; guard++) {
    current = shiftDate(current, 1);
    if (isBusinessDay(current, holidaySet)) return current;
  }
  throw new Error('No se encontró un día hábil próximo');
}
export function businessDaysBetween(start: string, end: string, holidays: Iterable<string> = []) {
  if (start === end) return 0;
  const direction = end > start ? 1 : -1;
  let current = start;
  let count = 0;
  for (let guard = 0; guard < 4000 && current !== end; guard++) {
    current = shiftDate(current, direction);
    if (isBusinessDay(current, holidays) && current !== start) count += direction;
  }
  return count;
}

/** Ventana prometida: día 2 y día 3 hábiles contados desde el día 0 según hora de corte local. */
export function computePromisedWindow(
  paidAt: Date | string,
  holidays: Iterable<string> = [],
  cutoffHour = DEFAULT_DELIVERY_CUTOFF_HOUR,
): PromisedDeliveryWindow {
  const holidaySet = holidays instanceof Set ? holidays : new Set(holidays);
  const parts = zonedParts(paidAt);
  const cutoffMinutes = Math.max(0, Math.min(24, cutoffHour)) * 60;
  const paidMinutes = parts.hour * 60 + parts.minute;
  let dayZero: string;
  if (isBusinessDay(parts.date, holidaySet) && paidMinutes < cutoffMinutes) {
    dayZero = parts.date;
  } else {
    dayZero = nextBusinessDay(parts.date, holidaySet);
  }
  const day1 = nextBusinessDay(dayZero, holidaySet);
  const day2 = nextBusinessDay(day1, holidaySet);
  const day3 = nextBusinessDay(day2, holidaySet);
  return { from: day2, date: day3, cutoffHour };
}

export function deliveryPromiseState(
  promisedFrom: string | null | undefined,
  promisedDate: string | null | undefined,
  today = businessDate(),
  holidays: Iterable<string> = [],
): DeliveryPromiseState | null {
  if (!isValidDateText(promisedDate)) return null;
  if (today > promisedDate) {
    const days = Math.max(1, businessDaysBetween(promisedDate, today, holidays));
    return { state: 'overdue', days, label: `Entrega prometida vencida hace ${days} ${days === 1 ? 'día' : 'días'}` };
  }
  if (today === promisedDate || (isValidDateText(promisedFrom) && today >= promisedFrom && today <= promisedDate)) {
    return { state: 'today', days: 0, label: 'Entrega hoy' };
  }
  const days = Math.max(1, businessDaysBetween(today, promisedDate, holidays));
  return { state: 'upcoming', days, label: `Entrega en ${days} ${days === 1 ? 'día' : 'días'} hábil${days === 1 ? '' : 'es'}` };
}

export function formatTimeEt(time?: string | null) {
  const normalized = normalizeTimeText(time);
  if (!normalized) return '';
  const [hourText, minute] = normalized.split(':');
  const hour = Number(hourText);
  const suffix = hour < 12 ? 'a. m.' : 'p. m.';
  const display = hour % 12 === 0 ? 12 : hour % 12;
  return `${display}:${minute} ${suffix}`;
}
export function formatDateEt(date?: string | null) {
  if (!isValidDateText(date)) return '';
  return new Intl.DateTimeFormat('es-MX', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })
    .format(new Date(`${date}T12:00:00Z`));
}
export function validateAppointmentInput(input: {
  status: 'confirmed' | 'pending_confirmation';
  date?: string | null;
  time?: string | null;
  today: string;
}) {
  const date = input.date || null;
  const time = input.time ? normalizeTimeText(input.time) : null;
  if (input.date && !isValidDateText(input.date)) throw new Error('Indica una fecha válida.');
  if (input.time && !time) throw new Error('Indica una hora válida en formato HH:mm.');
  if (input.status === 'confirmed') {
    if (!date || !time) throw new Error('La cita confirmada requiere fecha específica y hora estimada.');
    if (date < input.today) throw new Error('La fecha de la cita no puede ser anterior a hoy en Carolina del Norte.');
  }
  return { date, time };
}
