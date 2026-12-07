import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';

export interface R2StorageConfig {
  enabled: boolean;
  endpoint: string; // e.g. https://<account_id>.r2.cloudflarestorage.com
  bucket: string;   // e.g. archivos-rsy
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;   // optional folder prefix (empty by default -> <order_code>/<file>)
  source: 'db' | 'env' | 'none';
}

export interface R2StoragePublicStatus {
  enabled: boolean;
  configured: boolean;
  ready: boolean;
  endpoint: string;
  bucket: string;
  prefix: string;
  maskedAccessKeyId: string | null;
  hasSecretAccessKey: boolean;
  source: 'db' | 'env' | 'none';
  stats: {
    r2FilesCount: number;
    r2TotalBytes: number;
    localFilesCount: number;
    localTotalBytes: number;
    pendingDiskCount: number;
    pendingDiskBytes: number;
    r2LocalCopiesCount: number;
    r2LocalCopiesBytes: number;
    yardPendingResyncCount: number;
  };
}

export interface R2ObjectResult {
  body: Buffer;
  contentType: string;
  etag: string | null;
  contentLength: number;
}

const R2_SETTING_KEYS = [
  'r2.enabled',
  'r2.endpoint',
  'r2.bucket',
  'r2.access_key_id',
  'r2.secret_access_key',
  'r2.prefix',
] as const;

const sha256Hex = (data: Buffer | string): string =>
  crypto.createHash('sha256').update(data).digest('hex');

const hmacSha256 = (key: Buffer | string, data: string): Buffer =>
  crypto.createHmac('sha256', key).update(data, 'utf8').digest();

/**
 * RFC 3986 URI encoding required by AWS Signature Version 4.
 */
export const encodeS3PathSegment = (segment: string): string =>
  encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export const encodeS3KeyPath = (key: string): string =>
  key
    .split('/')
    .filter((seg) => seg.length > 0)
    .map(encodeS3PathSegment)
    .join('/');

/**
 * Normalizes a Cloudflare R2 S3 API endpoint.
 * Accepts either:
 *   - https://<account_id>.r2.cloudflarestorage.com
 *   - https://<account_id>.r2.cloudflarestorage.com/<bucket> (copied directly from R2 Settings)
 * Strips any trailing slash or duplicated bucket path segment.
 */
export const normalizeR2Endpoint = (rawEndpoint: string, bucket?: string): string => {
  const trimmed = String(rawEndpoint || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    let cleanPath = parsed.pathname.replace(/\/+$/, '');
    const cleanBucket = String(bucket || '').trim();
    if (cleanBucket && cleanPath.toLowerCase() === `/${cleanBucket.toLowerCase()}`) {
      cleanPath = '';
    }
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return '';
  }
};

export const sanitizeOrderFolder = (orderCode?: string | null, orderId?: string | number | null): string => {
  const rawCode = String(orderCode || '').trim();
  if (rawCode) {
    const cleaned = rawCode.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+|_+$/g, '');
    if (cleaned) return cleaned.slice(0, 80);
  }
  if (orderId !== undefined && orderId !== null && String(orderId).trim()) {
    const cleanedId = String(orderId).replace(/[^a-zA-Z0-9_-]/g, '');
    if (cleanedId) return `ORD-${cleanedId}`;
  }
  return 'general';
};

export const buildR2OrderObjectKey = (params: {
  orderCode?: string | null;
  orderId?: string | number | null;
  filename: string;
  prefix?: string | null;
  subfolder?: string | null;
}): string => {
  const folder = sanitizeOrderFolder(params.orderCode, params.orderId);
  const safeFilename = String(params.filename || '').replace(/^\/+/, '').replace(/\.\./g, '_');
  const cleanPrefix = String(params.prefix || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map((seg) => seg.replace(/[^a-zA-Z0-9._-]/g, '_'))
    .filter(Boolean)
    .join('/');
  const cleanSubfolder = String(params.subfolder || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map((seg) => seg.replace(/[^a-zA-Z0-9._-]/g, '_'))
    .filter(Boolean)
    .join('/');

  const parts = [cleanPrefix, folder, cleanSubfolder, safeFilename].filter(Boolean);
  return parts.join('/');
};

/**
 * Returns the set of filenames currently referenced as Yard motor/transmission
 * reference photos (orders.yard_compatibility -> referenceImages).
 */
export const collectYardReferenceFilenames = async (pool: Pool): Promise<Set<string>> => {
  const result = new Set<string>();
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT yard_compatibility FROM orders WHERE yard_compatibility IS NOT NULL',
    );
    for (const row of rows) {
      let parsed: any = null;
      try {
        parsed = typeof row.yard_compatibility === 'string'
          ? JSON.parse(row.yard_compatibility)
          : row.yard_compatibility;
      } catch {
        parsed = null;
      }
      const imgs = Array.isArray(parsed?.referenceImages) ? parsed.referenceImages : [];
      for (const img of imgs) {
        if (typeof img !== 'string') continue;
        const fn = path.basename(img.trim());
        if (fn && /^[a-zA-Z0-9._-]+$/.test(fn)) result.add(fn);
      }
    }
  } catch {
    // Ignore if orders.yard_compatibility does not exist in minimal test schemas
  }
  return result;
};

export const maskAccessKey = (key: string): string | null => {
  const clean = key.trim();
  if (!clean) return null;
  if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
  return `${clean.slice(0, 4)}••••••${clean.slice(-4)}`;
};

export const isR2ConfigComplete = (config: Pick<R2StorageConfig, 'endpoint' | 'bucket' | 'accessKeyId' | 'secretAccessKey'>): boolean =>
  Boolean(config.endpoint && config.bucket && config.accessKeyId && config.secretAccessKey);

export const isR2Ready = (config: R2StorageConfig): boolean =>
  Boolean(config.enabled && isR2ConfigComplete(config));

