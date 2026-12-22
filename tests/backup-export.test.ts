import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  getConnection: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  readdir: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
  access: vi.fn(),
  readFile: vi.fn(),
  stat: vi.fn(),
}));

vi.mock('../src/server/config', () => ({
  pool: { query: mocks.query, getConnection: mocks.getConnection },
}));
vi.mock('node:fs', () => ({
  promises: {
    mkdir: mocks.mkdir, writeFile: mocks.writeFile, readdir: mocks.readdir,
    link: mocks.link, unlink: mocks.unlink, access: mocks.access, readFile: mocks.readFile, stat: mocks.stat,
  },
}));

import {
  acquireBackupLock, buildR2DatabaseBackupKey, createDatabaseBackup, isBackupLocked, releaseBackupLock,
  restoreDatabaseBackup, saveBackupSnapshot, uploadDatabaseBackupToR2,
  ensureBackupFileOnDisk, listBackups,
} from '../src/server/backup';
import { WasenderClient } from '../src/integrations/wasender/client';

const row = {
  id: '9007199254740993',
  created_at: new Date('2026-11-02T15:04:05.123Z'),
  precise_date: '2026-11-02 15:04:05.123456',
  settings: { recipients: ['synthetic'], enabled: true },
  json_text: '{"quoted":"O\'Brien","path":"C:\\\\data"}',
  binary: Buffer.from([0, 0xff, 0x27, 0x5c]),
  missing: null,
};

const makeConnection = () => ({
  query: vi.fn(async (input: string | { sql: string; typeCast: Function }) => {
    const sql = typeof input === 'string' ? input : input.sql;
    if (sql.startsWith('SELECT @@session')) return [[{ time_zone: 'SYSTEM' }], []];
    if (sql.includes('information_schema.TABLES')) return [[
      { table_name: 'orders', engine: 'InnoDB' },
      { table_name: 'system_backup_records', engine: 'InnoDB' },
    ], []];
    if (sql.startsWith('SHOW CREATE TABLE')) {
      return [[{ 'Create Table': `CREATE TABLE ${sql.slice('SHOW CREATE TABLE '.length)} (id BIGINT)` }], []];
    }
    if (sql.startsWith('SHOW FULL COLUMNS')) {
      return [[...Object.keys(row).map((Field) => ({ Field, Extra: '' })),
        { Field: 'computed', Extra: 'STORED GENERATED' }], []];
    }
    if (sql.startsWith('SELECT `')) return [[row], []];
    return [[], []];
  }),
  commit: vi.fn(),
  rollback: vi.fn(),
  release: vi.fn(),
  destroy: vi.fn(),
});

