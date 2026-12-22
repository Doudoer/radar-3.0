import React from 'react';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import {
  buildR2OrderObjectKey,
  deleteR2Object,
  getR2JobState,
  getR2Object,
  headR2Object,
  maskAccessKey,
  migrateLocalUploadsToR2,
  normalizeR2Endpoint,
  pauseR2Job,
  putR2Object,
  resetR2JobStateForTest,
  runR2AutoSyncTick,
  signR2Request,
  startR2BackgroundJob,
  testR2Connection,
  waitForActiveR2Job,
  type R2StorageConfig,
} from '../src/server/r2Storage';
import { CloudflareR2SettingsCard } from '../src/components/CloudflareR2SettingsCard';
import { computeCrc32, streamUploadsBackupZip } from '../src/server/uploadsBackupZip';
import { performYardImagesCleanup } from '../src/server/orderWorkflow';

const sampleConfig: R2StorageConfig = {
  enabled: true,
  endpoint: 'https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com',
  bucket: 'archivos-rsy',
  accessKeyId: 'r2_test_access_key_001',
  secretAccessKey: 'r2_test_secret_value_not_real',
  prefix: '',
  source: 'db',
};

describe('Cloudflare R2 Storage (archivos-rsy)', () => {
  it('normalizes R2 endpoints copied with or without the bucket suffix', () => {
    expect(
      normalizeR2Endpoint('https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com/archivos-rsy', 'archivos-rsy'),
    ).toBe('https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com');

    expect(
      normalizeR2Endpoint('https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com/', 'archivos-rsy'),
    ).toBe('https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com');

    expect(normalizeR2Endpoint('not-a-url')).toBe('');
  });

  it('builds folder keys organized by customer order code inside the bucket', () => {
    expect(
      buildR2OrderObjectKey({
        orderCode: 'ORD-2026-0092',
        orderId: 690,
        filename: '1796658-abc-comprobante.jpg',
      }),
    ).toBe('ORD-2026-0092/1796658-abc-comprobante.jpg');

    expect(
      buildR2OrderObjectKey({
        orderCode: null,
        orderId: 690,
        filename: 'foto.png',
      }),
    ).toBe('ORD-690/foto.png');

    expect(
      buildR2OrderObjectKey({
        orderCode: null,
        orderId: null,
        filename: 'avatar.webp',
      }),
    ).toBe('general/avatar.webp');

    expect(
      buildR2OrderObjectKey({
        orderCode: 'ORD-2026-0092',
        filename: 'foto.jpg',
        prefix: '/produccion/',
      }),
    ).toBe('produccion/ORD-2026-0092/foto.jpg');

    expect(
      buildR2OrderObjectKey({
        orderCode: 'ORD-2026-0092',
        filename: 'motor-1.jpg',
        subfolder: 'yard',
      }),
    ).toBe('ORD-2026-0092/yard/motor-1.jpg');

    expect(
      buildR2OrderObjectKey({
        orderCode: 'ORD-2026-0092',
        filename: 'transmision-1.jpg',
        prefix: 'rsy',
        subfolder: 'yard',
      }),
    ).toBe('rsy/ORD-2026-0092/yard/transmision-1.jpg');
  });

  it('signs requests with AWS Signature Version 4 for Cloudflare R2 (region auto)', () => {
    const signed = signR2Request({
      method: 'PUT',
      endpoint: sampleConfig.endpoint,
      bucket: sampleConfig.bucket,
      key: 'ORD-2026-0092/foto.jpg',
      body: Buffer.from('hello-r2'),
      contentType: 'image/jpeg',
      accessKeyId: sampleConfig.accessKeyId,
      secretAccessKey: sampleConfig.secretAccessKey,
      now: new Date('2026-12-07T15:00:00.000Z'),
    });

    expect(signed.url).toBe(
      'https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com/archivos-rsy/ORD-2026-0092/foto.jpg',
    );
    expect(signed.headers['x-amz-date']).toBe('20261207T150000Z');
    expect(signed.headers['Content-Type']).toBe('image/jpeg');
    expect(signed.headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=r2_test_access_key_001\/20261207\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(maskAccessKey('r2_test_access_key_001')).toBe('r2_t••••••_001');
  });

  it('executes PUT, GET, DELETE, and full round-trip connection test against S3 API', async () => {
    const store = new Map<string, { body: Buffer; contentType: string }>();
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'PUT') {
        const bodyBuf = Buffer.from(init?.body as Uint8Array);
        const contentType = (init?.headers as Record<string, string>)['Content-Type'] || 'application/octet-stream';
        store.set(url, { body: bodyBuf, contentType });
        return new Response(null, { status: 200, headers: { etag: '"abc123"' } });
      }
      if (method === 'GET') {
        const item = store.get(url);
        if (!item) return new Response('NotFound', { status: 404 });
        return new Response(new Uint8Array(item.body), {
          status: 200,
          headers: { 'content-type': item.contentType, etag: '"abc123"' },
        });
      }
      if (method === 'DELETE') {
        store.delete(url);
        return new Response(null, { status: 204 });
      }
      return new Response('Method Not Allowed', { status: 405 });
    }) as unknown as typeof fetch;

    const key = 'ORD-2026-0092/test-img.jpg';
    const imgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    await putR2Object(sampleConfig, key, imgBytes, 'image/jpeg', mockFetch);

    const downloaded = await getR2Object(sampleConfig, key, mockFetch);
    expect(downloaded).not.toBeNull();
    expect(downloaded?.body.equals(imgBytes)).toBe(true);
    expect(downloaded?.contentType).toBe('image/jpeg');

    await deleteR2Object(sampleConfig, key, mockFetch);
    expect(await getR2Object(sampleConfig, key, mockFetch)).toBeNull();

    const probe = await testR2Connection(sampleConfig, mockFetch);
    expect(probe.ok).toBe(true);
    expect(probe.bucket).toBe('archivos-rsy');
    expect(store.size).toBe(0);
  });

  it('renders CloudflareR2SettingsCard cleanly with folder structure preview and 2-step migration panel', () => {
    const html = renderToStaticMarkup(<CloudflareR2SettingsCard />);
    expect(html).toContain('Almacenamiento en la Nube · Cloudflare R2');
    expect(html).toContain('archivos-rsy/ORD-2026-0092/comprobante.jpg');
    expect(html).toContain('archivos-rsy/db-backups/');
    expect(html).toContain('DB diaria');
    expect(html).toContain('Probar conexión R2');
    expect(html).toContain('Guardar y activar R2');
    expect(html).toContain('Paso 1: Sincronizar a R2');
    expect(html).toContain('Paso 2: Verificar en R2 y liberar disco');
    expect(html).toContain('Descargar imágenes del VPS (.ZIP)');
    expect(html).toContain('Descargar respaldo completo (VPS + R2)');
    expect(html).toContain('Resincronizar fotos de Yard');
  });

  it('migrates tracked and untracked local files into order folders, frees local disk only after success, and skips missing files', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-r2-mig-'));
    try {
      const trackedImg = '1700001-abc-comprobante.jpg';
      const missingImg = '1700002-missing.jpg';
      const untrackedAvatar = 'legacy-avatar.png';
      await fs.writeFile(path.join(tmpDir, trackedImg), Buffer.from('jpeg-bytes-here'));
      await fs.writeFile(path.join(tmpDir, untrackedAvatar), Buffer.from('png-bytes-here'));
      await fs.mkdir(path.join(tmpDir, 'backups'));
      await fs.writeFile(path.join(tmpDir, 'backups', 'skip.sql'), 'SELECT 1;');

      const uploadedToR2 = new Map<string, Buffer>();
      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        uploadedToR2.set(url, Buffer.from(init?.body as Uint8Array));
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch;

      const updatedRows: Array<{ storageKey: string; filename: string }> = [];
      const insertedRows: Array<{ filename: string; storageKey: string }> = [];

      const mockPool = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("COALESCE(f.storage_provider, 'local') <> 'r2'")) {
            return [[
              {
                filename: trackedImg,
                original_name: 'comprobante.jpg',
                content_type: 'image/jpeg',
                size_bytes: 15,
                order_id: 690,
                order_code: 'ORD-2026-0092',
              },
              {
                filename: missingImg,
                original_name: 'missing.jpg',
                content_type: 'image/jpeg',
                size_bytes: 20,
                order_id: 689,
                order_code: 'ORD-2026-3727',
              },
            ]];
          }
          return [[]];
        }),
        execute: vi.fn(async (sql: string, params: unknown[]) => {
          if (sql.startsWith('UPDATE uploaded_files')) {
            updatedRows.push({ storageKey: String(params[0]), filename: String(params[2]) });
          } else if (sql.startsWith('INSERT INTO uploaded_files')) {
            insertedRows.push({ filename: String(params[0]), storageKey: String(params[6]) });
          }
          return [{}];
        }),
      } as unknown as Pool;

      // 1. Dry run leaves disk and R2 untouched
      const dry = await migrateLocalUploadsToR2(mockPool, {
        dryRun: true,
        deleteLocal: true,
        uploadsDir: tmpDir,
        fetchImpl: mockFetch,
        configOverride: sampleConfig,
      });
      expect(dry.dryRun).toBe(true);
      expect(dry.migratedCount).toBe(2);
      expect(dry.missingOnDiskCount).toBe(1);
      expect(dry.foldersTouched).toEqual(['ORD-2026-0092', 'general']);
      expect(uploadedToR2.size).toBe(0);

      // 2. Real migration uploads both files to proper folders, updates DB, and frees local disk
      const real = await migrateLocalUploadsToR2(mockPool, {
        dryRun: false,
        deleteLocal: true,
        uploadsDir: tmpDir,
        fetchImpl: mockFetch,
        configOverride: sampleConfig,
      });
      expect(real.ok).toBe(true);
      expect(real.migratedCount).toBe(2);
      expect(real.deletedLocalCount).toBe(2);
      expect(real.missingOnDiskCount).toBe(1);
      expect(real.failedCount).toBe(0);

      const keys = Array.from(uploadedToR2.keys());
      expect(keys).toContain(
        'https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com/archivos-rsy/ORD-2026-0092/1700001-abc-comprobante.jpg',
      );
      expect(keys).toContain(
        'https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com/archivos-rsy/general/legacy-avatar.png',
      );
      expect(updatedRows).toEqual([
        { storageKey: 'ORD-2026-0092/1700001-abc-comprobante.jpg', filename: trackedImg },
      ]);
      expect(insertedRows).toEqual([
        { filename: untrackedAvatar, storageKey: 'general/legacy-avatar.png' },
      ]);

      // Verify local files were removed while backups/ subdirectory stayed untouched
      await expect(fs.stat(path.join(tmpDir, trackedImg))).rejects.toThrow();
      await expect(fs.stat(path.join(tmpDir, untrackedAvatar))).rejects.toThrow();
      const backupStillThere = await fs.stat(path.join(tmpDir, 'backups', 'skip.sql'));
      expect(backupStillThere.isFile()).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs 2-step background job: Step 1 syncs without deleting local, Step 2 verifies with HEAD before purging and protects missing R2 objects', async () => {
    resetR2JobStateForTest();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-r2-bg-'));
    try {
      const okImg = '1800001-ok.jpg';
      const missingInR2Img = '1800002-ghost.jpg';
      await fs.writeFile(path.join(tmpDir, okImg), Buffer.from('real-image-bytes'));
      await fs.writeFile(path.join(tmpDir, missingInR2Img), Buffer.from('ghost-image-bytes'));

      const r2Bucket = new Map<string, Buffer>();
      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'PUT') {
          r2Bucket.set(url, Buffer.from(init?.body as Uint8Array));
          return new Response(null, { status: 200 });
        }
        if (method === 'HEAD') {
          const item = r2Bucket.get(url);
          if (!item) return new Response(null, { status: 404 });
          return new Response(null, {
            status: 200,
            headers: { 'content-length': String(item.length), etag: '"verified-etag"' },
          });
        }
        return new Response('Unsupported', { status: 405 });
      }) as unknown as typeof fetch;

      const dbRows: Array<{
        filename: string;
        content_type: string;
        size_bytes: number;
        order_id: number;
        order_code: string;
        storage_provider: string;
        storage_key: string | null;
      }> = [
        {
          filename: okImg,
          content_type: 'image/jpeg',
          size_bytes: 16,
          order_id: 690,
          order_code: 'ORD-2026-0092',
          storage_provider: 'local',
          storage_key: null,
        },
        {
          filename: missingInR2Img,
          content_type: 'image/jpeg',
          size_bytes: 17,
          order_id: 690,
          order_code: 'ORD-2026-0092',
          storage_provider: 'r2',
          storage_key: 'ORD-2026-0092/1800002-ghost.jpg', // Pretend DB says r2, but object is NOT in R2!
        },
      ];

      const mockPool = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("COALESCE(f.storage_provider, 'local') <> 'r2'")) {
            return [dbRows.filter((r) => r.storage_provider !== 'r2')];
          }
          if (sql.includes("storage_provider = 'r2'")) {
            return [dbRows.filter((r) => r.storage_provider === 'r2')];
          }
          return [[]];
        }),
        execute: vi.fn(async (sql: string, params: unknown[]) => {
          if (sql.startsWith('UPDATE uploaded_files')) {
            const target = dbRows.find((r) => r.filename === String(params[2]));
            if (target) {
              target.storage_provider = 'r2';
              target.storage_key = String(params[0]);
            }
          }
          return [{}];
        }),
      } as unknown as Pool;

      // STEP 1: Sync in background with deleteLocal = false (safe mode)
      const started1 = await startR2BackgroundJob(mockPool, {
        mode: 'sync',
        deleteLocal: false,
        uploadsDir: tmpDir,
        fetchImpl: mockFetch,
        configOverride: sampleConfig,
      });
      expect(started1.mode).toBe('sync');
      expect(started1.totalCount).toBe(1);

      const final1 = await waitForActiveR2Job();
      expect(final1.status).toBe('completed');
      expect(final1.succeededCount).toBe(1);
      expect(final1.deletedLocalCount).toBe(0);
      expect(final1.foldersTouched).toEqual(['ORD-2026-0092']);

      // Local file MUST still exist after Step 1!
      expect((await fs.stat(path.join(tmpDir, okImg))).isFile()).toBe(true);

      // HEAD confirms okImg exists in R2 while missingInR2Img does not
      expect((await headR2Object(sampleConfig, `ORD-2026-0092/${okImg}`, mockFetch)).exists).toBe(true);
      expect((await headR2Object(sampleConfig, `ORD-2026-0092/${missingInR2Img}`, mockFetch)).exists).toBe(false);

      // STEP 2: Verify in R2 via HEAD and purge ONLY verified files
      const started2 = await startR2BackgroundJob(mockPool, {
        mode: 'verify_and_purge',
        uploadsDir: tmpDir,
        fetchImpl: mockFetch,
        configOverride: sampleConfig,
      });
      expect(started2.mode).toBe('verify_and_purge');
      expect(started2.totalCount).toBe(2);

      const final2 = await waitForActiveR2Job();
      expect(final2.status).toBe('completed');
      expect(final2.deletedLocalCount).toBe(1);
      expect(final2.missingInR2Count).toBe(1);
      expect(final2.failedCount).toBe(1);

      // okImg was verified in R2 and removed locally; missingInR2Img was PROTECTED and kept locally!
      await expect(fs.stat(path.join(tmpDir, okImg))).rejects.toThrow();
      expect((await fs.stat(path.join(tmpDir, missingInR2Img))).isFile()).toBe(true);
      expect(getR2JobState().status).toBe('completed');
      expect(pauseR2Job().status).toBe('completed');
    } finally {
      resetR2JobStateForTest();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('streams a spec-compliant ZIP backup of VPS local and R2 uploads organized by order folder', async () => {
    // Official IEEE 802.3 CRC-32 check value
    expect(computeCrc32(Buffer.from('123456789', 'utf8'))).toBe(0xcbf43926);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-zip-bak-'));
    try {
      const localImg = '1900001-comprobante.jpg';
      const untrackedImg = 'avatar-extra.png';
      const r2OnlyImg = '1900002-cloud-only.jpg';
      await fs.writeFile(path.join(tmpDir, localImg), Buffer.from('local-jpeg-data'));
      await fs.writeFile(path.join(tmpDir, untrackedImg), Buffer.from('untracked-png-data'));

      const mockFetch = vi.fn(async () => new Response(Buffer.from('r2-jpeg-data'), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      })) as unknown as typeof fetch;

      const mockPool = {
        query: vi.fn(async () => [[
          {
            filename: localImg,
            size_bytes: 15,
            order_id: 690,
            order_code: 'ORD-2026-0092',
            storage_provider: 'local',
            storage_key: null,
            created_at: '2026-12-07T10:00:00.000Z',
          },
          {
            filename: r2OnlyImg,
            size_bytes: 12,
            order_id: 685,
            order_code: 'ORD-2026-6073',
            storage_provider: 'r2',
            storage_key: `ORD-2026-6073/${r2OnlyImg}`,
            created_at: '2026-12-07T11:00:00.000Z',
          },
        ]]),
      } as unknown as Pool;

      // 1. VPS local-only backup
      const localChunks: Buffer[] = [];
      const localSummary = await streamUploadsBackupZip(
        mockPool,
        (chunk) => { localChunks.push(chunk); },
        { source: 'local', uploadsDir: tmpDir },
      );
      const localZip = Buffer.concat(localChunks);
      expect(localSummary.filesCount).toBe(2);
      expect(localSummary.foldersCount).toBe(2);
      expect(localZip.readUInt32LE(0)).toBe(0x04034b50); // Local File Header signature
      expect(localZip.includes(Buffer.from(`ORD-2026-0092/${localImg}`))).toBe(true);
      expect(localZip.includes(Buffer.from(`general/${untrackedImg}`))).toBe(true);
      expect(localZip.includes(Buffer.from('manifest.json'))).toBe(true);
      expect(localZip.includes(Buffer.from(r2OnlyImg))).toBe(false);

      // 2. Full backup (VPS + R2)
      const allChunks: Buffer[] = [];
      const allSummary = await streamUploadsBackupZip(
        mockPool,
        (chunk) => { allChunks.push(chunk); },
        { source: 'all', uploadsDir: tmpDir, fetchImpl: mockFetch, r2ConfigOverride: sampleConfig },
      );
      const allZip = Buffer.concat(allChunks);
      expect(allSummary.filesCount).toBe(3);
      expect(allSummary.foldersCount).toBe(3);
      expect(allZip.includes(Buffer.from(`ORD-2026-6073/${r2OnlyImg}`))).toBe(true);
      expect(allZip.includes(Buffer.from('r2-jpeg-data'))).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves Yard motor/transmission reference photos instead of deleting them on order ready/prepare', async () => {
    const executeSpy = vi.fn();
    const fakeConn = { execute: executeSpy, query: vi.fn() } as any;
    const cleaned = await performYardImagesCleanup(
      fakeConn,
      690,
      JSON.stringify({ referenceImages: ['/uploads/1900001-motor.jpg'] }),
      'ORD-2026-0092',
      { sub: 1, role: 'admin', username: 'admin' } as any,
    );
    expect(cleaned).toBe(0);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('resync_yard moves misplaced R2 Yard photos into <ORD-XXXX>/yard/ and skips already organized ones', async () => {
    resetR2JobStateForTest();
    const misplacedImg = '2000001-motor-old.jpg';
    const alreadyOkImg = '2000002-trans-ok.jpg';

    const oldUrl = `https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com/archivos-rsy/ORD-2026-0092/${misplacedImg}`;
    const newUrl = `https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com/archivos-rsy/ORD-2026-0092/yard/${misplacedImg}`;
    const okUrl = `https://2f6e57190fcc2d34a6452b29dc2d08.r2.cloudflarestorage.com/archivos-rsy/ORD-2026-0092/yard/${alreadyOkImg}`;

    const bucket = new Map<string, Buffer>([
      [oldUrl, Buffer.from('motor-photo-bytes')],
      [okUrl, Buffer.from('trans-photo-bytes')],
    ]);

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'GET') {
        const data = bucket.get(url);
        if (!data) return new Response('NotFound', { status: 404 });
        return new Response(new Uint8Array(data), { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      if (method === 'PUT') {
        bucket.set(url, Buffer.from(init?.body as Uint8Array));
        return new Response(null, { status: 200 });
      }
      if (method === 'DELETE') {
        bucket.delete(url);
        return new Response(null, { status: 204 });
      }
      return new Response('Unsupported', { status: 405 });
    }) as unknown as typeof fetch;

    const updatedKeys: Array<{ key: string; filename: string }> = [];
    const mockPool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT yard_compatibility FROM orders')) {
          return [[{
            yard_compatibility: JSON.stringify({
              referenceImages: [`/uploads/${misplacedImg}`, `/uploads/${alreadyOkImg}`],
            }),
          }]];
        }
        return [[
          {
            filename: misplacedImg,
            content_type: 'image/jpeg',
            order_id: 690,
            order_code: 'ORD-2026-0092',
            storage_provider: 'r2',
            storage_key: `ORD-2026-0092/${misplacedImg}`,
          },
          {
            filename: alreadyOkImg,
            content_type: 'image/jpeg',
            order_id: 690,
            order_code: 'ORD-2026-0092',
            storage_provider: 'r2',
            storage_key: `ORD-2026-0092/yard/${alreadyOkImg}`,
          },
        ]];
      }),
      execute: vi.fn(async (_sql: string, params: unknown[]) => {
        updatedKeys.push({ key: String(params[0]), filename: String(params[2]) });
        return [{}];
      }),
    } as unknown as Pool;

    const started = await startR2BackgroundJob(mockPool, {
      mode: 'resync_yard',
      fetchImpl: mockFetch,
      configOverride: sampleConfig,
    });
    expect(started.totalCount).toBe(1);

    const done = await waitForActiveR2Job();
    expect(done.status).toBe('completed');
    expect(done.succeededCount).toBe(1);
    expect(done.failedCount).toBe(0);
    expect(done.foldersTouched).toEqual(['ORD-2026-0092/yard']);
    expect(bucket.has(newUrl)).toBe(true);
    expect(bucket.has(oldUrl)).toBe(false);
    expect(bucket.has(okUrl)).toBe(true);
    expect(updatedKeys).toEqual([{ key: `ORD-2026-0092/yard/${misplacedImg}`, filename: misplacedImg }]);
    resetR2JobStateForTest();
  });

  it('runR2AutoSyncTick automatically syncs pending local uploads to R2 when enabled and skips when disabled', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'radar-r2-auto-'));
    try {
      const fn = '2100001-auto.jpg';
      await fs.writeFile(path.join(tmpDir, fn), Buffer.from('auto-bytes'));
      const uploaded = new Map<string, Buffer>();
      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        uploaded.set(String(input), Buffer.from(init?.body as Uint8Array));
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch;

      const mockPool = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("COALESCE(f.storage_provider, 'local') <> 'r2'")) {
            return [[{
              filename: fn,
              original_name: 'auto.jpg',
              content_type: 'image/jpeg',
              size_bytes: 10,
              order_id: 690,
              order_code: 'ORD-2026-0092',
            }]];
          }
          return [[]];
        }),
        execute: vi.fn(async () => [{}]),
      } as unknown as Pool;

      // Disabled -> skips cleanly
      const skipped = await runR2AutoSyncTick(mockPool, {
        uploadsDir: tmpDir,
        fetchImpl: mockFetch,
        configOverride: { ...sampleConfig, enabled: false },
      });
      expect(skipped.ran).toBe(false);
      expect(uploaded.size).toBe(0);

      // Enabled -> syncs automatically and frees local copy
      const synced = await runR2AutoSyncTick(mockPool, {
        uploadsDir: tmpDir,
        fetchImpl: mockFetch,
        configOverride: sampleConfig,
      });
      expect(synced.ran).toBe(true);
      expect(synced.migratedCount).toBe(1);
      expect(synced.deletedLocalCount).toBe(1);
      expect(uploaded.size).toBe(1);
      await expect(fs.stat(path.join(tmpDir, fn))).rejects.toThrow();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