export const readR2Settings = async (pool: Pool | PoolConnection): Promise<R2StorageConfig> => {
  const map = new Map<string, string>();
  try {
    const placeholders = R2_SETTING_KEYS.map(() => '?').join(', ');
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN (${placeholders})`,
      [...R2_SETTING_KEYS],
    );
    for (const row of rows) {
      map.set(String(row.setting_key), String(row.setting_value ?? ''));
    }
  } catch {
    // app_settings table might not exist in minimal unit tests; fall back to env
  }

  const envBucket = (process.env.R2_BUCKET || '').trim();
  const envEndpoint = (process.env.R2_ENDPOINT || '').trim();
  const envAccessKey = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const envSecretKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const envPrefix = (process.env.R2_PREFIX || '').trim();
  const envEnabledRaw = (process.env.R2_ENABLED || '').trim().toLowerCase();
  const envEnabled = envEnabledRaw === '1' || envEnabledRaw === 'true';

  const dbHasAny =
    map.has('r2.endpoint') ||
    map.has('r2.bucket') ||
    map.has('r2.access_key_id') ||
    map.has('r2.secret_access_key') ||
    map.has('r2.enabled');

  const bucket = (map.get('r2.bucket') || envBucket || 'archivos-rsy').trim();
  const endpoint = normalizeR2Endpoint(map.get('r2.endpoint') || envEndpoint, bucket);
  const accessKeyId = (map.get('r2.access_key_id') || envAccessKey).trim();
  const secretAccessKey = (map.get('r2.secret_access_key') || envSecretKey).trim();
  const prefix = (map.get('r2.prefix') ?? envPrefix).trim();

  const enabled = map.has('r2.enabled')
    ? map.get('r2.enabled') === '1'
    : envEnabled;

  const source: 'db' | 'env' | 'none' =
    dbHasAny && (map.get('r2.access_key_id') || map.get('r2.secret_access_key') || map.get('r2.endpoint'))
      ? 'db'
      : envEndpoint || envAccessKey || envSecretKey
        ? 'env'
        : 'none';

  return {
    enabled,
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    prefix,
    source,
  };
};

export const saveR2Settings = async (
  pool: Pool,
  input: {
    enabled?: boolean;
    endpoint?: string;
    bucket?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    prefix?: string;
  },
): Promise<R2StorageConfig> => {
  const current = await readR2Settings(pool);
  const nextBucket = (input.bucket !== undefined ? input.bucket : current.bucket).trim() || 'archivos-rsy';
  const nextEndpointRaw = input.endpoint !== undefined ? input.endpoint : current.endpoint;
  const nextEndpoint = normalizeR2Endpoint(nextEndpointRaw, nextBucket);
  if (nextEndpointRaw.trim() && !nextEndpoint) {
    throw Object.assign(
      new Error('El S3 Endpoint de R2 debe ser una URL HTTPS válida (ej. https://<account_id>.r2.cloudflarestorage.com).'),
      { statusCode: 400 },
    );
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(nextBucket)) {
    throw Object.assign(
      new Error('El nombre del bucket R2 debe tener solo minúsculas, números o guiones (ej. archivos-rsy).'),
      { statusCode: 400 },
    );
  }

  const nextAccessKey = input.accessKeyId !== undefined && input.accessKeyId.trim()
    ? input.accessKeyId.trim()
    : current.accessKeyId;
  const nextSecretKey = input.secretAccessKey !== undefined && input.secretAccessKey.trim()
    ? input.secretAccessKey.trim()
    : current.secretAccessKey;
  const nextPrefix = input.prefix !== undefined ? input.prefix.trim().replace(/^\/+|\/+$/g, '') : current.prefix;

  const wasComplete = isR2ConfigComplete(current);
  const willBeComplete = isR2ConfigComplete({
    endpoint: nextEndpoint,
    bucket: nextBucket,
    accessKeyId: nextAccessKey,
    secretAccessKey: nextSecretKey,
  });
  const nextEnabled = input.enabled !== undefined
    ? Boolean(input.enabled)
    : (!wasComplete && willBeComplete)
      ? true
      : current.enabled;

  if (nextEnabled && !willBeComplete) {
    throw Object.assign(
      new Error('Completa el Endpoint, Bucket, Access Key ID y Secret Access Key antes de activar Cloudflare R2.'),
      { statusCode: 400 },
    );
  }

  const pairs: Array<[string, string]> = [
    ['r2.enabled', nextEnabled ? '1' : '0'],
    ['r2.endpoint', nextEndpoint],
    ['r2.bucket', nextBucket],
    ['r2.access_key_id', nextAccessKey],
    ['r2.secret_access_key', nextSecretKey],
    ['r2.prefix', nextPrefix],
  ];

  for (const [key, value] of pairs) {
    await pool.execute(
      `INSERT INTO app_settings (setting_key, setting_value)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [key, value],
    );
  }

  return readR2Settings(pool);
};

export const getPublicR2Status = async (
  pool: Pool,
  uploadsDir: string = path.resolve(process.cwd(), 'uploads'),
): Promise<R2StoragePublicStatus> => {
  const cfg = await readR2Settings(pool);
  let r2FilesCount = 0;
  let r2TotalBytes = 0;
  let localFilesCount = 0;
  let localTotalBytes = 0;
  let pendingDiskCount = 0;
  let pendingDiskBytes = 0;
  let r2LocalCopiesCount = 0;
  let r2LocalCopiesBytes = 0;

  const resolvedUploads = path.resolve(uploadsDir);
  const r2Filenames = new Set<string>();
  const localFilenames = new Set<string>();
  const yardRefFiles = await collectYardReferenceFilenames(pool);
  let yardPendingResyncCount = 0;

  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT filename, COALESCE(storage_provider, 'local') AS provider, storage_key, COALESCE(size_bytes, 0) AS size_bytes
       FROM uploaded_files`,
    );
    for (const row of rows) {
      const fn = path.basename(String(row.filename || ''));
      const size = Number(row.size_bytes || 0);
      const isR2 = String(row.provider) === 'r2';
      if (isR2) {
        r2FilesCount += 1;
        r2TotalBytes += size;
        if (fn) r2Filenames.add(fn);
      } else {
        localFilesCount += 1;
        localTotalBytes += size;
        if (fn) localFilenames.add(fn);
      }
      if (fn && yardRefFiles.has(fn)) {
        const key = String(row.storage_key || '');
        if (!isR2 || !/\/yard\//.test(key)) {
          yardPendingResyncCount += 1;
        }
      }
    }
  } catch {
    // Column might not exist before migration; count all as local
    try {
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT filename, COALESCE(size_bytes, 0) AS size_bytes FROM uploaded_files',
      );
      for (const row of rows) {
        const fn = path.basename(String(row.filename || ''));
        localFilesCount += 1;
        localTotalBytes += Number(row.size_bytes || 0);
        if (fn) localFilenames.add(fn);
      }
    } catch {
      // ignore
    }
  }

  // Measure actual physical files sitting on disk in uploads/ (excluding backups/ & pbx-recordings/)
  const entries = await fs.readdir(resolvedUploads, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fn = path.basename(entry.name);
    if (!fn || fn.startsWith('.') || !/^[a-zA-Z0-9._-]+$/.test(fn)) continue;
    const filePath = path.resolve(resolvedUploads, fn);
    if (!filePath.startsWith(resolvedUploads + path.sep)) continue;
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile()) continue;

    if (r2Filenames.has(fn)) {
      r2LocalCopiesCount += 1;
      r2LocalCopiesBytes += stat.size;
    } else if (localFilenames.has(fn) || Boolean(EXT_TO_MIME[path.extname(fn).toLowerCase()])) {
      pendingDiskCount += 1;
      pendingDiskBytes += stat.size;
    }
  }

  return {
    enabled: cfg.enabled,
    configured: isR2ConfigComplete(cfg),
    ready: isR2Ready(cfg),
    endpoint: cfg.endpoint,
    bucket: cfg.bucket,
    prefix: cfg.prefix,
    maskedAccessKeyId: maskAccessKey(cfg.accessKeyId),
    hasSecretAccessKey: Boolean(cfg.secretAccessKey),
    source: cfg.source,
    stats: {
      r2FilesCount,
      r2TotalBytes,
      localFilesCount,
      localTotalBytes,
      pendingDiskCount,
      pendingDiskBytes,
      r2LocalCopiesCount,
      r2LocalCopiesBytes,
      yardPendingResyncCount,
    },
  };
};

/**
 * Generates AWS Signature Version 4 headers for Cloudflare R2 S3 API.
 */
export const signR2Request = (params: {
  method: 'GET' | 'PUT' | 'DELETE' | 'HEAD';
  endpoint: string;
  bucket: string;
  key?: string;
  query?: Record<string, string>;
  body?: Buffer | string;
  contentType?: string;
  accessKeyId: string;
  secretAccessKey: string;
  now?: Date;
}): { url: string; headers: Record<string, string> } => {
  const baseEndpoint = normalizeR2Endpoint(params.endpoint, params.bucket);
  if (!baseEndpoint) {
    throw new Error('R2 endpoint inválido');
  }
  const parsedBase = new URL(baseEndpoint);
  const encodedBucket = encodeS3PathSegment(params.bucket);
  const encodedKey = params.key ? encodeS3KeyPath(params.key) : '';
  const basePath = parsedBase.pathname.replace(/\/+$/, '');
  const canonicalUri = encodedKey
    ? `${basePath}/${encodedBucket}/${encodedKey}`
    : `${basePath}/${encodedBucket}`;

  const queryEntries = Object.entries(params.query || {}).sort(([a], [b]) => a.localeCompare(b));
  const canonicalQueryString = queryEntries
    .map(([k, v]) => `${encodeS3PathSegment(k)}=${encodeS3PathSegment(v)}`)
    .join('&');

  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';

  const bodyBuf = params.body === undefined
    ? Buffer.alloc(0)
    : Buffer.isBuffer(params.body)
      ? params.body
      : Buffer.from(params.body, 'utf8');
  const payloadHash = sha256Hex(bodyBuf);

  const headerEntries: Array<[string, string]> = [
    ['host', parsedBase.host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ];
  if (params.contentType) {
    headerEntries.push(['content-type', params.contentType]);
  }
  headerEntries.sort(([a], [b]) => a.localeCompare(b));

  const canonicalHeaders = headerEntries.map(([k, v]) => `${k}:${v.trim()}\n`).join('');
  const signedHeaders = headerEntries.map(([k]) => k).join(';');

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: authorization,
  };
  if (params.contentType) {
    headers['Content-Type'] = params.contentType;
  }

  const url = `${parsedBase.origin}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ''}`;
  return { url, headers };
};

export const putR2Object = async (
  config: R2StorageConfig,
  key: string,
  body: Buffer,
  contentType: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> => {
  const { url, headers } = signR2Request({
    method: 'PUT',
    endpoint: config.endpoint,
    bucket: config.bucket,
    key,
    body,
    contentType,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });

  const res = await fetchImpl(url, {
    method: 'PUT',
    headers,
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Cloudflare R2 rechazó la subida (HTTP ${res.status}): ${detail.slice(0, 220) || res.statusText}`);
  }
};

