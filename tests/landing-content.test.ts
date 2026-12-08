import { describe, expect, it } from 'vitest';
import {
  LANDING_COPY_KEYS,
  normalizeLandingContent,
  validateLandingContentPayload,
} from '../src/server/landingContent';

describe('landing content settings', () => {
  it('keeps only known copy keys and trims empty values when normalizing', () => {
    const normalized = normalizeLandingContent({
      defaultLanguage: 'es',
      copy: {
        es: { heroTitle: '  Piezas listas  ', unsafeKey: 'ignored', heroBody: '   ' },
        en: { heroTitle: 42 },
      },
    });

    expect(normalized.defaultLanguage).toBe('es');
    expect(normalized.copy.es).toEqual({ heroTitle: 'Piezas listas' });
    expect(normalized.copy.en).toEqual({});
  });

  it('accepts a valid payload and drops empty overrides', () => {
    const result = validateLandingContentPayload({
      defaultLanguage: 'en',
      copy: {
        en: { heroTitle: 'Tested parts', navSignIn: '' },
        es: { heroTitle: 'Piezas probadas' },
      },
    });

    expect(result.ok).toBe(true);
    if ('error' in result) throw new Error('expected valid payload');
    expect(result.settings.defaultLanguage).toBe('en');
    expect(result.settings.copy.en).toEqual({ heroTitle: 'Tested parts' });
    expect(result.settings.copy.es).toEqual({ heroTitle: 'Piezas probadas' });
  });

  it('rejects unknown keys and unsupported languages', () => {
    const unknown = validateLandingContentPayload({ copy: { es: { notAField: 'x' } } });
    expect(unknown.ok).toBe(false);
    if (!('error' in unknown)) throw new Error('expected validation error');
    expect(unknown.error.message).toContain('notAField');

    const badLanguage = validateLandingContentPayload({ defaultLanguage: 'fr', copy: {} });
    expect(badLanguage.ok).toBe(false);
  });

  it('enforces the per-field length limits', () => {
    const tooLong = validateLandingContentPayload({
      copy: { es: { heroTitle: 'x'.repeat(241) } },
    });
    expect(tooLong.ok).toBe(false);

    const allowedLong = validateLandingContentPayload({
      copy: { es: { heroBody: 'x'.repeat(1200) } },
    });
    expect(allowedLong.ok).toBe(true);
  });

  it('exposes every editable key expected by the public site', () => {
    expect(LANDING_COPY_KEYS).toContain('heroTitle');
    expect(LANDING_COPY_KEYS).toContain('hoursWeekdaysTime');
    expect(LANDING_COPY_KEYS).toContain('footerTagline');
    expect(new Set(LANDING_COPY_KEYS).size).toBe(LANDING_COPY_KEYS.length);
  });
});
