import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { requireRole, type Claims } from './auth';
import { recordAuditLog } from './audit';
import { readBody, sendJson } from './http';

export type PrintJobStatus = 'pending' | 'printing' | 'printed' | 'error';

export interface PrintJobRecord {
  id: number;
  order_id: number | null;
  order_code?: string | null;
  pieza: string;
  vin: string | null;
  ubicacion: string | null;
  qr_data: string | null;
  status: PrintJobStatus;
  error_msg: string | null;
  created_by: number | null;
  created_by_name?: string | null;
  created_at: string;
  printed_at: string | null;
}

const optionalTrimmedString = (max: number) =>
  z.preprocess(
    (value) => {
      if (value === undefined || value === null) return null;
      const trimmed = String(value).trim();
      return trimmed.length === 0 ? null : trimmed;
    },
    z.string().max(max).nullable(),
  );

const optionalOrderId = z.preprocess(
  (value) => {
    if (value === undefined || value === null || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : value;
  },
  z.number().int().positive().nullable(),
);

export const createPrintJobSchema = z.object({
  order_id: optionalOrderId.optional().default(null),
  pieza: z.string().trim().min(1, 'El campo pieza es obligatorio').max(150),
  vin: optionalTrimmedString(50).optional().default(null),
  ubicacion: optionalTrimmedString(50).optional().default(null),
  qr_data: optionalTrimmedString(2000).optional().default(null),
});

export const completePrintJobSchema = z.object({
  status: z.enum(['printed', 'error']),
  error_msg: optionalTrimmedString(1000).optional().default(null),
});

export const updatePrinterConfigSchema = z
  .object({
    token: z.string().trim().min(12, 'El token debe tener al menos 12 caracteres').max(128).regex(/^\S+$/, 'El token no puede contener espacios').optional(),
    generate: z.boolean().optional(),
  })
  .refine((data) => data.generate === true || Boolean(data.token), {
    message: 'Debes indicar un token válido o solicitar generación automática',
  });

export const PRINTER_TOKEN_SETTING_KEY = 'printer.token';

export interface ActivePrinterTokenInfo {
  token: string;
  source: 'database' | 'env' | 'none';
  updatedAt: string | null;
}

export const getConfiguredPrinterToken = (): string =>
  String(process.env.PRINTER_TOKEN || '').trim();

export const maskPrinterToken = (token: string): string | null => {
  const clean = token.trim();
  if (!clean) return null;
  if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
};

export const resolveActivePrinterToken = async (pool: Pool): Promise<ActivePrinterTokenInfo> => {
  try {
    if (typeof pool?.query === 'function') {
      const [rows] = await pool.query<RowDataPacket[]>(
        'SELECT setting_value, updated_at FROM app_settings WHERE setting_key = ? LIMIT 1',
        [PRINTER_TOKEN_SETTING_KEY],
      );
      const dbToken = String(rows[0]?.setting_value ?? '').trim();
      if (dbToken) {
        return {
          token: dbToken,
          source: 'database',
          updatedAt: toIsoOrNull(rows[0]?.updated_at),
        };
      }
    }
  } catch {
    // Fallback to env variable if app_settings is unavailable
  }

  const envToken = getConfiguredPrinterToken();
  if (envToken) {
    return { token: envToken, source: 'env', updatedAt: null };
  }
  return { token: '', source: 'none', updatedAt: null };
};

export const verifyPrinterToken = (
  providedToken: string | undefined,
  expectedToken: string | undefined,
): boolean => {
  const provided = typeof providedToken === 'string' ? providedToken.trim() : '';
  const expected = typeof expectedToken === 'string' ? expectedToken.trim() : '';
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};

const extractHeaderToken = (request: IncomingMessage): string | undefined => {
  const raw = request.headers['x-printer-token'];
  return Array.isArray(raw) ? raw[0] : raw;
};

const toIsoOrNull = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
};

export const mapPrintJobRow = (row: RowDataPacket): PrintJobRecord => ({
  id: Number(row.id),
  order_id: row.order_id === null || row.order_id === undefined ? null : Number(row.order_id),
  order_code: row.order_code ? String(row.order_code) : null,
  pieza: String(row.pieza || ''),
  vin: row.vin ? String(row.vin) : null,
  ubicacion: row.ubicacion ? String(row.ubicacion) : null,
  qr_data: row.qr_data ? String(row.qr_data) : null,
  status: String(row.status || 'pending') as PrintJobStatus,
  error_msg: row.error_msg ? String(row.error_msg) : null,
  created_by: row.created_by === null || row.created_by === undefined ? null : Number(row.created_by),
  created_by_name: row.created_by_name ? String(row.created_by_name) : null,
  created_at: toIsoOrNull(row.created_at) || new Date().toISOString(),
  printed_at: toIsoOrNull(row.printed_at),
});

