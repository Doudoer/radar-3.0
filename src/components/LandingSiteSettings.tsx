import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../services/apiFetch';

type SiteLang = 'es' | 'en';
type SiteCopy = Record<string, string>;

interface LandingSettingsResponse {
  defaultLanguage: SiteLang | null;
  copy: Record<SiteLang, SiteCopy>;
  updatedAt: string | null;
}

interface FieldDef {
  key: string;
  label: string;
  long?: boolean;
  hint?: string;
}

interface GroupDef {
  title: string;
  icon: string;
  fields: FieldDef[];
}

const LONG_FIELDS = new Set([
  'heroBody',
  'catalogBody',
  'vehiclesBody',
  'requestBody',
  'qualityBody',
  'warrantyBody',
  'footerTagline',
]);

const MAX_LENGTH_LONG = 1200;
const MAX_LENGTH_SHORT = 240;

const GROUPS: GroupDef[] = [
  {
    title: 'Marca y navegación',
    icon: 'storefront',
    fields: [
      { key: 'brandPrimary', label: 'Marca · primera palabra (texto blanco)' },
      { key: 'brandAccent', label: 'Marca · segunda parte (texto rojo)' },
      { key: 'metaTitle', label: 'Título de la pestaña del navegador', long: true },
      { key: 'navSignIn', label: 'Botón "Iniciar sesión"' },
    ],
  },
  {
    title: 'Portada',
    icon: 'home',
    fields: [
      { key: 'heroTitle', label: 'Titular principal' },
      { key: 'heroBody', label: 'Párrafo de portada', long: true },
      { key: 'heroBrowse', label: 'Botón "Ver piezas"' },
      { key: 'heroRequestUnlisted', label: 'Botón "Solicitar pieza"' },
      { key: 'heroHours', label: 'Horario en la portada', hint: 'Ej. Lun–Sáb 07:30–18:00' },
      { key: 'heroImageCaption', label: 'Pie de foto de la portada' },
      { key: 'heroMetric1Value', label: 'Garantía 1 · valor' },
      { key: 'heroMetric1Label', label: 'Garantía 1 · etiqueta' },
      { key: 'heroMetric2Value', label: 'Garantía 2 · valor' },
      { key: 'heroMetric2Label', label: 'Garantía 2 · etiqueta' },
      { key: 'heroMetric3Value', label: 'Garantía 3 · valor' },
      { key: 'heroMetric3Label', label: 'Garantía 3 · etiqueta' },
    ],
  },
  {
    title: 'Catálogo de piezas',
    icon: 'inventory_2',
    fields: [
      { key: 'catalogEyebrow', label: 'Antetítulo de sección' },
      { key: 'catalogTitle', label: 'Título de sección' },
      { key: 'catalogBody', label: 'Descripción de sección', long: true },
    ],
  },
  {
    title: 'Vehículos donantes',
    icon: 'directions_car',
    fields: [
      { key: 'vehiclesEyebrow', label: 'Antetítulo de sección' },
      { key: 'vehiclesTitle', label: 'Título de sección' },
      { key: 'vehiclesBody', label: 'Descripción de sección', long: true },
    ],
  },
  {
    title: 'Solicitudes y estándares',
    icon: 'fact_check',
    fields: [
      { key: 'requestEyebrow', label: 'Solicitudes · antetítulo' },
      { key: 'requestTitle', label: 'Solicitudes · título' },
      { key: 'requestBody', label: 'Solicitudes · descripción', long: true },
      { key: 'requestSubmit', label: 'Solicitudes · botón de envío' },
      { key: 'qualityEyebrow', label: 'Calidad · antetítulo' },
      { key: 'qualityTitle', label: 'Calidad · título' },
      { key: 'qualityBody', label: 'Calidad · descripción', long: true },
    ],
  },
  {
    title: 'Patio, horario y garantía',
    icon: 'location_on',
    fields: [
      { key: 'yardCounterTitle', label: 'Mostrador · título' },
      { key: 'yardCounterLine1', label: 'Mostrador · dirección (línea 1)' },
      { key: 'yardCounterLine2', label: 'Mostrador · dirección (línea 2)' },
      { key: 'yardCounterPhone', label: 'Mostrador · teléfono', hint: 'Ej. Mostrador de piezas: (555) 842-7710' },
      { key: 'hoursTitle', label: 'Horario · título' },
      { key: 'hoursWeekdays', label: 'Horario · etiqueta lunes–viernes' },
      { key: 'hoursWeekdaysTime', label: 'Horario · lunes–viernes' },
      { key: 'hoursSaturday', label: 'Horario · etiqueta sábado' },
      { key: 'hoursSaturdayTime', label: 'Horario · sábado' },
      { key: 'hoursSunday', label: 'Horario · etiqueta domingo' },
      { key: 'hoursClosed', label: 'Horario · domingo (valor)' },
      { key: 'warrantyTitle', label: 'Garantía · título' },
      { key: 'warrantyBody', label: 'Garantía · descripción', long: true },
    ],
  },
  {
    title: 'Pie de página',
    icon: 'bottom_navigation',
    fields: [{ key: 'footerTagline', label: 'Frase del pie de página', long: true }],
  },
];