beforeEach(() => {
  vi.resetAllMocks();
  releaseBackupLock();
  mocks.readdir.mockResolvedValue([]);
  mocks.unlink.mockResolvedValue(undefined);
});
afterEach(() => {
  releaseBackupLock();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Actual backup exporter', () => {
  it('exports SQL dates, JSON, escaped text, binary and null without recursive dumps or generated values', async () => {
    const connection = makeConnection();
    mocks.getConnection.mockResolvedValue(connection);
    const sql = await createDatabaseBackup();
    expect(sql).toContain("'2026-11-02 15:04:05.123'");
    expect(sql).toContain("'2026-11-02 15:04:05.123456'");
    expect(sql).toContain(`'{"recipients":["synthetic"],"enabled":true}'`);
    expect(sql).toContain('O\\\'Brien');
    expect(sql).toContain("x'00ff275c'");
    expect(sql).toContain(', NULL);');
    expect(sql).not.toContain('[object Object]');
    expect(sql).not.toContain('`computed`');
    expect(sql).toContain('CREATE TABLE `system_backup_records`');
    expect(sql).not.toContain('INSERT INTO `system_backup_records`');
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.getConnection).toHaveBeenCalledTimes(1);
    const queries = connection.query.mock.calls.map(([input]) => typeof input === 'string' ? input : input.sql);
    expect(queries.indexOf('START TRANSACTION WITH CONSISTENT SNAPSHOT'))
      .toBeLessThan(queries.findIndex((query) => query.startsWith('SELECT `')));
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledOnce();

    const options = connection.query.mock.calls.map(([input]) => input)
      .find((input) => typeof input !== 'string') as { typeCast: Function };
    for (const type of ['DATE', 'DATETIME', 'TIMESTAMP', 'JSON', 'LONGLONG', 'NEWDECIMAL']) {
      expect(options.typeCast({ type, string: () => 'raw-exact-value' }, () => 'converted')).toBe('raw-exact-value');
    }
  });

  it('rolls back and rejects partial exports when a table read fails', async () => {
    const connection = makeConnection();
    const original = connection.query.getMockImplementation()!;
    connection.query.mockImplementation(async (input) => {
      if (typeof input !== 'string') throw new Error('read failed');
      return original(input);
    });
    mocks.getConnection.mockResolvedValue(connection);
    await expect(createDatabaseBackup()).rejects.toThrow('read failed');
    expect(connection.commit).not.toHaveBeenCalled();
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(connection.query).toHaveBeenLastCalledWith('SET time_zone = ?', ['SYSTEM']);
    expect(connection.release).toHaveBeenCalledOnce();
  });

  it('rejects nontransactional tables rather than claiming a consistent backup', async () => {
    const connection = makeConnection();
    const original = connection.query.getMockImplementation()!;
    connection.query.mockImplementation(async (input) => {
      if (typeof input === 'string' && input.includes('information_schema.TABLES')) {
        return [[{ table_name: 'orders', engine: 'MyISAM' }], []];
      }
      return original(input);
    });
    mocks.getConnection.mockResolvedValue(connection);
    await expect(createDatabaseBackup()).rejects.toThrow('Snapshot consistente no soportado');
    expect(connection.commit).not.toHaveBeenCalled();
  });

  it('propagates backup storage failures and releases its lock', async () => {
    mocks.getConnection.mockResolvedValue(makeConnection());
    mocks.writeFile.mockRejectedValueOnce(new Error('disk full'));
    await expect(saveBackupSnapshot()).rejects.toThrow('disk full');
    expect(isBackupLocked()).toBe(false);
  });

  it('does not silently succeed when backup record persistence fails', async () => {
    mocks.getConnection.mockResolvedValue(makeConnection());
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO system_backup_records')) throw new Error('DB unavailable');
      return [[], []];
    });
    await expect(saveBackupSnapshot()).rejects.toThrow('no se pudo registrar');
    expect(isBackupLocked()).toBe(false);
  });

  it('does not let pre_restore bypass a concurrent backup lock', async () => {
    acquireBackupLock();
    await expect(saveBackupSnapshot({ tag: 'pre_restore' })).rejects.toThrow('ya se encuentra');
    expect(mocks.getConnection).not.toHaveBeenCalled();
    expect(isBackupLocked()).toBe(true);
  });
});