const parseCreatedBy = (claims: Claims): number | null => {
  const raw = claims.sub;
  if (raw === undefined || raw === null) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (buffer: Buffer): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

export interface ZipEntry {
  name: string;
  content: Buffer;
}

export const buildZipArchive = (entries: ZipEntry[], now = new Date()): Buffer => {
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((Math.floor(now.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.content;
    const compressed = deflateRawSync(uncompressed);
    const checksum = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10); // DEFLATE
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, endRecord]);
};

const resolveRadarPublicUrl = (request: IncomingMessage): string => {
  const configured = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const rawProto = Array.isArray(request.headers['x-forwarded-proto'])
    ? request.headers['x-forwarded-proto'][0]
    : request.headers['x-forwarded-proto'];
  const proto = rawProto === 'https' ? 'https' : 'http';
  const host = String(request.headers.host || '127.0.0.1:3000').trim();
  return `${proto}://${host}`;
};

const AGENT_PACKAGE_FILES = ['agent.py', 'requirements.txt', '.env.example', 'README.md'] as const;

export const isPrinterAgentCompletePath = (pathname: string): boolean =>
  /^\/api\/print-jobs\/\d+\/complete$/.test(pathname);

/**
 * Endpoints exclusivos del agente de impresión local (autenticados con x-printer-token):
 * - GET /api/print-jobs/next
 * - PATCH /api/print-jobs/:id/complete
 */
export async function handlePrinterAgentRequest(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  pool: Pool,
  broadcast?: (event: string, data?: Record<string, unknown>) => void,
): Promise<boolean> {
  const isNext = request.method === 'GET' && pathname === '/api/print-jobs/next';
  const completeMatch =
    request.method === 'PATCH' ? pathname.match(/^\/api\/print-jobs\/(\d+)\/complete$/) : null;

  if (!isNext && !completeMatch) return false;

  const { token: expectedToken } = await resolveActivePrinterToken(pool);
  if (!expectedToken) {
    sendJson(response, 503, { message: 'PRINTER_TOKEN no configurado en el servidor' });
    return true;
  }

  const providedToken = extractHeaderToken(request);
  if (!verifyPrinterToken(providedToken, expectedToken)) {
    sendJson(response, 401, { message: 'Token de impresora inválido' });
    return true;
  }

  if (isNext) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT pj.id, pj.order_id, o.order_code, pj.pieza, pj.vin, pj.ubicacion, pj.qr_data,
                pj.status, pj.error_msg, pj.created_by, pj.created_at, pj.printed_at
         FROM print_jobs pj
         LEFT JOIN orders o ON o.id = pj.order_id
         WHERE pj.status = 'pending'
         ORDER BY pj.created_at ASC, pj.id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
      );

      const nextRow = rows[0];
      if (!nextRow) {
        await connection.commit();
        sendJson(response, 200, { job: null });
        return true;
      }

      await connection.execute(
        `UPDATE print_jobs SET status = 'printing', error_msg = NULL WHERE id = ?`,
        [nextRow.id],
      );
      await connection.commit();

      const job = mapPrintJobRow({ ...nextRow, status: 'printing', error_msg: null });
      broadcast?.('print_jobs_updated', { jobId: job.id, status: 'printing' });
      sendJson(response, 200, { job });
      return true;
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }
  }

  // PATCH /api/print-jobs/:id/complete
  const jobId = Number(completeMatch![1]);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    sendJson(response, 400, { message: 'ID de trabajo de impresión inválido' });
    return true;
  }

  const body = completePrintJobSchema.parse(await readBody(request));
  const errorMsg = body.status === 'error' ? (body.error_msg || 'Error desconocido al imprimir') : null;

  const [result] = await pool.execute<ResultSetHeader>(
    `UPDATE print_jobs
     SET status = ?, error_msg = ?, printed_at = NOW()
     WHERE id = ?`,
    [body.status, errorMsg, jobId],
  );

  if (result.affectedRows === 0) {
    sendJson(response, 404, { message: 'Trabajo de impresión no encontrado' });
    return true;
  }

  const [updatedRows] = await pool.query<RowDataPacket[]>(
    `SELECT pj.id, pj.order_id, o.order_code, pj.pieza, pj.vin, pj.ubicacion, pj.qr_data,
            pj.status, pj.error_msg, pj.created_by, u.name AS created_by_name,
            pj.created_at, pj.printed_at
     FROM print_jobs pj
     LEFT JOIN orders o ON o.id = pj.order_id
     LEFT JOIN users u ON u.id = pj.created_by
     WHERE pj.id = ?
     LIMIT 1`,
    [jobId],
  );

  const job = updatedRows[0] ? mapPrintJobRow(updatedRows[0]) : null;
  broadcast?.('print_jobs_updated', { jobId, status: body.status });
  sendJson(response, 200, { ok: true, job });
  return true;
}