export const getR2Object = async (
  config: R2StorageConfig,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<R2ObjectResult | null> => {
  const { url, headers } = signR2Request({
    method: 'GET',
    endpoint: config.endpoint,
    bucket: config.bucket,
    key,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });

  const res = await fetchImpl(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(30_000),
  });

  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Cloudflare R2 no pudo entregar el archivo (HTTP ${res.status}): ${detail.slice(0, 200) || res.statusText}`);
  }

  const arrayBuffer = await res.arrayBuffer();
  const body = Buffer.from(arrayBuffer);
  return {
    body,
    contentType: res.headers.get('content-type') || 'application/octet-stream',
    etag: res.headers.get('etag'),
    contentLength: body.length,
  };
};

export const headR2Object = async (
  config: R2StorageConfig,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ exists: boolean; contentLength: number; etag: string | null }> => {
  const { url, headers } = signR2Request({
    method: 'HEAD',
    endpoint: config.endpoint,
    bucket: config.bucket,
    key,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });

  const res = await fetchImpl(url, {
    method: 'HEAD',
    headers,
    signal: AbortSignal.timeout(20_000),
  });

  if (res.status === 404) {
    return { exists: false, contentLength: 0, etag: null };
  }
  if (!res.ok) {
    throw new Error(`Cloudflare R2 no pudo verificar el objeto (HTTP ${res.status})`);
  }
  const len = Number(res.headers.get('content-length') || 0);
  return {
    exists: true,
    contentLength: Number.isFinite(len) ? len : 0,
    etag: res.headers.get('etag'),
  };
};

export const deleteR2Object = async (
  config: R2StorageConfig,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> => {
  const { url, headers } = signR2Request({
    method: 'DELETE',
    endpoint: config.endpoint,
    bucket: config.bucket,
    key,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
  });

  const res = await fetchImpl(url, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(20_000),
  });

  if (res.status === 404 || res.status === 204 || res.ok) return true;
  const detail = await res.text().catch(() => '');
  throw new Error(`Cloudflare R2 no pudo eliminar el archivo (HTTP ${res.status}): ${detail.slice(0, 200) || res.statusText}`);
};

/**
 * Verifies full Read + Write + Delete access against the configured R2 bucket.
 */
export const testR2Connection = async (
  config: R2StorageConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; latencyMs: number; testKey: string; bucket: string; endpoint: string }> => {
  if (!isR2ConfigComplete(config)) {
    throw new Error('Faltan credenciales de Cloudflare R2 (Endpoint, Bucket, Access Key ID o Secret Access Key).');
  }
  const startedAt = Date.now();
  const probeKey = buildR2OrderObjectKey({
    orderCode: '_radar-healthcheck',
    filename: `probe-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`,
    prefix: config.prefix,
  });
  const payload = Buffer.from(`radar-r2-ok:${new Date().toISOString()}`, 'utf8');

  await putR2Object(config, probeKey, payload, 'text/plain', fetchImpl);
  try {
    const readBack = await getR2Object(config, probeKey, fetchImpl);
    if (!readBack || readBack.body.toString('utf8') !== payload.toString('utf8')) {
      throw new Error('El archivo de prueba se subió pero no pudo verificarse al leerlo de vuelta.');
    }
  } finally {
    await deleteR2Object(config, probeKey, fetchImpl).catch(() => {});
  }

  return {
    ok: true,
    latencyMs: Date.now() - startedAt,
    testKey: probeKey,
    bucket: config.bucket,
    endpoint: config.endpoint,
  };
};

const EXT_TO_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
};

export interface R2MigrationFileItem {
  filename: string;
  orderCode: string | null;
  storageKey: string;
  sizeBytes: number;
  status: 'migrated' | 'would_migrate' | 'missing_on_disk' | 'failed';
  deletedLocal?: boolean;
  error?: string;
}

export interface R2MigrationResult {
  ok: boolean;
  dryRun: boolean;
  deleteLocal: boolean;
  bucket: string;
  scannedTracked: number;
  scannedUntracked: number;
  migratedCount: number;
  migratedBytes: number;
  deletedLocalCount: number;
  missingOnDiskCount: number;
  failedCount: number;
  remainingPendingCount: number;
  foldersTouched: string[];
  errors: Array<{ filename: string; error: string }>;
  sampleItems: R2MigrationFileItem[];
  durationMs: number;
}

let activeR2MigrationPromise: Promise<R2MigrationResult> | null = null;

export const isR2MigrationInProgress = (): boolean => activeR2MigrationPromise !== null;

const findOrderRefForUntrackedFile = async (
  pool: Pool,
  filename: string,
): Promise<{ orderId: number | null; orderCode: string | null }> => {
  const likePattern = `%/uploads/${filename}%`;
  const queries: Array<[string, unknown[]]> = [
    [
      'SELECT o.id AS order_id, o.order_code FROM order_invoices t JOIN orders o ON o.id = t.order_id WHERE t.file_url LIKE ? LIMIT 1',
      [likePattern],
    ],
    [
      'SELECT o.id AS order_id, o.order_code FROM order_core_receipts t JOIN orders o ON o.id = t.order_id WHERE t.file_url LIKE ? LIMIT 1',
      [likePattern],
    ],
    [
      'SELECT o.id AS order_id, o.order_code FROM followup_evidence t JOIN orders o ON o.id = t.order_id WHERE t.file_url LIKE ? LIMIT 1',
      [likePattern],
    ],
    [
      'SELECT o.id AS order_id, o.order_code FROM claims t JOIN orders o ON o.id = t.order_id WHERE t.evidence_files LIKE ? LIMIT 1',
      [likePattern],
    ],
    [
      'SELECT o.id AS order_id, o.order_code FROM refund_requests t JOIN orders o ON o.id = t.order_id WHERE t.evidence_files LIKE ? LIMIT 1',
      [likePattern],
    ],
    [
      'SELECT o.id AS order_id, o.order_code FROM finance_movements t JOIN orders o ON o.id = t.order_id WHERE t.payment_receipt LIKE ? LIMIT 1',
      [likePattern],
    ],
    [
      'SELECT id AS order_id, order_code FROM orders WHERE yard_compatibility LIKE ? LIMIT 1',
      [likePattern],
    ],
  ];

  for (const [sql, params] of queries) {
    try {
      const [rows] = await pool.query<RowDataPacket[]>(sql, params);
      if (rows[0]?.order_id) {
        return {
          orderId: Number(rows[0].order_id),
          orderCode: rows[0].order_code ? String(rows[0].order_code) : null,
        };
      }
    } catch {
      // Table/column may not exist in test schema; continue checking
    }
  }
  return { orderId: null, orderCode: null };
};

/**
 * Safely migrates existing local files in uploads/ to Cloudflare R2 organized by
 * customer order code (<order_code>/<filename>, or general/<filename> when not linked to an order).
 * Idempotent: skips files already stored in R2 and only deletes local files after
 * BOTH the R2 PUT and the DB update succeed.
 */
export const migrateLocalUploadsToR2 = async (
  pool: Pool,
  options: {
    dryRun?: boolean;
    deleteLocal?: boolean;
    batchSize?: number;
    uploadsDir?: string;
    triggeredByUserId?: number | null;
    fetchImpl?: typeof fetch;
    configOverride?: R2StorageConfig;
  } = {},
): Promise<R2MigrationResult> => {
  if (activeR2MigrationPromise) {
    throw Object.assign(new Error('Ya hay una migración a Cloudflare R2 en curso. Espera a que finalice.'), {
      statusCode: 409,
    });
  }

  const run = async (): Promise<R2MigrationResult> => {
    const startedAt = Date.now();
    const dryRun = Boolean(options.dryRun);
    const deleteLocal = options.deleteLocal !== false;
    const batchSize = Math.max(1, Math.min(500, Math.floor(Number(options.batchSize) || 100)));
    const uploadsDir = path.resolve(options.uploadsDir || path.resolve(process.cwd(), 'uploads'));
    const fetchImpl = options.fetchImpl ?? fetch;

    const r2Config = options.configOverride ?? (await readR2Settings(pool));
    if (!isR2ConfigComplete(r2Config)) {
      throw Object.assign(
        new Error('Completa primero las credenciales de Cloudflare R2 (Endpoint, Bucket, Access Key ID y Secret Access Key).'),
        { statusCode: 400 },
      );
    }

    const foldersSet = new Set<string>();
    const errors: Array<{ filename: string; error: string }> = [];
    const sampleItems: R2MigrationFileItem[] = [];

    let scannedTracked = 0;
    let scannedUntracked = 0;
    let migratedCount = 0;
    let migratedBytes = 0;
    let deletedLocalCount = 0;
    let missingOnDiskCount = 0;
    let failedCount = 0;
    let processedWork = 0;

    // 1. Tracked rows in uploaded_files still stored locally
    const yardRefFiles = await collectYardReferenceFilenames(pool);
    const [trackedRows] = await pool.query<RowDataPacket[]>(
      `SELECT f.filename, f.original_name, f.content_type, f.size_bytes, f.order_id, o.order_code
       FROM uploaded_files f
       LEFT JOIN orders o ON o.id = f.order_id
       WHERE COALESCE(f.storage_provider, 'local') <> 'r2'
       ORDER BY f.created_at ASC`,
    );

    const trackedFilenames = new Set<string>();
    for (const row of trackedRows) {
      trackedFilenames.add(path.basename(String(row.filename || '')));
    }

    let remainingTrackedWithDiskFile = 0;

    for (const row of trackedRows) {
      const filename = path.basename(String(row.filename || ''));
      if (!filename || !/^[a-zA-Z0-9._-]+$/.test(filename)) continue;
      scannedTracked += 1;

      const filePath = path.resolve(uploadsDir, filename);
      if (!filePath.startsWith(uploadsDir + path.sep)) continue;

      const stat = await fs.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        missingOnDiskCount += 1;
        if (sampleItems.length < 30) {
          sampleItems.push({
            filename,
            orderCode: row.order_code ? String(row.order_code) : null,
            storageKey: buildR2OrderObjectKey({
              orderCode: row.order_code ? String(row.order_code) : null,
              orderId: row.order_id ?? null,
              filename,
              prefix: r2Config.prefix,
            }),
            sizeBytes: Number(row.size_bytes || 0),
            status: 'missing_on_disk',
          });
        }
        continue;
      }

      if (processedWork >= batchSize) {
        remainingTrackedWithDiskFile += 1;
        continue;
      }

      const orderCode = row.order_code ? String(row.order_code) : null;
      const subfolder = yardRefFiles.has(filename) ? 'yard' : undefined;
      const storageKey = buildR2OrderObjectKey({
        orderCode,
        orderId: row.order_id ?? null,
        filename,
        prefix: r2Config.prefix,
        subfolder,
      });
      const folder = sanitizeOrderFolder(orderCode, row.order_id ?? null);
      foldersSet.add(folder);
      processedWork += 1;

      if (dryRun) {
        migratedCount += 1;
        migratedBytes += stat.size;
        if (sampleItems.length < 30) {
          sampleItems.push({
            filename,
            orderCode,
            storageKey,
            sizeBytes: stat.size,
            status: 'would_migrate',
          });
        }
        continue;
      }

      try {
        const buffer = await fs.readFile(filePath);
        const contentType =
          String(row.content_type || '').trim() ||
          EXT_TO_MIME[path.extname(filename).toLowerCase()] ||
          'application/octet-stream';

        await putR2Object(r2Config, storageKey, buffer, contentType, fetchImpl);

        await pool.execute(
          `UPDATE uploaded_files
           SET storage_provider = 'r2', storage_key = ?, size_bytes = ?
           WHERE filename = ?`,
          [storageKey, buffer.length, filename],
        );

        let deleted = false;
        if (deleteLocal) {
          await fs.unlink(filePath).catch(() => {});
          deletedLocalCount += 1;
          deleted = true;
        }

        migratedCount += 1;
        migratedBytes += buffer.length;
        if (sampleItems.length < 30) {
          sampleItems.push({
            filename,
            orderCode,
            storageKey,
            sizeBytes: buffer.length,
            status: 'migrated',
            deletedLocal: deleted,
          });
        }
      } catch (err) {
        failedCount += 1;
        const message = err instanceof Error ? err.message : 'Error subiendo archivo a R2';
        errors.push({ filename, error: message });
        if (sampleItems.length < 30) {
          sampleItems.push({
            filename,
            orderCode,
            storageKey,
            sizeBytes: stat.size,
            status: 'failed',
            error: message,
          });
        }
      }
    }

    // 2. Untracked regular files sitting directly in uploads/ (excluding backups/ and pbx-recordings/)
    let remainingUntracked = 0;
    const allKnownFilenames = new Set<string>(trackedFilenames);
    try {
      const [r2Already] = await pool.query<RowDataPacket[]>(
        "SELECT filename FROM uploaded_files WHERE storage_provider = 'r2'",
      );
      for (const r of r2Already) {
        allKnownFilenames.add(path.basename(String(r.filename || '')));
      }
    } catch {
      // ignore
    }

    const dirEntries = await fs.readdir(uploadsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of dirEntries) {
      if (!entry.isFile()) continue;
      const filename = path.basename(entry.name);
      if (!filename || filename.startsWith('.') || allKnownFilenames.has(filename)) continue;
      if (!/^[a-zA-Z0-9._-]+$/.test(filename)) continue;

      const ext = path.extname(filename).toLowerCase();
      const contentType = EXT_TO_MIME[ext];
      if (!contentType) continue; // Only migrate recognized media/document uploads

      scannedUntracked += 1;
      const filePath = path.resolve(uploadsDir, filename);
      if (!filePath.startsWith(uploadsDir + path.sep)) continue;
      const stat = await fs.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) continue;

      if (processedWork >= batchSize) {
        remainingUntracked += 1;
        continue;
      }

      const ref = await findOrderRefForUntrackedFile(pool, filename);
      const storageKey = buildR2OrderObjectKey({
        orderCode: ref.orderCode,
        orderId: ref.orderId,
        filename,
        prefix: r2Config.prefix,
        subfolder: yardRefFiles.has(filename) ? 'yard' : undefined,
      });
      foldersSet.add(sanitizeOrderFolder(ref.orderCode, ref.orderId));
      processedWork += 1;

      if (dryRun) {
        migratedCount += 1;
        migratedBytes += stat.size;
        if (sampleItems.length < 30) {
          sampleItems.push({
            filename,
            orderCode: ref.orderCode,
            storageKey,
            sizeBytes: stat.size,
            status: 'would_migrate',
          });
        }
        continue;
      }

      try {
        const buffer = await fs.readFile(filePath);
        await putR2Object(r2Config, storageKey, buffer, contentType, fetchImpl);

        await pool.execute(
          `INSERT INTO uploaded_files (filename, original_name, content_type, size_bytes, user_id, order_id, storage_provider, storage_key)
           VALUES (?, ?, ?, ?, ?, ?, 'r2', ?)
           ON DUPLICATE KEY UPDATE storage_provider = 'r2', storage_key = VALUES(storage_key)`,
          [
            filename,
            filename,
            contentType,
            buffer.length,
            options.triggeredByUserId ?? 1,
            ref.orderId,
            storageKey,
          ],
        );

        let deleted = false;
        if (deleteLocal) {
          await fs.unlink(filePath).catch(() => {});
          deletedLocalCount += 1;
          deleted = true;
        }

        migratedCount += 1;
        migratedBytes += buffer.length;
        if (sampleItems.length < 30) {
          sampleItems.push({
            filename,
            orderCode: ref.orderCode,
            storageKey,
            sizeBytes: buffer.length,
            status: 'migrated',
            deletedLocal: deleted,
          });
        }
      } catch (err) {
        failedCount += 1;
        const message = err instanceof Error ? err.message : 'Error subiendo archivo no registrado a R2';
        errors.push({ filename, error: message });
        if (sampleItems.length < 30) {
          sampleItems.push({
            filename,
            orderCode: ref.orderCode,
            storageKey,
            sizeBytes: stat.size,
            status: 'failed',
            error: message,
          });
        }
      }
    }

    return {
      ok: failedCount === 0,
      dryRun,
      deleteLocal,
      bucket: r2Config.bucket,
      scannedTracked,
      scannedUntracked,
      migratedCount,
      migratedBytes,
      deletedLocalCount,
      missingOnDiskCount,
      failedCount,
      remainingPendingCount: remainingTrackedWithDiskFile + remainingUntracked,
      foldersTouched: Array.from(foldersSet).sort(),
      errors: errors.slice(0, 50),
      sampleItems,
      durationMs: Date.now() - startedAt,
    };
  };

  activeR2MigrationPromise = run();
  try {
    return await activeR2MigrationPromise;
  } finally {
    activeR2MigrationPromise = null;
  }
};

// ==========================================
// BACKGROUND 2-STEP R2 SYNC & VERIFY/PURGE JOB MANAGER
// ==========================================

export type R2JobMode = 'sync' | 'verify_and_purge' | 'resync_yard';
export type R2JobStatus = 'idle' | 'running' | 'paused' | 'completed' | 'failed';

export interface R2BackgroundJobState {
  jobId: string | null;
  mode: R2JobMode | null;
  status: R2JobStatus;
  deleteLocal: boolean;
  bucket: string;
  totalCount: number;
  processedCount: number;
  succeededCount: number;
  succeededBytes: number;
  deletedLocalCount: number;
  freedBytes: number;
  missingOnDiskCount: number;
  missingInR2Count: number;
  failedCount: number;
  currentFile: string | null;
  foldersTouched: string[];
  errors: Array<{ filename: string; error: string }>;
  startedAt: string | null;
  finishedAt: string | null;
  cancelRequested: boolean;
}

const createIdleJobState = (): R2BackgroundJobState => ({
  jobId: null,
  mode: null,
  status: 'idle',
  deleteLocal: false,
  bucket: '',
  totalCount: 0,
  processedCount: 0,
  succeededCount: 0,
  succeededBytes: 0,
  deletedLocalCount: 0,
  freedBytes: 0,
  missingOnDiskCount: 0,
  missingInR2Count: 0,
  failedCount: 0,
  currentFile: null,
  foldersTouched: [],
  errors: [],
  startedAt: null,
  finishedAt: null,
  cancelRequested: false,
});

let bgJobState: R2BackgroundJobState = createIdleJobState();
let bgJobPromise: Promise<R2BackgroundJobState> | null = null;

export const getR2JobState = (): R2BackgroundJobState => ({
  ...bgJobState,
  foldersTouched: [...bgJobState.foldersTouched],
  errors: [...bgJobState.errors],
});

export const pauseR2Job = (): R2BackgroundJobState => {
  if (bgJobState.status === 'running') {
    bgJobState.cancelRequested = true;
  }
  return getR2JobState();
};

export const waitForActiveR2Job = async (): Promise<R2BackgroundJobState> => {
  if (bgJobPromise) return bgJobPromise;
  return getR2JobState();
};

export const resetR2JobStateForTest = (): void => {
  bgJobState = createIdleJobState();
  bgJobPromise = null;
};

interface SyncQueueItem {
  kind: 'tracked' | 'untracked';
  filename: string;
  filePath: string;
  sizeBytes: number;
  contentType: string;
  orderId: number | null;
  orderCode: string | null;
  storageKey: string;
  folder: string;
}

interface PurgeQueueItem {
  filename: string;
  filePath: string;
  sizeBytes: number;
  storageKey: string;
  folder: string;
}

interface YardResyncQueueItem {
  filename: string;
  filePath: string;
  contentType: string;
  orderId: number | null;
  orderCode: string | null;
  currentProvider: 'r2' | 'local';
  oldStorageKey: string | null;
  targetStorageKey: string;
  folder: string;
}

export const startR2BackgroundJob = async (
  pool: Pool,
  options: {
    mode: R2JobMode;
    deleteLocal?: boolean;
    uploadsDir?: string;
    triggeredByUserId?: number | null;
    fetchImpl?: typeof fetch;
    configOverride?: R2StorageConfig;
    onFinished?: (finalState: R2BackgroundJobState) => Promise<void> | void;
  },
): Promise<R2BackgroundJobState> => {
  if (bgJobState.status === 'running' || activeR2MigrationPromise) {
    throw Object.assign(
      new Error('Ya hay un proceso de Cloudflare R2 ejecutándose en segundo plano. Espera a que termine o páusalo.'),
      { statusCode: 409 },
    );
  }

  const r2Config = options.configOverride ?? (await readR2Settings(pool));
  if (!isR2ConfigComplete(r2Config)) {
    throw Object.assign(
      new Error('Completa primero las credenciales de Cloudflare R2 (Endpoint, Bucket, Access Key ID y Secret Access Key).'),
      { statusCode: 400 },
    );
  }

  const uploadsDir = path.resolve(options.uploadsDir || path.resolve(process.cwd(), 'uploads'));
  const fetchImpl = options.fetchImpl ?? fetch;
  const mode = options.mode;
  const deleteLocal = mode === 'verify_and_purge' ? true : Boolean(options.deleteLocal);
  const jobId = `r2job-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  // Pre-scan queue synchronously before returning 202 so UI immediately gets exact totalCount
  const syncQueue: SyncQueueItem[] = [];
  const purgeQueue: PurgeQueueItem[] = [];
  const yardResyncQueue: YardResyncQueueItem[] = [];
  let preMissingOnDisk = 0;

  if (mode === 'sync') {
    const yardRefFiles = await collectYardReferenceFilenames(pool);
    const [trackedRows] = await pool.query<RowDataPacket[]>(
      `SELECT f.filename, f.content_type, f.size_bytes, f.order_id, o.order_code
       FROM uploaded_files f
       LEFT JOIN orders o ON o.id = f.order_id
       WHERE COALESCE(f.storage_provider, 'local') <> 'r2'
       ORDER BY f.created_at ASC`,
    );

    const knownFilenames = new Set<string>();
    for (const row of trackedRows) {
      const filename = path.basename(String(row.filename || ''));
      if (!filename || !/^[a-zA-Z0-9._-]+$/.test(filename)) continue;
      knownFilenames.add(filename);
      const filePath = path.resolve(uploadsDir, filename);
      if (!filePath.startsWith(uploadsDir + path.sep)) continue;
      const stat = await fs.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        preMissingOnDisk += 1;
        continue;
      }
      const orderCode = row.order_code ? String(row.order_code) : null;
      const orderId = row.order_id !== undefined && row.order_id !== null ? Number(row.order_id) : null;
      const subfolder = yardRefFiles.has(filename) ? 'yard' : undefined;
      syncQueue.push({
        kind: 'tracked',
        filename,
        filePath,
        sizeBytes: stat.size,
        contentType:
          String(row.content_type || '').trim() ||
          EXT_TO_MIME[path.extname(filename).toLowerCase()] ||
          'application/octet-stream',
        orderId,
        orderCode,
        storageKey: buildR2OrderObjectKey({ orderCode, orderId, filename, prefix: r2Config.prefix, subfolder }),
        folder: subfolder ? `${sanitizeOrderFolder(orderCode, orderId)}/${subfolder}` : sanitizeOrderFolder(orderCode, orderId),
      });
    }

    try {
      const [r2Rows] = await pool.query<RowDataPacket[]>(
        "SELECT filename FROM uploaded_files WHERE storage_provider = 'r2'",
      );
      for (const r of r2Rows) {
        if (r.filename) knownFilenames.add(path.basename(String(r.filename)));
      }
    } catch {
      // ignore
    }

    const dirEntries = await fs.readdir(uploadsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of dirEntries) {
      if (!entry.isFile()) continue;
      const filename = path.basename(entry.name);
      if (!filename || filename.startsWith('.') || knownFilenames.has(filename)) continue;
      if (!/^[a-zA-Z0-9._-]+$/.test(filename)) continue;
      const contentType = EXT_TO_MIME[path.extname(filename).toLowerCase()];
      if (!contentType) continue;
      const filePath = path.resolve(uploadsDir, filename);
      if (!filePath.startsWith(uploadsDir + path.sep)) continue;
      const stat = await fs.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) continue;
      const ref = await findOrderRefForUntrackedFile(pool, filename);
      const subfolder = yardRefFiles.has(filename) ? 'yard' : undefined;
      syncQueue.push({
        kind: 'untracked',
        filename,
        filePath,
        sizeBytes: stat.size,
        contentType,
        orderId: ref.orderId,
        orderCode: ref.orderCode,
        storageKey: buildR2OrderObjectKey({
          orderCode: ref.orderCode,
          orderId: ref.orderId,
          filename,
          prefix: r2Config.prefix,
          subfolder,
        }),
        folder: subfolder ? `${sanitizeOrderFolder(ref.orderCode, ref.orderId)}/${subfolder}` : sanitizeOrderFolder(ref.orderCode, ref.orderId),
      });
    }
  } else if (mode === 'verify_and_purge') {
    // mode === 'verify_and_purge': only files already marked 'r2' that STILL exist locally on disk
    const [r2Rows] = await pool.query<RowDataPacket[]>(
      `SELECT f.filename, f.storage_key, f.order_id, o.order_code
       FROM uploaded_files f
       LEFT JOIN orders o ON o.id = f.order_id
       WHERE f.storage_provider = 'r2' AND f.storage_key IS NOT NULL AND f.storage_key <> ''
       ORDER BY f.created_at ASC`,
    );

    for (const row of r2Rows) {
      const filename = path.basename(String(row.filename || ''));
      const storageKey = String(row.storage_key || '').trim();
      if (!filename || !storageKey || !/^[a-zA-Z0-9._-]+$/.test(filename)) continue;
      const filePath = path.resolve(uploadsDir, filename);
      if (!filePath.startsWith(uploadsDir + path.sep)) continue;
      const stat = await fs.stat(filePath).catch(() => null);
      if (!stat || !stat.isFile()) continue;
      purgeQueue.push({
        filename,
        filePath,
        sizeBytes: stat.size,
        storageKey,
        folder: sanitizeOrderFolder(
          row.order_code ? String(row.order_code) : null,
          row.order_id !== undefined && row.order_id !== null ? Number(row.order_id) : null,
        ),
      });
    }
  } else {
    // mode === 'resync_yard': ensure every Yard motor/transmission reference photo lives in <ORD-XXXX>/yard/<file> in R2
    const yardRefFiles = await collectYardReferenceFilenames(pool);
    if (yardRefFiles.size > 0) {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT f.filename, f.content_type, f.order_id,
                COALESCE(f.storage_provider, 'local') AS storage_provider,
                f.storage_key, o.order_code
         FROM uploaded_files f
         LEFT JOIN orders o ON o.id = f.order_id
         ORDER BY f.created_at ASC`,
      );
      for (const row of rows) {
        const filename = path.basename(String(row.filename || ''));
        if (!filename || !yardRefFiles.has(filename)) continue;
        const orderCode = row.order_code ? String(row.order_code) : null;
        const orderId = row.order_id !== undefined && row.order_id !== null ? Number(row.order_id) : null;
        const targetStorageKey = buildR2OrderObjectKey({
          orderCode,
          orderId,
          filename,
          prefix: r2Config.prefix,
          subfolder: 'yard',
        });
        const currentProvider: 'r2' | 'local' = String(row.storage_provider) === 'r2' ? 'r2' : 'local';
        const oldStorageKey = row.storage_key ? String(row.storage_key).trim() : null;

        // Already stored in R2 at exact /yard/ target key -> skip
        if (currentProvider === 'r2' && oldStorageKey === targetStorageKey) continue;

        const filePath = path.resolve(uploadsDir, filename);
        if (currentProvider === 'local') {
          const stat = filePath.startsWith(uploadsDir + path.sep)
            ? await fs.stat(filePath).catch(() => null)
            : null;
          if (!stat || !stat.isFile()) {
            preMissingOnDisk += 1;
            continue;
          }
        }

        yardResyncQueue.push({
          filename,
          filePath,
          contentType:
            String(row.content_type || '').trim() ||
            EXT_TO_MIME[path.extname(filename).toLowerCase()] ||
            'image/jpeg',
          orderId,
          orderCode,
          currentProvider,
          oldStorageKey,
          targetStorageKey,
          folder: `${sanitizeOrderFolder(orderCode, orderId)}/yard`,
        });
      }
    }
  }

  const totalCount =
    mode === 'sync'
      ? syncQueue.length
      : mode === 'verify_and_purge'
        ? purgeQueue.length
        : yardResyncQueue.length;
  const nowIso = new Date().toISOString();

  bgJobState = {
    jobId,
    mode,
    status: totalCount === 0 ? 'completed' : 'running',
    deleteLocal,
    bucket: r2Config.bucket,
    totalCount,
    processedCount: 0,
    succeededCount: 0,
    succeededBytes: 0,
    deletedLocalCount: 0,
    freedBytes: 0,
    missingOnDiskCount: preMissingOnDisk,
    missingInR2Count: 0,
    failedCount: 0,
    currentFile: null,
    foldersTouched: [],
    errors: [],
    startedAt: nowIso,
    finishedAt: totalCount === 0 ? nowIso : null,
    cancelRequested: false,
  };

  if (totalCount === 0) {
    bgJobPromise = Promise.resolve(getR2JobState());
    return getR2JobState();
  }

  const foldersSet = new Set<string>();

  const executeBackground = async (): Promise<R2BackgroundJobState> => {
    try {
      if (mode === 'sync') {
        for (const item of syncQueue) {
          if (bgJobState.cancelRequested) {
            bgJobState.status = 'paused';
            bgJobState.currentFile = null;
            bgJobState.finishedAt = new Date().toISOString();
            break;
          }

          bgJobState.currentFile = `${item.folder}/${item.filename}`;
          try {
            const buffer = await fs.readFile(item.filePath);
            await putR2Object(r2Config, item.storageKey, buffer, item.contentType, fetchImpl);

            if (item.kind === 'tracked') {
              await pool.execute(
                `UPDATE uploaded_files
                 SET storage_provider = 'r2', storage_key = ?, size_bytes = ?
                 WHERE filename = ?`,
                [item.storageKey, buffer.length, item.filename],
              );
            } else {
              await pool.execute(
                `INSERT INTO uploaded_files (filename, original_name, content_type, size_bytes, user_id, order_id, storage_provider, storage_key)
                 VALUES (?, ?, ?, ?, ?, ?, 'r2', ?)
                 ON DUPLICATE KEY UPDATE storage_provider = 'r2', storage_key = VALUES(storage_key)`,
                [
                  item.filename,
                  item.filename,
                  item.contentType,
                  buffer.length,
                  options.triggeredByUserId ?? 1,
                  item.orderId,
                  item.storageKey,
                ],
              );
            }

            if (deleteLocal) {
              await fs.unlink(item.filePath).catch(() => {});
              bgJobState.deletedLocalCount += 1;
              bgJobState.freedBytes += buffer.length;
            }

            foldersSet.add(item.folder);
            bgJobState.foldersTouched = Array.from(foldersSet).sort();
            bgJobState.succeededCount += 1;
            bgJobState.succeededBytes += buffer.length;
          } catch (err) {
            bgJobState.failedCount += 1;
            const message = err instanceof Error ? err.message : 'Error subiendo archivo a R2';
            if (bgJobState.errors.length < 50) {
              bgJobState.errors.push({ filename: item.filename, error: message });
            }
          } finally {
            bgJobState.processedCount += 1;
          }
        }
      } else if (mode === 'verify_and_purge') {
        for (const item of purgeQueue) {
          if (bgJobState.cancelRequested) {
            bgJobState.status = 'paused';
            bgJobState.currentFile = null;
            bgJobState.finishedAt = new Date().toISOString();
            break;
          }

          bgJobState.currentFile = `${item.folder}/${item.filename}`;
          try {
            const head = await headR2Object(r2Config, item.storageKey, fetchImpl);
            if (!head.exists || head.contentLength <= 0) {
              bgJobState.missingInR2Count += 1;
              bgJobState.failedCount += 1;
              if (bgJobState.errors.length < 50) {
                bgJobState.errors.push({
                  filename: item.filename,
                  error: 'No verificado en Cloudflare R2 — copia local conservada por seguridad.',
                });
              }
            } else {
              await fs.unlink(item.filePath);
              foldersSet.add(item.folder);
              bgJobState.foldersTouched = Array.from(foldersSet).sort();
              bgJobState.succeededCount += 1;
              bgJobState.succeededBytes += item.sizeBytes;
              bgJobState.deletedLocalCount += 1;
              bgJobState.freedBytes += item.sizeBytes;
            }
          } catch (err) {
            bgJobState.failedCount += 1;
            const message = err instanceof Error ? err.message : 'Error verificando objeto en R2';
            if (bgJobState.errors.length < 50) {
              bgJobState.errors.push({ filename: item.filename, error: message });
            }
          } finally {
            bgJobState.processedCount += 1;
          }
        }
      } else {
        // mode === 'resync_yard': move existing R2 Yard photos into /yard/ or upload local Yard photos to /yard/
        for (const item of yardResyncQueue) {
          if (bgJobState.cancelRequested) {
            bgJobState.status = 'paused';
            bgJobState.currentFile = null;
            bgJobState.finishedAt = new Date().toISOString();
            break;
          }

          bgJobState.currentFile = `${item.folder}/${item.filename}`;
          try {
            let buffer: Buffer | null = null;
            let contentType = item.contentType;

            if (item.currentProvider === 'r2' && item.oldStorageKey) {
              const existingObj = await getR2Object(r2Config, item.oldStorageKey, fetchImpl);
              if (existingObj) {
                buffer = existingObj.body;
                if (existingObj.contentType && existingObj.contentType !== 'application/octet-stream') {
                  contentType = existingObj.contentType;
                }
              }
            }
            if (!buffer) {
              const stat = item.filePath.startsWith(uploadsDir + path.sep)
                ? await fs.stat(item.filePath).catch(() => null)
                : null;
              if (stat?.isFile()) {
                buffer = await fs.readFile(item.filePath);
              }
            }
            if (!buffer) {
              bgJobState.missingInR2Count += 1;
              bgJobState.failedCount += 1;
              if (bgJobState.errors.length < 50) {
                bgJobState.errors.push({
                  filename: item.filename,
                  error: 'No se encontró la foto de Yard ni en R2 ni en disco local.',
                });
              }
              continue;
            }

            // 1. Upload into <ORD-XXXX>/yard/<filename>
            await putR2Object(r2Config, item.targetStorageKey, buffer, contentType, fetchImpl);

            // 2. Update DB pointer atomically
            await pool.execute(
              `UPDATE uploaded_files
               SET storage_provider = 'r2', storage_key = ?, size_bytes = ?
               WHERE filename = ?`,
              [item.targetStorageKey, buffer.length, item.filename],
            );

            // 3. Remove old misplaced R2 object ONLY after new key + DB update succeeded
            if (item.currentProvider === 'r2' && item.oldStorageKey && item.oldStorageKey !== item.targetStorageKey) {
              await deleteR2Object(r2Config, item.oldStorageKey, fetchImpl).catch(() => {});
            }

            foldersSet.add(item.folder);
            bgJobState.foldersTouched = Array.from(foldersSet).sort();
            bgJobState.succeededCount += 1;
            bgJobState.succeededBytes += buffer.length;
          } catch (err) {
            bgJobState.failedCount += 1;
            const message = err instanceof Error ? err.message : 'Error resincronizando foto de Yard';
            if (bgJobState.errors.length < 50) {
              bgJobState.errors.push({ filename: item.filename, error: message });
            }
          } finally {
            bgJobState.processedCount += 1;
          }
        }
      }

      if (bgJobState.status === 'running') {
        bgJobState.status = bgJobState.failedCount > 0 && bgJobState.succeededCount === 0 ? 'failed' : 'completed';
        bgJobState.currentFile = null;
        bgJobState.finishedAt = new Date().toISOString();
      }
    } catch (fatalErr) {
      bgJobState.status = 'failed';
      bgJobState.currentFile = null;
      bgJobState.finishedAt = new Date().toISOString();
      if (bgJobState.errors.length < 50) {
        bgJobState.errors.push({
          filename: '_job',
          error: fatalErr instanceof Error ? fatalErr.message : 'Error inesperado en proceso R2',
        });
      }
    }

    const finalSnap = getR2JobState();
    try {
      await options.onFinished?.(finalSnap);
    } catch {
      // ignore audit callback errors
    }
    return finalSnap;
  };

  bgJobPromise = executeBackground();
  return getR2JobState();
};

// ==========================================
// AUTOMATIC BACKGROUND R2 SYNC SCHEDULER
// ==========================================

let autoSyncRunning = false;

export const runR2AutoSyncTick = async (
  pool: Pool,
  options?: {
    uploadsDir?: string;
    fetchImpl?: typeof fetch;
    configOverride?: R2StorageConfig;
  },
): Promise<{ ran: boolean; migratedCount: number; deletedLocalCount: number; failedCount: number }> => {
  if (autoSyncRunning || bgJobState.status === 'running' || activeR2MigrationPromise) {
    return { ran: false, migratedCount: 0, deletedLocalCount: 0, failedCount: 0 };
  }

  const r2Config = options?.configOverride ?? (await readR2Settings(pool));
  if (!isR2Ready(r2Config)) {
    return { ran: false, migratedCount: 0, deletedLocalCount: 0, failedCount: 0 };
  }

  autoSyncRunning = true;
  try {
    const result = await migrateLocalUploadsToR2(pool, {
      dryRun: false,
      deleteLocal: true,
      batchSize: 25,
      uploadsDir: options?.uploadsDir,
      fetchImpl: options?.fetchImpl,
      configOverride: r2Config,
    });
    if (result.migratedCount > 0 || result.failedCount > 0) {
      console.log(
        `[R2 AutoSync] Subidos automáticamente: ${result.migratedCount} · Liberados locales: ${result.deletedLocalCount} · Errores: ${result.failedCount}`,
      );
    }
    return {
      ran: true,
      migratedCount: result.migratedCount,
      deletedLocalCount: result.deletedLocalCount,
      failedCount: result.failedCount,
    };
  } catch (err) {
    console.warn('[R2 AutoSync] Error en sincronización automática:', err instanceof Error ? err.message : err);
    return { ran: false, migratedCount: 0, deletedLocalCount: 0, failedCount: 1 };
  } finally {
    autoSyncRunning = false;
  }
};

export const startR2AutoSyncScheduler = (
  pool: Pool,
  intervalMs = 2 * 60 * 1000,
): (() => void) => {
  const initialTimer = setTimeout(() => {
    void runR2AutoSyncTick(pool);
  }, 15_000);
  initialTimer.unref?.();

  const periodicTimer = setInterval(() => {
    void runR2AutoSyncTick(pool);
  }, intervalMs);
  periodicTimer.unref?.();

  return () => {
    clearTimeout(initialTimer);
    clearInterval(periodicTimer);
  };
};