const ALL_KEYS = GROUPS.flatMap((group) => group.fields.map((field) => field.key));

const sanitizeCopy = (raw: unknown): SiteCopy => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const copy: SiteCopy = {};
  for (const key of ALL_KEYS) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === 'string') copy[key] = value;
  }
  return copy;
};

const normalizeResponse = (raw: unknown): LandingSettingsResponse => {
  const data = (raw || {}) as Record<string, unknown>;
  const copyRaw = (data.copy || {}) as Record<string, unknown>;
  return {
    defaultLanguage: data.defaultLanguage === 'en' || data.defaultLanguage === 'es' ? data.defaultLanguage : null,
    copy: { es: sanitizeCopy(copyRaw.es), en: sanitizeCopy(copyRaw.en) },
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
  };
};

const compactCopy = (copy: SiteCopy): SiteCopy => {
  const out: SiteCopy = {};
  for (const [key, value] of Object.entries(copy)) {
    const trimmed = value.trim();
    if (trimmed) out[key] = trimmed;
  }
  return out;
};

const sameSettings = (a: LandingSettingsResponse, b: LandingSettingsResponse) =>
  a.defaultLanguage === b.defaultLanguage &&
  JSON.stringify(compactCopy(a.copy.es)) === JSON.stringify(compactCopy(b.copy.es)) &&
  JSON.stringify(compactCopy(a.copy.en)) === JSON.stringify(compactCopy(b.copy.en));