/**
 * Endpoints de usuario autenticado (sesión JWT + CSRF estándar de Radar):
 * - POST /api/print-jobs
 * - GET /api/print-jobs
 * - GET /api/print-jobs/config (solo Super Admin / admin)
 * - PUT /api/print-jobs/config (solo Super Admin / admin)
 * - GET /api/print-jobs/agent-package (solo Super Admin / admin)
 */
export async function handlePrintJobsUserRequest(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  claims: Claims,
  pool: Pool,
  broadcast?: (event: string, data?: Record<string, unknown>) => void,
): Promise<boolean> {
  if (pathname === '/api/print-jobs/config') {
    if (!requireRole(response, claims, 'admin')) return true;

    if (request.method === 'GET') {
      const active = await resolveActivePrinterToken(pool);
      sendJson(response, 200, {
        configured: Boolean(active.token),
        source: active.source,
        maskedToken: maskPrinterToken(active.token),
        tokenLength: active.token.length,
        updatedAt: active.updatedAt,
      });
      return true;
    }

    if (request.method === 'PUT') {
      const payload = updatePrinterConfigSchema.parse(await readBody(request));
      const nextToken = payload.generate
        ? crypto.randomBytes(24).toString('hex')
        : String(payload.token || '').trim();
      const updatedBy = parseCreatedBy(claims);

      await pool.execute(
        `INSERT INTO app_settings (setting_key, setting_value, updated_by)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE
           setting_value = VALUES(setting_value),
           updated_by = VALUES(updated_by),
           updated_at = CURRENT_TIMESTAMP`,
        [PRINTER_TOKEN_SETTING_KEY, nextToken, updatedBy],
      );

      void recordAuditLog(pool, {
        userId: updatedBy ?? undefined,
        action: 'PRINT_AGENT_TOKEN_UPDATED',
        resourceType: 'print_jobs',
        details: {
          mode: payload.generate ? 'generated' : 'manual',
          tokenLength: nextToken.length,
        },
      }).catch(() => {});

      sendJson(response, 200, {
        ok: true,
        configured: true,
        source: 'database',
        token: nextToken,
        maskedToken: maskPrinterToken(nextToken),
        tokenLength: nextToken.length,
        updatedAt: new Date().toISOString(),
      });
      return true;
    }

    return false;
  }

  if (request.method === 'GET' && pathname === '/api/print-jobs/agent-package') {
    if (!requireRole(response, claims, 'admin')) return true;

    const agentDir = path.resolve(process.cwd(), 'printer-agent');
    const entries: ZipEntry[] = [];

    for (const filename of AGENT_PACKAGE_FILES) {
      const fullPath = path.join(agentDir, filename);
      try {
        const content = await fs.readFile(fullPath);
        entries.push({ name: `printer-agent/${filename}`, content });
      } catch {
        sendJson(response, 503, {
          message: `Archivo del agente no disponible en el servidor (${filename}).`,
        });
        return true;
      }
    }

    const radarApiUrl = resolveRadarPublicUrl(request);
    const { token: configuredToken } = await resolveActivePrinterToken(pool);
    const prefilledEnv = [
      '# Archivo generado automáticamente desde Radar (Super Admin)',
      `RADAR_API_URL=${radarApiUrl}`,
      `PRINTER_TOKEN=${configuredToken || 'CONFIGURA_PRINTER_TOKEN_EN_EL_SERVIDOR'}`,
      'PRINTER_MODEL=QL-800',
      'PRINTER_IDENTIFIER=usb://0x04f9:0x209b',
      'LABEL_SIZE=62',
      'POLL_INTERVAL_SECONDS=2',
      'DRY_RUN=false',
      'FONT_PATH_BOLD=',
      'FONT_PATH_REGULAR=',
      '',
    ].join('\n');
    entries.push({
      name: 'printer-agent/.env',
      content: Buffer.from(prefilledEnv, 'utf8'),
    });

    const zipBuffer = buildZipArchive(entries);
    void recordAuditLog(pool, {
      userId: parseCreatedBy(claims) ?? undefined,
      action: 'PRINT_AGENT_PACKAGE_DOWNLOADED',
      resourceType: 'print_jobs',
      details: {
        files: entries.map((e) => e.name),
        hasConfiguredToken: Boolean(configuredToken),
      },
    }).catch(() => {});

    response.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="radar-printer-agent.zip"',
      'Content-Length': String(zipBuffer.length),
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
    });
    response.end(zipBuffer);
    return true;
  }

  if (pathname !== '/api/print-jobs') return false;

  if (request.method === 'POST') {
    const payload = createPrintJobSchema.parse(await readBody(request));
    let resolvedOrderId = payload.order_id;

    if (resolvedOrderId !== null) {
      const [orderRows] = await pool.query<RowDataPacket[]>(
        'SELECT id FROM orders WHERE id = ? LIMIT 1',
        [resolvedOrderId],
      );
      if (orderRows.length === 0) {
        resolvedOrderId = null;
      }
    }

    const createdBy = parseCreatedBy(claims);
    const [insertResult] = await pool.execute<ResultSetHeader>(
      `INSERT INTO print_jobs (order_id, pieza, vin, ubicacion, qr_data, status, created_by)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      [
        resolvedOrderId,
        payload.pieza,
        payload.vin,
        payload.ubicacion,
        payload.qr_data,
        createdBy,
      ],
    );

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT pj.id, pj.order_id, o.order_code, pj.pieza, pj.vin, pj.ubicacion, pj.qr_data,
              pj.status, pj.error_msg, pj.created_by, u.name AS created_by_name,
              pj.created_at, pj.printed_at
       FROM print_jobs pj
       LEFT JOIN orders o ON o.id = pj.order_id
       LEFT JOIN users u ON u.id = pj.created_by
       WHERE pj.id = ?
       LIMIT 1`,
      [insertResult.insertId],
    );

    const job = rows[0]
      ? mapPrintJobRow(rows[0])
      : {
          id: Number(insertResult.insertId),
          order_id: resolvedOrderId,
          order_code: null,
          pieza: payload.pieza,
          vin: payload.vin,
          ubicacion: payload.ubicacion,
          qr_data: payload.qr_data,
          status: 'pending' as PrintJobStatus,
          error_msg: null,
          created_by: createdBy,
          created_by_name: null,
          created_at: new Date().toISOString(),
          printed_at: null,
        };

    broadcast?.('print_jobs_updated', { jobId: job.id, status: 'pending' });
    sendJson(response, 201, { ok: true, job });
    return true;
  }

  if (request.method === 'GET') {
    const url = new URL(request.url || '/api/print-jobs', 'http://localhost');
    const rawLimit = Number(url.searchParams.get('limit') || 30);
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.trunc(rawLimit))) : 30;
    const rawOrderId = url.searchParams.get('order_id');
    const rawStatus = url.searchParams.get('status');

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (rawOrderId && /^\d+$/.test(rawOrderId)) {
      conditions.push('pj.order_id = ?');
      params.push(Number(rawOrderId));
    }
    if (rawStatus && ['pending', 'printing', 'printed', 'error'].includes(rawStatus)) {
      conditions.push('pj.status = ?');
      params.push(rawStatus);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT pj.id, pj.order_id, o.order_code, pj.pieza, pj.vin, pj.ubicacion, pj.qr_data,
              pj.status, pj.error_msg, pj.created_by, u.name AS created_by_name,
              pj.created_at, pj.printed_at
       FROM print_jobs pj
       LEFT JOIN orders o ON o.id = pj.order_id
       LEFT JOIN users u ON u.id = pj.created_by
       ${whereClause}
       ORDER BY pj.created_at DESC, pj.id DESC
       LIMIT ?`,
      [...params, limit],
    );

    const [countRows] = await pool.query<RowDataPacket[]>(
      `SELECT status, COUNT(*) AS total FROM print_jobs GROUP BY status`,
    );

    const counts: Record<PrintJobStatus, number> = {
      pending: 0,
      printing: 0,
      printed: 0,
      error: 0,
    };
    for (const row of countRows) {
      const key = String(row.status) as PrintJobStatus;
      if (key in counts) counts[key] = Number(row.total || 0);
    }

    sendJson(response, 200, {
      jobs: rows.map(mapPrintJobRow),
      counts,
    });
    return true;
  }

  return false;
}
