import type { Pool, RowDataPacket } from 'mysql2/promise';

export const LANDING_CONTENT_KEY = 'landing.content.v1';

// Campos de texto del sitio público editables desde Radar. La landing conserva
// el texto por defecto; aquí solo se guardan los que el administrador personaliza.
export const LANDING_COPY_KEYS = [
  'brandPrimary',
  'brandAccent',
  'metaTitle',
  'navSignIn',
  'heroTitle',
  'heroBody',
  'heroBrowse',
  'heroRequestUnlisted',
  'heroHours',
  'heroImageCaption',
  'heroMetric1Value',
  'heroMetric1Label',
  'heroMetric2Value',
  'heroMetric2Label',
  'heroMetric3Value',
  'heroMetric3Label',
  'catalogEyebrow',
  'catalogTitle',
  'catalogBody',
  'vehiclesEyebrow',
  'vehiclesTitle',
  'vehiclesBody',
  'requestEyebrow',
  'requestTitle',
  'requestBody',
  'requestSubmit',
  'qualityEyebrow',
  'qualityTitle',
  'qualityBody',
  'yardCounterTitle',
  'yardCounterLine1',
  'yardCounterLine2',
  'yardCounterPhone',
  'hoursTitle',
  'hoursWeekdays',
  'hoursWeekdaysTime',
  'hoursSaturday',
  'hoursSaturdayTime',
  'hoursSunday',
  'hoursClosed',
  'warrantyTitle',
  'warrantyBody',
  'footerTagline',
] as const;

export type LandingCopyKey = (typeof LANDING_COPY_KEYS)[number];
export type LandingLanguage = 'en' | 'es';

const LONG_TEXT_KEYS = new Set<LandingCopyKey>(['heroBody', 'catalogBody', 'vehiclesBody', 'requestBody', 'qualityBody', 'warrantyBody', 'metaTitle', 'footerTagline']);
export const LANDING_COPY_MAX_LENGTH = 1200;
const LANDING_COPY_MAX_LENGTH_SHORT = 240;

export const landingCopyMaxLength = (key: LandingCopyKey) =>
  LONG_TEXT_KEYS.has(key) ? LANDING_COPY_MAX_LENGTH : LANDING_COPY_MAX_LENGTH_SHORT;

const LANDING_COPY_KEY_SET = new Set<string>(LANDING_COPY_KEYS);

export type LandingCopy = Partial<Record<LandingCopyKey, string>>;

export interface LandingContentSettings {
  defaultLanguage: LandingLanguage | null;
  copy: Record<LandingLanguage, LandingCopy>;
  updatedAt: string | null;
}

export const emptyLandingContent = (): LandingContentSettings => ({
  defaultLanguage: null,
  copy: { en: {}, es: {} },
  updatedAt: null,
});

const normalizeCopy = (raw: unknown): LandingCopy => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const copy: LandingCopy = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!LANDING_COPY_KEY_SET.has(key)) continue;
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    copy[key as LandingCopyKey] = trimmed.slice(0, landingCopyMaxLength(key as LandingCopyKey));
  }
  return copy;
};

export const normalizeLandingContent = (raw: unknown): LandingContentSettings => {
  const base = emptyLandingContent();
  if (!raw || typeof raw !== 'object') return base;
  const data = raw as Record<string, unknown>;
  const defaultLanguage = data.defaultLanguage === 'en' || data.defaultLanguage === 'es' ? data.defaultLanguage : null;
  const copyRaw = (data.copy || {}) as Record<string, unknown>;
  return {
    defaultLanguage,
    copy: {
      en: normalizeCopy(copyRaw.en),
      es: normalizeCopy(copyRaw.es),
    },
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
  };
};

export const readLandingContent = async (pool: Pool): Promise<LandingContentSettings> => {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT setting_value, updated_at FROM app_settings WHERE setting_key = ? LIMIT 1',
    [LANDING_CONTENT_KEY],
  );
  const row = rows[0];
  if (!row) return emptyLandingContent();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(String(row.setting_value || '{}'));
  } catch {
    parsed = null;
  }
  const settings = normalizeLandingContent(parsed);
  settings.updatedAt = row.updated_at ? new Date(row.updated_at).toISOString() : null;
  return settings;
};

export interface LandingContentValidationError {
  message: string;
}

export type LandingContentValidationResult =
  | { ok: true; settings: LandingContentSettings }
  | { ok: false; error: LandingContentValidationError };

export const validateLandingContentPayload = (payload: unknown): LandingContentValidationResult => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: { message: 'El contenido del sitio debe ser un objeto.' } };
  }
  const data = payload as Record<string, unknown>;
  const defaultLanguage = data.defaultLanguage;
  if (defaultLanguage !== null && defaultLanguage !== undefined && defaultLanguage !== 'en' && defaultLanguage !== 'es') {
    return { ok: false, error: { message: 'Idioma por defecto inválido.' } };
  }
  const rawCopy = data.copy;
  if (rawCopy !== undefined && (rawCopy === null || typeof rawCopy !== 'object' || Array.isArray(rawCopy))) {
    return { ok: false, error: { message: 'La sección copy debe contener los idiomas en y es.' } };
  }

  const copy: Record<LandingLanguage, LandingCopy> = { en: {}, es: {} };
  for (const lang of ['en', 'es'] as const) {
    const langRaw = (rawCopy as Record<string, unknown> | undefined)?.[lang];
    if (langRaw === undefined || langRaw === null) continue;
    if (typeof langRaw !== 'object' || Array.isArray(langRaw)) {
      return { ok: false, error: { message: `El contenido en «${lang}» debe ser un objeto de textos.` } };
    }
    for (const [key, value] of Object.entries(langRaw as Record<string, unknown>)) {
      if (!LANDING_COPY_KEY_SET.has(key)) {
        return { ok: false, error: { message: `Campo desconocido: ${key}` } };
      }
      if (value === null || value === undefined) continue;
      if (typeof value !== 'string') {
        return { ok: false, error: { message: `El campo ${key} debe ser texto.` } };
      }
      const trimmed = value.trim();
      if (!trimmed) continue;
      if (trimmed.length > landingCopyMaxLength(key as LandingCopyKey)) {
        return { ok: false, error: { message: `El campo ${key} excede el máximo de ${landingCopyMaxLength(key as LandingCopyKey)} caracteres.` } };
      }
      copy[lang][key as LandingCopyKey] = trimmed;
    }
  }

  return {
    ok: true,
    settings: {
      defaultLanguage: defaultLanguage === 'en' || defaultLanguage === 'es' ? defaultLanguage : null,
      copy,
      updatedAt: new Date().toISOString(),
    },
  };
};

export const writeLandingContent = async (
  pool: Pool,
  settings: LandingContentSettings,
  updatedBy: number | null,
): Promise<LandingContentSettings> => {
  const serialized = JSON.stringify({ defaultLanguage: settings.defaultLanguage, copy: settings.copy });
  await pool.execute(
    `INSERT INTO app_settings (setting_key, setting_value, updated_by)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value), updated_by=VALUES(updated_by)`,
    [LANDING_CONTENT_KEY, serialized, updatedBy],
  );
  return readLandingContent(pool);
};
