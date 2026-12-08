import type { Pool, RowDataPacket } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import {
  LANDING_COPY_KEYS,
  emptyLandingContent,
  normalizeLandingContent,
  readLandingContent,
  validateLandingContentPayload,
  writeLandingContent,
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

  it('rejects malformed payload shapes', () => {
    expect(validateLandingContentPayload(null).ok).toBe(false);
    expect(validateLandingContentPayload([]).ok).toBe(false);
    expect(validateLandingContentPayload({ copy: null }).ok).toBe(false);
    expect(validateLandingContentPayload({ copy: [] }).ok).toBe(false);
    expect(validateLandingContentPayload({ copy: { es: 'texto' } }).ok).toBe(false);
    expect(validateLandingContentPayload({ copy: { es: { heroTitle: 42 } } }).ok).toBe(false);
  });

  it('skips empty languages and null fields in a valid payload', () => {
    const result = validateLandingContentPayload({
      defaultLanguage: null,
      copy: { es: null, en: { heroTitle: null, navSignIn: '  Sign in  ' } },
    });

    expect(result.ok).toBe(true);
    if ('error' in result) throw new Error('expected valid payload');
    expect(result.settings.defaultLanguage).toBeNull();
    expect(result.settings.copy).toEqual({ en: { navSignIn: 'Sign in' }, es: {} });
  });
});

const settingsRow = (overrides: Record<string, unknown> = {}) =>
  ({
    setting_value: JSON.stringify({
      defaultLanguage: 'es',
      copy: { es: { heroTitle: ' Piezas listas ' }, en: {} },
    }),
    updated_at: new Date('2026-12-01T09:30:00Z'),
    ...overrides,
  }) as RowDataPacket;

describe('landing content persistence', () => {
  it('returns empty settings when nothing is stored', async () => {
    const pool = { query: vi.fn().mockResolvedValue([[], []]) } as unknown as Pool;
    await expect(readLandingContent(pool)).resolves.toEqual(emptyLandingContent());
  });

  it('parses stored copy and stamps updatedAt', async () => {
    const pool = { query: vi.fn().mockResolvedValue([[settingsRow()], []]) } as unknown as Pool;

    const settings = await readLandingContent(pool);

    expect(settings.defaultLanguage).toBe('es');
    expect(settings.copy.es).toEqual({ heroTitle: 'Piezas listas' });
    expect(settings.updatedAt).toBe('2026-12-01T09:30:00.000Z');
  });

  it('falls back to defaults when the stored value is not valid JSON', async () => {
    const pool = {
      query: vi.fn().mockResolvedValue([[settingsRow({ setting_value: '{broken', updated_at: null })], []]),
    } as unknown as Pool;

    const settings = await readLandingContent(pool);

    expect(settings.defaultLanguage).toBeNull();
    expect(settings.copy).toEqual({ en: {}, es: {} });
    expect(settings.updatedAt).toBeNull();
  });

  it('upserts the serialized settings and returns the reloaded row', async () => {
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]);
    const query = vi.fn().mockResolvedValue([[settingsRow()], []]);
    const pool = { execute, query } as unknown as Pool;

    const saved = await writeLandingContent(
      pool,
      {
        defaultLanguage: 'es',
        copy: { en: {}, es: { heroTitle: 'Piezas listas' } },
        updatedAt: null,
      },
      12,
    );

    const [sql, params] = execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ON DUPLICATE KEY UPDATE');
    expect(params[0]).toBe('landing.content.v1');
    expect(JSON.parse(String(params[1]))).toEqual({
      defaultLanguage: 'es',
      copy: { en: {}, es: { heroTitle: 'Piezas listas' } },
    });
    expect(params[2]).toBe(12);
    expect(saved.copy.es).toEqual({ heroTitle: 'Piezas listas' });
  });
});