export function LandingSiteSettings() {
  const [lang, setLang] = useState<SiteLang>('es');
  const [saved, setSaved] = useState<LandingSettingsResponse | null>(null);
  const [draft, setDraft] = useState<LandingSettingsResponse | null>(null);
  const [defaultLanguage, setDefaultLanguage] = useState<'' | SiteLang>('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setFeedback(null);
    try {
      const response = await apiFetch('/settings/landing');
      if (!response.ok) throw new Error('No fue posible cargar el contenido del sitio.');
      const normalized = normalizeResponse(await response.json());
      setSaved(normalized);
      setDraft(normalized);
      setDefaultLanguage(normalized.defaultLanguage ?? '');
    } catch (error) {
      setFeedback({ type: 'error', text: error instanceof Error ? error.message : 'Error al cargar el sitio.' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const dirty = useMemo(() => {
    if (!saved || !draft) return false;
    return !sameSettings(saved, { ...draft, defaultLanguage: defaultLanguage || null });
  }, [saved, draft, defaultLanguage]);

  const customCount = useMemo(() => {
    if (!draft) return { es: 0, en: 0 };
    return {
      es: Object.values(compactCopy(draft.copy.es)).length,
      en: Object.values(compactCopy(draft.copy.en)).length,
    };
  }, [draft]);

  const updateField = (target: SiteLang, key: string, value: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      return { ...prev, copy: { ...prev.copy, [target]: { ...prev.copy[target], [key]: value } } };
    });
  };

  const clearField = (target: SiteLang, key: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const nextCopy = { ...prev.copy[target] };
      delete nextCopy[key];
      return { ...prev, copy: { ...prev.copy, [target]: nextCopy } };
    });
  };

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setFeedback(null);
    try {
      const response = await apiFetch('/settings/landing', {
        method: 'PUT',
        body: JSON.stringify({
          defaultLanguage: defaultLanguage || null,
          copy: { es: compactCopy(draft.copy.es), en: compactCopy(draft.copy.en) },
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.message || 'No fue posible guardar el contenido.');
      const normalized = normalizeResponse(body);
      setSaved(normalized);
      setDraft(normalized);
      setDefaultLanguage(normalized.defaultLanguage ?? '');
      setFeedback({ type: 'success', text: 'Contenido guardado. El sitio público muestra los cambios al recargar.' });
    } catch (error) {
      setFeedback({ type: 'error', text: error instanceof Error ? error.message : 'Error al guardar.' });
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    if (saved) {
      setDraft(saved);
      setDefaultLanguage(saved.defaultLanguage ?? '');
      setFeedback(null);
    }
  };

  const currentCopy = draft?.copy[lang] ?? {};

  return (
    <div className="space-y-5 pb-24">
      <div className="relative overflow-hidden rounded-3xl border border-cyan-500/25 bg-[#070c18]/90 p-5 shadow-[0_10px_30px_rgba(0,0,0,0.6)] backdrop-blur-2xl md:p-6">
        <div className="absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-cyan-400 to-transparent shadow-[0_0_8px_#22d3ee]" />
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-white">
              <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-cyan-400">language</span>
              Sitio web público
            </h3>
            <p className="mt-2 max-w-2xl text-xs leading-relaxed text-slate-400">
              Personaliza los textos de la página pública de la empresa. Los campos vacíos usan el texto por defecto del sitio.
              Los cambios se publican al instante en la próxima visita.
            </p>
          </div>
          <a
            href="/landing/"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-500/30 bg-[var(--bg-surface)] px-3 py-2 font-mono text-[11px] font-bold text-[var(--text-secondary)] hover:border-cyan-400 hover:text-white"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">open_in_new</span>
            Abrir sitio
          </a>
        </div>

        <div className="mt-5 grid gap-4 border-t border-cyan-500/15 pt-4 md:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-[11px] font-bold text-[var(--text-muted)]">
            Idioma por defecto para visitantes nuevos
            <select
              value={defaultLanguage}
              onChange={(event) => setDefaultLanguage(event.target.value as '' | SiteLang)}
              className="w-full rounded-xl border border-cyan-500/25 bg-[var(--bg-surface)] px-3 py-2 text-xs font-normal text-[var(--text-primary)] outline-none focus:border-cyan-400"
            >
              <option value="">Detección automática del navegador</option>
              <option value="es">Español</option>
              <option value="en">Inglés</option>
            </select>
          </label>
          <div className="flex items-end justify-start gap-2 md:justify-end">
            <span className="rounded-full border border-cyan-500/25 bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[10px] text-[var(--text-muted)]">
              ES personalizado: {customCount.es}
            </span>
            <span className="rounded-full border border-cyan-500/25 bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[10px] text-[var(--text-muted)]">
              EN personalizado: {customCount.en}
            </span>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" aria-label="Idioma del sitio" className="flex items-center gap-1 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-1">
          {(['es', 'en'] as SiteLang[]).map((option) => {
            const active = lang === option;
            return (
              <button
                key={option}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setLang(option)}
                className={`rounded-xl px-4 py-2 text-xs font-bold transition-colors cursor-pointer ${
                  active ? 'bg-[var(--brand-solid)] text-white' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface)]'
                }`}
              >
                {option === 'es' ? 'Español' : 'English'}
              </button>
            );
          })}
        </div>
        {saved?.updatedAt && (
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            Última actualización: {new Date(saved.updatedAt).toLocaleString('es-VE', { dateStyle: 'medium', timeStyle: 'short' })}
          </span>
        )}
      </div>

      {loading && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)] p-6 text-center text-xs text-[var(--text-muted)]">
          Cargando contenido del sitio…
        </div>
      )}

      {!loading && draft && (
        <div className="space-y-4">
          {GROUPS.map((group) => (
            <section key={group.title} className="rounded-3xl border border-cyan-500/20 bg-[#070c18]/80 p-5">
              <h4 className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-cyan-300">
                <span aria-hidden="true" className="material-symbols-outlined text-[16px]">{group.icon}</span>
                {group.title}
              </h4>
              <div className="mt-4 grid gap-4 md:grid-cols-2">
                {group.fields.map((field) => {
                  const value = currentCopy[field.key] ?? '';
                  const isLong = Boolean(field.long || LONG_FIELDS.has(field.key));
                  const maxLength = isLong ? MAX_LENGTH_LONG : MAX_LENGTH_SHORT;
                  return (
                    <div key={field.key} className={isLong ? 'md:col-span-2' : ''}>
                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor={`landing-${lang}-${field.key}`} className="text-[11px] font-bold text-[var(--text-muted)]">
                          {field.label}
                        </label>
                        {value.trim() && (
                          <button
                            type="button"
                            onClick={() => clearField(lang, field.key)}
                            className="font-mono text-[10px] text-slate-500 hover:text-amber-300 cursor-pointer"
                          >
                            usar texto por defecto
                          </button>
                        )}
                      </div>
                      {isLong ? (
                        <textarea
                          id={`landing-${lang}-${field.key}`}
                          value={value}
                          maxLength={maxLength}
                          rows={3}
                          onChange={(event) => updateField(lang, field.key, event.target.value)}
                          placeholder="Texto por defecto del sitio"
                          className="mt-1 w-full resize-y rounded-xl border border-cyan-500/25 bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none placeholder:text-slate-600 focus:border-cyan-400"
                        />
                      ) : (
                        <input
                          id={`landing-${lang}-${field.key}`}
                          type="text"
                          value={value}
                          maxLength={maxLength}
                          onChange={(event) => updateField(lang, field.key, event.target.value)}
                          placeholder="Texto por defecto del sitio"
                          className="mt-1 w-full rounded-xl border border-cyan-500/25 bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none placeholder:text-slate-600 focus:border-cyan-400"
                        />
                      )}
                      {field.hint && <p className="mt-1 font-mono text-[10px] text-slate-500">{field.hint}</p>}
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      {feedback && (
        <div
          role="status"
          className={`rounded-2xl border px-4 py-3 text-xs ${
            feedback.type === 'success'
              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
              : 'border-amber-500/40 bg-amber-500/10 text-amber-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="sticky bottom-3 z-10 flex flex-wrap items-center justify-end gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-card)]/95 p-3 shadow-[var(--card-shadow)] backdrop-blur">
        {dirty && <span className="mr-auto font-mono text-[10px] text-amber-300">Cambios sin guardar</span>}
        <button
          type="button"
          onClick={discard}
          disabled={!dirty || saving}
          className="rounded-xl border border-[var(--border-subtle)] px-4 py-2 text-xs font-bold text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
        >
          Descartar cambios
        </button>
        <button
          type="button"
          onClick={() => void save()}
          disabled={!dirty || saving || loading}
          className="inline-flex items-center gap-2 rounded-xl bg-[var(--brand-solid)] px-4 py-2 text-xs font-bold text-white disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[16px]">save</span>
          {saving ? 'Guardando…' : 'Guardar contenido'}
        </button>
      </div>
    </div>
  );
}