describe('Cloudflare R2 database backups', () => {
  const r2Config = {
    enabled: true,
    endpoint: 'https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com',
    bucket: 'archivos-rsy',
    accessKeyId: 'r2_test_access_key_001',
    secretAccessKey: 'r2_test_secret_value_not_real',
    prefix: '',
    source: 'db' as const,
  };

  it('builds safe db-backups keys with optional prefix', () => {
    expect(buildR2DatabaseBackupKey('backup_2026-12-22.sql')).toBe('db-backups/backup_2026-12-22.sql.gz');
    expect(buildR2DatabaseBackupKey('backup_2026-12-22.sql.gz', '/prod/2026/')).toBe('prod/2026/db-backups/backup_2026-12-22.sql.gz');
    expect(buildR2DatabaseBackupKey('../outside.sql', '..')).toBe('db-backups/outside.sql.gz');
    expect(() => buildR2DatabaseBackupKey('not-a-backup.txt')).toThrow('Nombre de respaldo inválido');
  });

  it('uploads the compressed snapshot to R2 under db-backups and never exposes credentials', async () => {
    mocks.getConnection.mockResolvedValue(makeConnection());
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.link.mockResolvedValue(undefined);
    mocks.readdir.mockResolvedValue([]);
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM app_settings')) {
        return [[
          { setting_key: 'r2.enabled', setting_value: '1' },
          { setting_key: 'r2.endpoint', setting_value: r2Config.endpoint },
          { setting_key: 'r2.bucket', setting_value: r2Config.bucket },
          { setting_key: 'r2.access_key_id', setting_value: r2Config.accessKeyId },
          { setting_key: 'r2.secret_access_key', setting_value: r2Config.secretAccessKey },
          { setting_key: 'r2.prefix', setting_value: 'produccion' },
        ], []];
      }
      return [[], []];
    });

    const uploads: Array<{ url: string; authorization: string; contentType: string; body: Buffer }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>;
      uploads.push({
        url: String(input),
        authorization: headers.Authorization || '',
        contentType: headers['Content-Type'] || '',
        body: Buffer.from(init?.body as Uint8Array),
      });
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await saveBackupSnapshot({ tag: 'cron_daily' });
    expect(result.r2Upload).toEqual({
      status: 'uploaded',
      bucket: 'archivos-rsy',
      key: expect.stringMatching(/^produccion\/db-backups\/backup_.*_cron_daily\.sql\.gz$/),
      sizeBytes: expect.any(Number),
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(uploads[0].url).toBe(
      `https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com/archivos-rsy/${result.r2Upload.key}`,
    );
    expect(uploads[0].contentType).toBe('application/gzip');
    expect(uploads[0].authorization).toContain('AWS4-HMAC-SHA256');
    expect(zlib.gunzipSync(uploads[0].body).toString('utf8')).toContain('CREATE TABLE `orders`');
    expect(JSON.stringify(result)).not.toContain(r2Config.secretAccessKey);
    expect(JSON.stringify(result)).not.toContain(r2Config.accessKeyId);
  });

  it('returns skipped without network calls when R2 is disabled or incomplete', async () => {
    const fetchMock = vi.fn();
    const disabled = await uploadDatabaseBackupToR2({} as Pool, 'backup_x.sql', Buffer.from('gz'), {
      configOverride: { ...r2Config, enabled: false },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(disabled).toEqual({ status: 'skipped', reason: 'disabled' });

    const incomplete = await uploadDatabaseBackupToR2({} as Pool, 'backup_x.sql', Buffer.from('gz'), {
      configOverride: { ...r2Config, endpoint: '' },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(incomplete).toEqual({ status: 'skipped', reason: 'incomplete' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retries transient R2 errors and returns failed status without throwing after exhausting attempts', async () => {
    let calls = 0;
    const flakyFetch = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? new Response('temporary', { status: 503 })
        : new Response(null, { status: 200 });
    });
    const recovered = await uploadDatabaseBackupToR2({} as Pool, 'backup_transient.sql', Buffer.from('gz'), {
      configOverride: r2Config,
      fetchImpl: flakyFetch as unknown as typeof fetch,
      maxAttempts: 3,
      retryDelayMs: 0,
    });
    expect(recovered.status).toBe('uploaded');
    expect(flakyFetch).toHaveBeenCalledTimes(2);

    const failingFetch = vi.fn(async () => new Response('denied by test', { status: 403 }));
    const failed = await uploadDatabaseBackupToR2({} as Pool, 'backup_failed.sql', Buffer.from('gz'), {
      configOverride: r2Config,
      fetchImpl: failingFetch as unknown as typeof fetch,
      maxAttempts: 3,
      retryDelayMs: 0,
    });
    expect(failingFetch).toHaveBeenCalledTimes(3);
    expect(failed).toMatchObject({
      status: 'failed',
      bucket: 'archivos-rsy',
      key: 'db-backups/backup_failed.sql.gz',
    });
    expect(failed.error).toContain('HTTP 403');
    expect(JSON.stringify(failed)).not.toContain(r2Config.secretAccessKey);
    expect(JSON.stringify(failed)).not.toContain(r2Config.accessKeyId);
  });
});

describe('Disabled restore boundary', () => {
  it.each(['', 'INVALID SQL', 'DROP DATABASE radar_v3;', 'CREATE TABLE users (id INT);'])(
    'rejects all SQL without reading files, opening connections or mutating the database: %s',
    async (sql) => {
      await expect(restoreDatabaseBackup(sql, { createSafetySnapshot: false }))
        .rejects.toMatchObject({ statusCode: 409, code: 'RESTORE_DISABLED' });
      expect(mocks.query).not.toHaveBeenCalled();
      expect(mocks.getConnection).not.toHaveBeenCalled();
      expect(mocks.writeFile).not.toHaveBeenCalled();
      expect(isBackupLocked()).toBe(false);
    },
  );
});

describe('Backup catalogue and filesystem failures', () => {
  it('rejects listing rather than returning an empty success when the database is unavailable', async () => {
    mocks.query.mockRejectedValue(new Error('database unavailable'));
    await expect(listBackups()).rejects.toThrow('database unavailable');
  });

  it('returns an empty list only when the catalogue and directories are genuinely empty or absent', async () => {
    mocks.query.mockResolvedValue([[], []]);
    mocks.readdir.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ENOENT' }));
    await expect(listBackups()).resolves.toEqual([]);
  });

  it('surfaces directory permission errors', async () => {
    mocks.query.mockResolvedValue([[], []]);
    mocks.readdir.mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    await expect(listBackups()).rejects.toThrow('permission denied');
  });

  it('awaits catalogue synchronization and rejects its failure', async () => {
    mocks.query.mockResolvedValueOnce([[], []]).mockRejectedValueOnce(new Error('insert failed'));
    mocks.readdir.mockResolvedValueOnce(['synthetic.sql']);
    mocks.stat.mockResolvedValue({ size: 12, mtime: new Date(), isFile: () => true });
    mocks.readFile.mockResolvedValue('SELECT 1;');
    await expect(listBackups()).rejects.toThrow('No se pudo sincronizar el catálogo');
  });

  it('does not disguise an unreadable backup as a missing file', async () => {
    mocks.access.mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    await expect(ensureBackupFileOnDisk('synthetic.sql')).rejects.toThrow('permission denied');
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('allows missing disk files but rejects database retrieval failures', async () => {
    mocks.access.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ENOENT' }));
    mocks.query.mockRejectedValue(new Error('database unavailable'));
    await expect(ensureBackupFileOnDisk('synthetic.sql')).rejects.toThrow('No se pudo recuperar el respaldo');
    mocks.query.mockResolvedValue([[], []]);
    await expect(ensureBackupFileOnDisk('synthetic.sql')).resolves.toBeNull();
  });

  it('rejects failed rematerialization instead of listing a recovered backup', async () => {
    mocks.access.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ENOENT' }));
    mocks.query
      .mockResolvedValueOnce([[{ filename: 'synthetic.sql.gz', has_blob: 1 }], []])
      .mockResolvedValueOnce([[{ content_compressed: Buffer.from('synthetic gzip') }], []]);
    mocks.writeFile.mockRejectedValue(new Error('disk full'));
    await expect(listBackups()).rejects.toThrow('No se pudo recuperar el respaldo');
  });
});

describe('Wasender fails closed', () => {
  it('has no credential or recipient fallback and never sends without configuration', async () => {
    vi.stubEnv('WASENDER_API_KEY', '');
    vi.stubEnv('WASENDER_TEST_PHONE', '');
    vi.stubEnv('WASENDER_ENABLED', 'true');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const client = new WasenderClient();
    expect(client.configured).toBe(false);
    expect(client.designatedTestPhone).toBe('');
    await expect(client.sendText({ to: '5550100', text: 'synthetic' }))
      .rejects.toMatchObject({ code: 'CONFIGURATION' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('disables every outbound method even with explicitly supplied credentials', async () => {
    vi.stubEnv('WASENDER_ENABLED', 'false');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const client = new WasenderClient({ apiKey: 'synthetic-test-key' });
    expect(client.configured).toBe(false);
    await expect(client.sendText({ to: '5550100', text: 'synthetic' })).rejects.toMatchObject({ code: 'CONFIGURATION' });
    await expect(client.sendImage({ to: '5550100', url: 'https://example.invalid/synthetic' })).rejects.toMatchObject({ code: 'CONFIGURATION' });
    await expect(client.sendFile({ to: '5550100', url: 'https://example.invalid/synthetic' })).rejects.toMatchObject({ code: 'CONFIGURATION' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
