import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  InterchangeCurationCounts,
  InterchangeCurationDetail,
  InterchangeCurationFilter,
  InterchangeCurationRow,
  InterchangeCurationVehicle,
} from '../types';
import { MAKE_MODEL_MAP } from '../data/vehicleData';
import { apiFetch } from '../services/apiFetch';

const fieldClass =
  'rounded-xl border border-[var(--border-color)] bg-[var(--bg-card)] px-3 py-2 text-xs text-[var(--text-primary)] focus:outline-none focus:border-[var(--brand)] transition-colors';
const buttonClass =
  'cyber-btn-secondary rounded-xl px-3.5 py-2 text-xs font-bold disabled:opacity-50 cursor-pointer transition-all';

const FILTERS: { id: InterchangeCurationFilter; label: string }[] = [
  { id: 'pending', label: 'Pendientes' },
  { id: 'captured', label: 'Capturadas' },
  { id: 'all', label: 'Todas' },
];

interface DraftVehicle {
  key: string;
  make: string;
  model: string;
  yearFrom: string;
  yearTo: string;
  notes: string;
}

const newDraftKey = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const currentYear = () => new Date().getFullYear();

const toDraft = (vehicles: InterchangeCurationVehicle[]): DraftVehicle[] =>
  vehicles.map((vehicle, index) => ({
    key: `${newDraftKey()}-${index}`,
    make: vehicle.make,
    model: vehicle.model,
    yearFrom: String(vehicle.yearFrom),
    yearTo: String(vehicle.yearTo),
    notes: vehicle.notes || '',
  }));

const emptyDraft = (): DraftVehicle => ({
  key: newDraftKey(),
  make: '',
  model: '',
  yearFrom: String(currentYear()),
  yearTo: String(currentYear()),
  notes: '',
});

const formatVehicle = (row: InterchangeCurationRow) =>
  [row.year ?? '', row.make, row.model].filter(Boolean).join(' ') || 'Vehículo sin datos';

const formatDate = (iso: string | null) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('es-MX', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
};

