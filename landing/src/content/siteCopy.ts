import type { Lang, Dictionary } from '../i18n/dictionary';

export type SiteCopyKey =
  | 'brandPrimary'
  | 'brandAccent'
  | 'metaTitle'
  | 'navSignIn'
  | 'heroTitle'
  | 'heroBody'
  | 'heroBrowse'
  | 'heroRequestUnlisted'
  | 'heroHours'
  | 'heroImageCaption'
  | 'heroMetric1Value'
  | 'heroMetric1Label'
  | 'heroMetric2Value'
  | 'heroMetric2Label'
  | 'heroMetric3Value'
  | 'heroMetric3Label'
  | 'catalogEyebrow'
  | 'catalogTitle'
  | 'catalogBody'
  | 'vehiclesEyebrow'
  | 'vehiclesTitle'
  | 'vehiclesBody'
  | 'requestEyebrow'
  | 'requestTitle'
  | 'requestBody'
  | 'requestSubmit'
  | 'qualityEyebrow'
  | 'qualityTitle'
  | 'qualityBody'
  | 'yardCounterTitle'
  | 'yardCounterLine1'
  | 'yardCounterLine2'
  | 'yardCounterPhone'
  | 'hoursTitle'
  | 'hoursWeekdays'
  | 'hoursWeekdaysTime'
  | 'hoursSaturday'
  | 'hoursSaturdayTime'
  | 'hoursSunday'
  | 'hoursClosed'
  | 'warrantyTitle'
  | 'warrantyBody'
  | 'footerTagline';

export type SiteCopy = Partial<Record<SiteCopyKey, string>>;

export interface LandingSettings {
  defaultLanguage: Lang | null;
  copy: Record<Lang, SiteCopy>;
  updatedAt: string | null;
}

const CACHE_KEY = 'ras-site-content-v1';

const normalizeCopy = (raw: unknown): SiteCopy => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const copy: SiteCopy = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && value.trim()) {
      copy[key as SiteCopyKey] = value.trim();
    }
  }
  return copy;
};

export const normalizeLandingSettings = (raw: unknown): LandingSettings | null => {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const copyRaw = (data.copy || {}) as Record<string, unknown>;
  return {
    defaultLanguage: data.defaultLanguage === 'en' || data.defaultLanguage === 'es' ? data.defaultLanguage : null,
    copy: {
      en: normalizeCopy(copyRaw.en),
      es: normalizeCopy(copyRaw.es),
    },
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
  };
};

const readCached = (): LandingSettings | null => {
  try {
    const raw = window.sessionStorage.getItem(CACHE_KEY);
    return raw ? normalizeLandingSettings(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
};

const writeCached = (settings: LandingSettings) => {
  try {
    window.sessionStorage.setItem(CACHE_KEY, JSON.stringify(settings));
  } catch {
    // storage unavailable; ignore
  }
};

export async function fetchLandingSettings(): Promise<LandingSettings | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch('/api/public/landing', {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return readCached();
    const settings = normalizeLandingSettings(await response.json());
    if (settings) writeCached(settings);
    return settings || readCached();
  } catch {
    return readCached();
  } finally {
    window.clearTimeout(timer);
  }
}

// Aplica los textos personalizados sobre el diccionario por defecto del sitio.
export function withSiteCopy(dict: Dictionary, copy: SiteCopy): Dictionary {
  const pick = (key: SiteCopyKey, fallback: string) => copy[key] ?? fallback;
  const brandPrimary = pick('brandPrimary', dict.footer.brandPrimary);
  const brandAccent = pick('brandAccent', dict.footer.brandAccent);

  return {
    ...dict,
    meta: { title: pick('metaTitle', dict.meta.title) },
    nav: { ...dict.nav, signIn: pick('navSignIn', dict.nav.signIn) },
    hero: {
      ...dict.hero,
      title: pick('heroTitle', dict.hero.title),
      body: pick('heroBody', dict.hero.body),
      browse: pick('heroBrowse', dict.hero.browse),
      requestUnlisted: pick('heroRequestUnlisted', dict.hero.requestUnlisted),
      hours: pick('heroHours', dict.hero.hours),
      imageCaption: pick('heroImageCaption', dict.hero.imageCaption),
      metrics: dict.hero.metrics.map((metric, index) => {
        const n = (index + 1) as 1 | 2 | 3;
        return {
          value: pick(`heroMetric${n}Value`, metric.value),
          label: pick(`heroMetric${n}Label`, metric.label),
        };
      }),
    },
    catalog: {
      ...dict.catalog,
      eyebrow: pick('catalogEyebrow', dict.catalog.eyebrow),
      title: pick('catalogTitle', dict.catalog.title),
      body: pick('catalogBody', dict.catalog.body),
    },
    vehicles: {
      ...dict.vehicles,
      eyebrow: pick('vehiclesEyebrow', dict.vehicles.eyebrow),
      title: pick('vehiclesTitle', dict.vehicles.title),
      body: pick('vehiclesBody', dict.vehicles.body),
    },
    request: {
      ...dict.request,
      eyebrow: pick('requestEyebrow', dict.request.eyebrow),
      title: pick('requestTitle', dict.request.title),
      body: pick('requestBody', dict.request.body),
      submit: pick('requestSubmit', dict.request.submit),
      qualityEyebrow: pick('qualityEyebrow', dict.request.qualityEyebrow),
      qualityTitle: pick('qualityTitle', dict.request.qualityTitle),
      qualityBody: pick('qualityBody', dict.request.qualityBody),
    },
    yardInfo: {
      ...dict.yardInfo,
      counterTitle: pick('yardCounterTitle', dict.yardInfo.counterTitle),
      counterLine1: pick('yardCounterLine1', dict.yardInfo.counterLine1),
      counterLine2: pick('yardCounterLine2', dict.yardInfo.counterLine2),
      counterPhone: pick('yardCounterPhone', dict.yardInfo.counterPhone),
      hoursTitle: pick('hoursTitle', dict.yardInfo.hoursTitle),
      weekdays: pick('hoursWeekdays', dict.yardInfo.weekdays),
      hoursWeekdaysTime: pick('hoursWeekdaysTime', dict.yardInfo.hoursWeekdaysTime),
      saturday: pick('hoursSaturday', dict.yardInfo.saturday),
      hoursSaturdayTime: pick('hoursSaturdayTime', dict.yardInfo.hoursSaturdayTime),
      sunday: pick('hoursSunday', dict.yardInfo.sunday),
      closed: pick('hoursClosed', dict.yardInfo.closed),
      warrantyTitle: pick('warrantyTitle', dict.yardInfo.warrantyTitle),
      warrantyBody: pick('warrantyBody', dict.yardInfo.warrantyBody),
    },
    footer: {
      ...dict.footer,
      brandPrimary,
      brandAccent,
      tagline: pick('footerTagline', dict.footer.tagline),
      copyright: (year: number) => `© ${year} ${`${brandPrimary} ${brandAccent}`.trim()}`,
    },
  };
}
