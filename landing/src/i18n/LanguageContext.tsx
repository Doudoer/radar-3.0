import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DonorVehicle } from '../data/salvageData';
import { dictionaries, type Dictionary, type Lang } from './dictionary';
import { getLocalizedVehicles } from './content';
import { fetchLandingSettings, withSiteCopy, type LandingSettings } from '../content/siteCopy';

const STORAGE_KEY = 'ras-language';

interface I18nContextValue {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: Dictionary;
  vehicles: DonorVehicle[];
  formatNumber: (value: number) => string;
  formatPrice: (value: number) => string;
  formatDate: (isoDate: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

const readStoredLanguage = (): Lang | null => {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === 'en' || stored === 'es') return stored;
  } catch {
    // localStorage may be unavailable
  }
  return null;
};

function detectLanguage(): Lang {
  const candidates =
    navigator.languages?.length > 0 ? navigator.languages : [navigator.language];
  for (const candidate of candidates) {
    const code = candidate.toLowerCase();
    if (code.startsWith('es')) return 'es';
    if (code.startsWith('en')) return 'en';
  }
  return 'en';
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLang] = useState<Lang>(() => readStoredLanguage() ?? detectLanguage());
  const [settings, setSettings] = useState<LandingSettings | null>(null);
  const hadStoredPreference = useRef<boolean>(readStoredLanguage() !== null);

  useEffect(() => {
    let cancelled = false;
    void fetchLandingSettings().then((loaded) => {
      if (cancelled || !loaded) return;
      setSettings(loaded);
      if (!hadStoredPreference.current && loaded.defaultLanguage) {
        setLang(loaded.defaultLanguage);
        hadStoredPreference.current = true;
      }
    });
    return () => { cancelled = true; };
  }, []);

  const copyForLang = settings?.copy[lang] ?? {};

  const effectiveDictionary = useMemo(
    () => withSiteCopy(dictionaries[lang], copyForLang),
    [lang, copyForLang],
  );

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = effectiveDictionary.meta.title;
    try {
      window.localStorage.setItem(STORAGE_KEY, lang);
    } catch {
      // ignore storage failures
    }
  }, [lang, effectiveDictionary.meta.title]);

  const value = useMemo<I18nContextValue>(() => {
    const locale = lang === 'es' ? 'es-US' : 'en-US';
    const numberFormatter = new Intl.NumberFormat(locale);
    const dateFormatter = new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });

    return {
      lang,
      setLang,
      t: effectiveDictionary,
      vehicles: getLocalizedVehicles(lang),
      formatNumber: (value) => numberFormatter.format(value),
      formatPrice: (value) => `$${numberFormatter.format(value)}`,
      // Append midday so the ISO date is not shifted by the local timezone.
      formatDate: (isoDate) => dateFormatter.format(new Date(`${isoDate}T12:00:00`)),
    };
  }, [lang, effectiveDictionary]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error('useI18n must be used within a LanguageProvider');
  }
  return context;
}