export const InterchangeView: React.FC = () => {
  const [rows, setRows] = useState<InterchangeCurationRow[]>([]);
  const [counts, setCounts] = useState<InterchangeCurationCounts>({ total: 0, captured: 0 });
  const [filter, setFilter] = useState<InterchangeCurationFilter>('pending');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [navRows, setNavRows] = useState<InterchangeCurationRow[]>([]);
  const [detail, setDetail] = useState<InterchangeCurationDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [draft, setDraft] = useState<DraftVehicle[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [message, setMessage] = useState('');
  const [vinDecode, setVinDecode] = useState<{ status: 'idle' | 'loading' | 'success' | 'error'; summary: string }>({
    status: 'idle',
    summary: '',
  });

  const listGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const rowsRef = useRef<InterchangeCurationRow[]>([]);
  rowsRef.current = rows;
  const makeOptions = useMemo(() => Object.keys(MAKE_MODEL_MAP).sort(), []);

  const loadList = useCallback(async () => {
    const generation = ++listGeneration.current;
    setLoading(true);
    try {
      const allRows: InterchangeCurationRow[] = [];
      let offset = 0;
      let nextCounts: InterchangeCurationCounts = { total: 0, captured: 0 };
      for (let page = 0; page < 10; page += 1) {
        const params = new URLSearchParams({ limit: '200', offset: String(offset), filter });
        if (search.trim()) params.set('q', search.trim());
        const response = await apiFetch(`/interchange/orders?${params.toString()}`);
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.message || 'No se pudieron cargar las ventas del histórico.');
        if (generation !== listGeneration.current) return;
        allRows.push(...(body.orders || []));
        nextCounts = body.counts || nextCounts;
        if (!body.nextOffset) break;
        offset = body.nextOffset;
      }
      setRows(allRows);
      setCounts(nextCounts);
      setLoadError('');
    } catch (error) {
      if (generation !== listGeneration.current) return;
      setLoadError(error instanceof Error ? error.message : 'No se pudieron cargar las ventas del histórico.');
    } finally {
      if (generation === listGeneration.current) setLoading(false);
    }
  }, [filter, search]);

  useEffect(() => {
    const timeout = setTimeout(() => { void loadList(); }, 250);
    return () => clearTimeout(timeout);
    // Solo recarga cuando cambia el filtro o la búsqueda.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, search]);

  const openRow = useCallback(async (row: InterchangeCurationRow, keepNavigation = false) => {
    const generation = ++detailGeneration.current;
    if (!keepNavigation) setNavRows(rowsRef.current);
    setSelectedId(row.id);
    setDetail(null);
    setDraft([emptyDraft()]);
    setSaveError('');
    setMessage('');
    setDetailLoading(true);
    try {
      const response = await apiFetch(`/interchange/orders/${encodeURIComponent(row.id)}`);
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message || 'No se pudo abrir la orden.');
      if (generation !== detailGeneration.current) return;
      const nextDetail = body as InterchangeCurationDetail;
      setDetail(nextDetail);
      const vehicles = nextDetail.entry?.compatibleVehicles ?? [];
      setDraft(vehicles.length ? toDraft(vehicles) : [emptyDraft()]);
    } catch (error) {
      if (generation !== detailGeneration.current) return;
      setSaveError(error instanceof Error ? error.message : 'No se pudo abrir la orden.');
    } finally {
      if (generation === detailGeneration.current) setDetailLoading(false);
    }
  }, []);

  const closeDetail = useCallback(() => {
    detailGeneration.current += 1;
    setSelectedId(null);
    setDetail(null);
    setDraft([]);
    setSaveError('');
    setMessage('');
  }, []);

  useEffect(() => {
    const vin = (detail?.vehicle.vin ?? '').trim().toUpperCase();
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) {
      setVinDecode({ status: 'idle', summary: '' });
      return;
    }
    let cancelled = false;
    setVinDecode({ status: 'loading', summary: '' });
    fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${encodeURIComponent(vin)}?format=json`)
      .then((response) => {
        if (!response.ok) throw new Error('NHTSA no respondió');
        return response.json();
      })
      .then((payload: { Results?: Array<Record<string, string>> }) => {
        if (cancelled) return;
        const result = payload.Results?.[0];
        const parts: string[] = [];
        if (result?.EngineModel) parts.push(result.EngineModel);
        if (result?.DisplacementL && Number(result.DisplacementL) > 0) parts.push(`${Number(result.DisplacementL).toFixed(1)}L`);
        if (result?.EngineCylinders) parts.push(`${result.EngineCylinders} cil.`);
        setVinDecode(
          parts.length ? { status: 'success', summary: parts.join(' · ') } : { status: 'error', summary: 'sin datos de motor' },
        );
      })
      .catch(() => {
        if (!cancelled) setVinDecode({ status: 'error', summary: 'no se pudo consultar' });
      });
    return () => {
      cancelled = true;
    };
  }, [detail?.vehicle.vin]);

  const selectedIndex = selectedId ? navRows.findIndex((row) => row.id === selectedId) : -1;
  const previousRow = selectedIndex > 0 ? navRows[selectedIndex - 1] : null;
  const nextRow = selectedIndex >= 0 && selectedIndex < navRows.length - 1 ? navRows[selectedIndex + 1] : null;

  const updateDraft = (key: string, patch: Partial<DraftVehicle>) => {
    setDraft((previous) => previous.map((vehicle) => (vehicle.key === key ? { ...vehicle, ...patch } : vehicle)));
  };

  const removeDraft = (key: string) => {
    setDraft((previous) => previous.filter((vehicle) => vehicle.key !== key));
  };

  const addDraft = () => {
    const baseYear = detail?.vehicle.year ?? currentYear();
    setDraft((previous) => [
      ...previous,
      { key: newDraftKey(), make: '', model: '', yearFrom: String(baseYear), yearTo: String(baseYear), notes: '' },
    ]);
  };

  const saveEntry = async (advance: boolean) => {
    if (!detail || !selectedId) return;
    setSaveError('');
    setMessage('');
    const invalid = draft.some((vehicle) => {
      const hasAny = vehicle.make.trim() || vehicle.model.trim() || vehicle.notes.trim();
      const from = Number.parseInt(vehicle.yearFrom, 10);
      const to = Number.parseInt(vehicle.yearTo, 10);
      const yearsOk = Number.isInteger(from) && Number.isInteger(to) && from >= 1900 && from <= 2100 && to >= 1900 && to <= 2100;
      return hasAny && (!vehicle.make.trim() || !vehicle.model.trim() || !yearsOk);
    });
    if (invalid) {
      setSaveError('Completa marca, modelo y años en todas las filas que tengan datos.');
      return;
    }
    const payload = draft
      .filter((vehicle) => vehicle.make.trim() && vehicle.model.trim())
      .map((vehicle) => {
        const from = Number.parseInt(vehicle.yearFrom, 10);
        const to = Number.parseInt(vehicle.yearTo, 10);
        return {
          make: vehicle.make.trim(),
          model: vehicle.model.trim(),
          yearFrom: Math.min(from, to),
          yearTo: Math.max(from, to),
          ...(vehicle.notes.trim() ? { notes: vehicle.notes.trim() } : {}),
        };
      });

    const wasCaptured = detail.captured;
    const nextTarget = nextRow;
    setSaving(true);
    try {
      const response = await apiFetch(`/interchange/orders/${encodeURIComponent(selectedId)}`, {
        method: 'PUT',
        body: JSON.stringify({ compatibleVehicles: payload }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.message || 'No se pudo guardar la captura.');
      const updated = body as InterchangeCurationDetail;
      setDetail(updated);
      setDraft((updated.entry?.compatibleVehicles ?? []).length
        ? toDraft(updated.entry!.compatibleVehicles as InterchangeCurationVehicle[])
        : [emptyDraft()]);
      setCounts((previous) => (wasCaptured ? previous : { ...previous, captured: previous.captured + 1 }));
      setRows((previous) => {
        const updatedRows = previous.map((row) => (row.id === selectedId
          ? { ...row, captured: true, vehicleCount: payload.length, updatedAt: updated.entry?.updatedAt ?? new Date().toISOString() }
          : row));
        return filter === 'pending' ? updatedRows.filter((row) => row.id !== selectedId) : updatedRows;
      });
      if (advance && nextTarget) {
        await openRow(nextTarget, true);
        setMessage('Captura guardada. Abriendo la siguiente orden.');
        return;
      }
      setMessage(payload.length
        ? `Captura guardada · ${payload.length} ${payload.length === 1 ? 'vehículo compatible' : 'vehículos compatibles'}.`
        : 'Orden marcada como revisada sin vehículos compatibles.');
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'No se pudo guardar la captura.');
    } finally {
      setSaving(false);
    }
  };

  const progressPercent = counts.total > 0 ? Math.round((counts.captured / counts.total) * 100) : 0;

  if (selectedId) {
    return (
      <div className="flex flex-col gap-3 animate-fade-in">
        <div className="horizon-card p-3 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="button" onClick={closeDetail} className={buttonClass}>
              ← Volver a la lista
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => previousRow && void openRow(previousRow)}
                disabled={!previousRow || saving}
                className={buttonClass}
              >
                Anterior
              </button>
              <button
                type="button"
                onClick={() => nextRow && void openRow(nextRow)}
                disabled={!nextRow || saving}
                className={buttonClass}
              >
                Siguiente
              </button>
            </div>
          </div>
        </div>

        {detailLoading && !detail && (
          <div className="horizon-card p-6 text-center text-xs text-[var(--text-secondary)]">Cargando orden…</div>
        )}

        {detail && (
          <>
            <div className="horizon-card p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-[10px] font-black tracking-[0.18em] uppercase text-[var(--text-secondary)]">Orden vendida</p>
                  <h2 className="text-lg font-black mt-1 font-mono">{detail.code}</h2>
                  <p className="text-sm font-bold mt-1">{formatVehicle(detailRowBase(detail))}</p>
                </div>
                <span
                  className={`px-2 py-1 rounded-lg border text-[10px] font-black uppercase tracking-wider ${
                    detail.captured
                      ? 'border-[var(--positive)] bg-[var(--bg-card-subtle)] text-[var(--positive)]'
                      : 'border-[var(--border-color)] bg-[var(--bg-card-subtle)] text-[var(--text-secondary)]'
                  }`}
                >
                  {detail.captured
                    ? `Capturada · ${detail.entry?.compatibleVehicles.length ?? 0} ${(detail.entry?.compatibleVehicles.length ?? 0) === 1 ? 'vehículo' : 'vehículos'}`
                    : 'Pendiente'}
                </span>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mt-4">
                <InfoField label="VIN" value={detail.vehicle.vin || '—'} mono />
                <InfoField label="Año" value={detail.vehicle.year ? String(detail.vehicle.year) : '—'} />
                <InfoField label="Marca" value={detail.vehicle.make || '—'} />
                <InfoField label="Modelo / Trim" value={[detail.vehicle.model, detail.vehicle.trim].filter(Boolean).join(' ') || '—'} />
                <InfoField label="Color" value={detail.vehicle.color || '—'} />
                <InfoField label="Millaje" value={detail.vehicle.mileage || '—'} />
                <InfoField label="Transmisión" value={detail.vehicle.transmission || '—'} />
                <InfoField label="Stock" value={detail.part.stockNumber || '—'} mono />
              </div>

              {detail.vehicle.vin && (
                <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px]">
                  <span className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-card-subtle)] px-2 py-1 font-bold">
                    Motor en VIN:{' '}
                    {detail.vehicle.engineDigit ? (
                      <>
                        <span className="font-mono font-black">{detail.vehicle.engineDigit.digit}</span>
                        <span className="text-[var(--text-secondary)]">
                          {' '}· {detail.vehicle.engineDigit.position}º dígito · {detail.vehicle.engineDigit.family}
                        </span>
                      </>
                    ) : (
                      <span className="text-[var(--text-secondary)]">posición desconocida para esta marca</span>
                    )}
                  </span>
                  {vinDecode.status === 'loading' && (
                    <span className="rounded-lg border border-[var(--border-color)] px-2 py-1 text-[var(--text-secondary)]">
                      vPIC: consultando…
                    </span>
                  )}
                  {(vinDecode.status === 'success' || vinDecode.status === 'error') && (
                    <span
                      className={`rounded-lg border border-[var(--border-color)] px-2 py-1 ${
                        vinDecode.status === 'error' ? 'text-[var(--text-secondary)]' : 'font-bold'
                      }`}
                    >
                      vPIC: {vinDecode.summary}
                    </span>
                  )}
                </div>
              )}

              <div className="mt-4 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] p-3">
                <p className="text-[10px] font-black tracking-[0.18em] uppercase text-[var(--text-secondary)]">Pieza vendida</p>
                <p className="text-sm font-bold mt-1">
                  {detail.part.type || 'Sin tipo'}
                  {detail.part.specs ? <span className="font-normal text-[var(--text-secondary)]"> · {detail.part.specs}</span> : null}
                </p>
                {detail.part.description ? (
                  <p className="text-xs text-[var(--text-secondary)] mt-2 whitespace-pre-wrap max-h-40 overflow-y-auto custom-scrollbar">
                    {detail.part.description}
                  </p>
                ) : (
                  <p className="text-xs text-[var(--text-secondary)] mt-2">Sin descripción registrada en la venta.</p>
                )}
              </div>
            </div>

            <div className="horizon-card p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-[10px] font-black tracking-[0.18em] uppercase text-[var(--text-secondary)]">Compatibilidad manual</p>
                  <h3 className="text-base font-black mt-1">Vehículos compatibles según Car-Part</h3>
                  <p className="text-xs text-[var(--text-secondary)] mt-1 max-w-2xl">
                    Registra cada vehículo compatible con sus años. Guardar sin filas deja la orden como revisada sin compatibles.
                  </p>
                </div>
                {detail.entry?.updatedAt && (
                  <span className="text-[10px] text-[var(--text-secondary)]">Última captura: {formatDate(detail.entry.updatedAt)}</span>
                )}
              </div>

              <div className="mt-4 flex flex-col gap-2">
                <div className="hidden md:grid md:grid-cols-[1.1fr_1.1fr_0.6fr_0.6fr_1.5fr_auto] gap-2 px-1 text-[10px] font-black uppercase tracking-wider text-[var(--text-secondary)]">
                  <span>Marca</span>
                  <span>Modelo</span>
                  <span>Año desde</span>
                  <span>Año hasta</span>
                  <span>Nota (opcional)</span>
                  <span aria-hidden="true" />
                </div>
                {draft.length === 0 && (
                  <p className="text-xs text-[var(--text-secondary)] py-3">Sin filas todavía. Usa “Agregar vehículo”.</p>
                )}
                {draft.map((vehicle, index) => {
                  const models = MAKE_MODEL_MAP[vehicle.make] || [];
                  const modelListId = `interchange-models-${vehicle.key}`;
                  return (
                    <div
                      key={vehicle.key}
                      className="grid grid-cols-2 md:grid-cols-[1.1fr_1.1fr_0.6fr_0.6fr_1.5fr_auto] gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] p-2 md:border-0 md:bg-transparent md:p-0"
                    >
                      <input
                        aria-label={`Marca fila ${index + 1}`}
                        list="interchange-makes"
                        value={vehicle.make}
                        onChange={(event) => updateDraft(vehicle.key, { make: event.target.value, model: '' })}
                        placeholder="Marca"
                        className={fieldClass}
                      />
                      <input
                        aria-label={`Modelo fila ${index + 1}`}
                        list={modelListId}
                        value={vehicle.model}
                        onChange={(event) => updateDraft(vehicle.key, { model: event.target.value })}
                        placeholder="Modelo"
                        className={fieldClass}
                      />
                      <datalist id={modelListId}>
                        {models.map((model) => <option key={model} value={model} />)}
                      </datalist>
                      <input
                        aria-label={`Año desde fila ${index + 1}`}
                        type="number"
                        min={1900}
                        max={currentYear() + 1}
                        value={vehicle.yearFrom}
                        onChange={(event) => updateDraft(vehicle.key, { yearFrom: event.target.value })}
                        className={fieldClass}
                      />
                      <input
                        aria-label={`Año hasta fila ${index + 1}`}
                        type="number"
                        min={1900}
                        max={currentYear() + 1}
                        value={vehicle.yearTo}
                        onChange={(event) => updateDraft(vehicle.key, { yearTo: event.target.value })}
                        className={fieldClass}
                      />
                      <input
                        aria-label={`Nota fila ${index + 1}`}
                        value={vehicle.notes}
                        maxLength={300}
                        onChange={(event) => updateDraft(vehicle.key, { notes: event.target.value })}
                        placeholder="Nota corta (opcional)"
                        className={fieldClass}
                      />
                      <button
                        type="button"
                        aria-label={`Eliminar fila ${index + 1}`}
                        onClick={() => removeDraft(vehicle.key)}
                        className={`${buttonClass} px-2.5`}
                      >
                        <span aria-hidden="true" className="material-symbols-outlined text-[17px]">delete</span>
                      </button>
                    </div>
                  );
                })}
                <datalist id="interchange-makes">
                  {makeOptions.map((make) => <option key={make} value={make} />)}
                </datalist>
              </div>

              {saveError && (
                <div role="alert" className="mt-3 rounded-xl border border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] px-3 py-2 text-xs text-[var(--state-urgency-text)]">
                  {saveError}
                </div>
              )}
              {message && (
                <div role="status" className="mt-3 rounded-xl border border-[var(--positive)] bg-[var(--bg-card-subtle)] px-3 py-2 text-xs text-[var(--positive)]">
                  {message}
                </div>
              )}

              <div className="mt-4 flex flex-wrap items-center gap-2">
                <button type="button" onClick={addDraft} disabled={saving} className={buttonClass}>
                  + Agregar vehículo
                </button>
                <div className="flex-1" />
                <button type="button" onClick={() => void saveEntry(false)} disabled={saving} className={buttonClass}>
                  {saving ? 'Guardando…' : 'Guardar'}
                </button>
                <button
                  type="button"
                  onClick={() => void saveEntry(true)}
                  disabled={saving || !nextRow}
                  className="cyber-btn-primary px-4 py-2 text-xs font-black disabled:opacity-50 cursor-pointer"
                >
                  {saving ? 'Guardando…' : 'Guardar y siguiente'}
                </button>
              </div>
            </div>
          </>
        )}

        {!detail && !detailLoading && saveError && (
          <div role="alert" className="horizon-card p-4 text-xs text-[var(--state-urgency-text)]">{saveError}</div>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 animate-fade-in">
      <div className="horizon-card p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[10px] font-black tracking-[0.18em] uppercase text-[var(--text-secondary)]">Administración</p>
            <h2 className="text-lg font-black mt-1">Interchange</h2>
            <p className="text-xs text-[var(--text-secondary)] mt-1 max-w-xl">
              Abre cada venta histórica, busca la pieza en Car-Part y registra los años, marcas y modelos compatibles. Esta base alimentará el interchange formal.
            </p>
          </div>
          <div className="text-right">
            <p className="text-2xl font-black text-[var(--brand)]">
              {counts.captured}<span className="text-sm text-[var(--text-secondary)]"> / {counts.total}</span>
            </p>
            <p className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Órdenes capturadas · {progressPercent}%</p>
          </div>
        </div>
        <div className="mt-3 h-1.5 rounded-full bg-[var(--bg-card-subtle)] overflow-hidden">
          <div className="h-full bg-[var(--brand)] transition-all" style={{ width: `${progressPercent}%` }} />
        </div>
      </div>

      <div className="horizon-card p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] p-1">
            {FILTERS.map((option) => (
              <button
                key={option.id}
                type="button"
                onClick={() => setFilter(option.id)}
                aria-pressed={filter === option.id}
                className={`px-3 py-1.5 rounded-lg text-[11px] font-black transition-colors cursor-pointer ${
                  filter === option.id
                    ? 'bg-[var(--brand)] text-white'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="flex-1 min-w-[180px]">
            <input
              aria-label="Buscar orden, VIN, marca, modelo o pieza"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Buscar orden, VIN, marca, modelo o pieza…"
              className={`${fieldClass} w-full`}
            />
          </div>
        </div>

        {loadError && (
          <div role="alert" className="mt-3 rounded-xl border border-[var(--state-urgency-border)] bg-[var(--state-urgency-tint)] px-3 py-2 text-xs text-[var(--state-urgency-text)]">
            {loadError}
          </div>
        )}

        <div className="mt-3 flex flex-col gap-1.5">
          {loading && rows.length === 0 && (
            <p className="text-xs text-[var(--text-secondary)] py-6 text-center">Cargando ventas del histórico…</p>
          )}
          {!loading && rows.length === 0 && !loadError && (
            <p className="text-xs text-[var(--text-secondary)] py-6 text-center">
              {filter === 'pending'
                ? 'No quedan órdenes pendientes con este filtro. Buen trabajo.'
                : 'No hay órdenes que coincidan con la búsqueda.'}
            </p>
          )}
          {rows.map((row) => (
            <button
              key={row.id}
              type="button"
              onClick={() => void openRow(row)}
              className="w-full text-left grid grid-cols-[1fr_auto] md:grid-cols-[auto_1.4fr_1.4fr_auto] items-center gap-2 md:gap-3 rounded-xl border border-[var(--border-color)] bg-[var(--bg-card-subtle)] px-3 py-2.5 hover:border-[var(--brand)] transition-colors cursor-pointer"
            >
              <span className="font-mono text-xs font-black text-[var(--text-primary)] md:w-40 md:truncate">{row.code}</span>
              <span className="hidden md:block text-xs font-bold truncate">{formatVehicle(row)}</span>
              <span className="hidden md:block text-xs text-[var(--text-secondary)] truncate">
                {row.partType || 'Sin pieza'}{row.productSpecs ? ` · ${row.productSpecs}` : ''}
              </span>
              <span className="flex items-center gap-2 justify-end">
                <span className="md:hidden text-[10px] text-[var(--text-secondary)] truncate max-w-[140px]">{formatVehicle(row)}</span>
                <span
                  className={`shrink-0 px-2 py-0.5 rounded-lg border text-[10px] font-black uppercase tracking-wider ${
                    row.captured
                      ? 'border-[var(--positive)] bg-[var(--bg-card)] text-[var(--positive)]'
                      : 'border-[var(--border-color)] bg-[var(--bg-card)] text-[var(--text-secondary)]'
                  }`}
                >
                  {row.captured ? `${row.vehicleCount} veh.` : 'Pendiente'}
                </span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};

const InfoField: React.FC<{ label: string; value: string; mono?: boolean }> = ({ label, value, mono }) => (
  <div>
    <p className="text-[10px] font-black uppercase tracking-wider text-[var(--text-secondary)]">{label}</p>
    <p className={`text-xs font-bold mt-0.5 break-words ${mono ? 'font-mono' : ''}`}>{value}</p>
  </div>
);

const detailRowBase = (detail: InterchangeCurationDetail) => ({
  id: detail.id,
  code: detail.code,
  status: detail.status,
  year: detail.vehicle.year,
  make: detail.vehicle.make,
  model: detail.vehicle.model,
  trim: detail.vehicle.trim,
  partType: detail.part.type,
  productSpecs: detail.part.specs,
  captured: detail.captured,
  vehicleCount: detail.entry?.compatibleVehicles.length ?? 0,
  updatedAt: detail.entry?.updatedAt ?? null,
});
