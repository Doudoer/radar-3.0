import fs from 'node:fs/promises';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import {
  collectYardReferenceFilenames,
  getR2Object,
  isR2ConfigComplete,
  readR2Settings,
  sanitizeOrderFolder,
  type R2StorageConfig,
} from './r2Storage';

// Standard IEEE 802.3 CRC-32 lookup table (100% compatible with macOS Finder, Windows Explorer, unzip, 7-Zip)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export const computeCrc32 = (buffer: Buffer): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const toDosDateTime = (date: Date): { dosTime: number; dosDate: number } => {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
};

interface CentralDirectoryRecord {
  nameBuf: Buffer;
  crc32: number;
  size: number;
  offset: number;
  dosTime: number;
  dosDate: number;
}

/**
 * Streaming ZIP archive writer (method 0 STORED — ideal for already-compressed images/PDFs).
 * Writes entries sequentially so peak RAM stays bounded to a single file regardless of total archive size.
 */
export class StreamingZipWriter {
  private readonly records: CentralDirectoryRecord[] = [];
  private offset = 0;

  constructor(private readonly writeChunk: (chunk: Buffer) => Promise<void> | void) {}

  async addEntry(entryName: string, data: Buffer, mtime: Date = new Date()): Promise<void> {
    const cleanName = entryName.replace(/^\/+/, '').replace(/\\/g, '/');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const crc32 = computeCrc32(data);
    const size = data.length;
    const { dosTime, dosDate } = toDosDateTime(mtime);
    const localHeaderOffset = this.offset;

    // Local File Header (30 bytes + filename)
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); // signature
    header.writeUInt16LE(20, 4);         // version needed (2.0)
    header.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    header.writeUInt16LE(0, 8);          // compression: 0 = STORED
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(crc32, 14);
    header.writeUInt32LE(size, 18);      // compressed size
    header.writeUInt32LE(size, 22);      // uncompressed size
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28);         // extra field length

    await this.writeChunk(header);
    await this.writeChunk(nameBuf);
    if (size > 0) {
      await this.writeChunk(data);
    }

    this.offset += header.length + nameBuf.length + size;
    this.records.push({
      nameBuf,
      crc32,
      size,
      offset: localHeaderOffset,
      dosTime,
      dosDate,
    });
  }

  async finalize(): Promise<{ entryCount: number; totalArchiveBytes: number }> {
    const centralDirOffset = this.offset;
    let centralDirSize = 0;

    for (const rec of this.records) {
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0); // central dir signature
      cd.writeUInt16LE(20, 4);         // version made by
      cd.writeUInt16LE(20, 6);         // version needed
      cd.writeUInt16LE(0x0800, 8);     // UTF-8 flag
      cd.writeUInt16LE(0, 10);         // compression: STORED
      cd.writeUInt16LE(rec.dosTime, 12);
      cd.writeUInt16LE(rec.dosDate, 14);
      cd.writeUInt32LE(rec.crc32, 16);
      cd.writeUInt32LE(rec.size, 20);
      cd.writeUInt32LE(rec.size, 24);
      cd.writeUInt16LE(rec.nameBuf.length, 28);
      cd.writeUInt16LE(0, 30);         // extra length
      cd.writeUInt16LE(0, 32);         // comment length
      cd.writeUInt16LE(0, 34);         // disk number start
      cd.writeUInt16LE(0, 36);         // internal attrs
      cd.writeUInt32LE(0, 38);         // external attrs
      cd.writeUInt32LE(rec.offset, 42);

      await this.writeChunk(cd);
      await this.writeChunk(rec.nameBuf);
      centralDirSize += cd.length + rec.nameBuf.length;
    }

    // End of Central Directory Record (22 bytes)
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(this.records.length, 8);
    eocd.writeUInt16LE(this.records.length, 10);
    eocd.writeUInt32LE(centralDirSize, 12);
    eocd.writeUInt32LE(centralDirOffset, 16);
    eocd.writeUInt16LE(0, 20);

    await this.writeChunk(eocd);
    this.offset += centralDirSize + eocd.length;
    return { entryCount: this.records.length, totalArchiveBytes: this.offset };
  }
}

export type UploadsBackupSource = 'local' | 'all';

export interface UploadsBackupEntrySpec {
  filename: string;
  folder: string;
  orderCode: string | null;
  orderId: number | null;
  source: 'local' | 'r2';
  filePath?: string;
  storageKey?: string;
  sizeBytes: number;
  mtime: Date;
}

export interface UploadsBackupSummary {
  source: UploadsBackupSource;
  filesCount: number;
  totalBytes: number;
  foldersCount: number;
  skippedCount: number;
  archiveBytes: number;
}

const RECOGNIZED_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.pdf', '.txt', '.csv',
  '.mp3', '.m4a', '.aac', '.ogg', '.oga', '.wav', '.webm',
]);

export const collectUploadsForBackup = async (
  pool: Pool,
  options: {
    source: UploadsBackupSource;
    uploadsDir?: string;
  },
): Promise<UploadsBackupEntrySpec[]> => {
  const uploadsDir = path.resolve(options.uploadsDir || path.resolve(process.cwd(), 'uploads'));
  const specs: UploadsBackupEntrySpec[] = [];
  const seenFilenames = new Set<string>();
  const yardRefFiles = await collectYardReferenceFilenames(pool);

  // 1. Query tracked rows from uploaded_files with order_code
  let dbRows: RowDataPacket[] = [];
  try {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT f.filename, f.size_bytes, f.order_id, f.created_at,
              COALESCE(f.storage_provider, 'local') AS storage_provider,
              f.storage_key,
              o.order_code
       FROM uploaded_files f
       LEFT JOIN orders o ON o.id = f.order_id
       ORDER BY COALESCE(o.order_code, 'zzzz'), f.created_at ASC`,
    );
    dbRows = rows;
  } catch {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT f.filename, f.size_bytes, f.order_id, f.created_at, o.order_code
       FROM uploaded_files f
       LEFT JOIN orders o ON o.id = f.order_id
       ORDER BY COALESCE(o.order_code, 'zzzz'), f.created_at ASC`,
    );
    dbRows = rows;
  }

  for (const row of dbRows) {
    const filename = path.basename(String(row.filename || ''));
    if (!filename || !/^[a-zA-Z0-9._-]+$/.test(filename)) continue;
    seenFilenames.add(filename);

    const orderCode = row.order_code ? String(row.order_code) : null;
    const orderId = row.order_id !== undefined && row.order_id !== null ? Number(row.order_id) : null;
    const baseFolder = sanitizeOrderFolder(orderCode, orderId);
    const isYardRef =
      yardRefFiles.has(filename) ||
      (typeof row.storage_key === 'string' && /\/yard\//.test(row.storage_key));
    const folder = isYardRef ? `${baseFolder}/yard` : baseFolder;
    const createdAt = row.created_at ? new Date(String(row.created_at)) : new Date();
    const mtime = Number.isNaN(createdAt.getTime()) ? new Date() : createdAt;

    const filePath = path.resolve(uploadsDir, filename);
    const localStat = filePath.startsWith(uploadsDir + path.sep)
      ? await fs.stat(filePath).catch(() => null)
      : null;

    if (localStat?.isFile()) {
      specs.push({
        filename,
        folder,
        orderCode,
        orderId,
        source: 'local',
        filePath,
        sizeBytes: localStat.size,
        mtime: localStat.mtime || mtime,
      });
      continue;
    }

    if (options.source === 'all' && String(row.storage_provider) === 'r2' && row.storage_key) {
      specs.push({
        filename,
        folder,
        orderCode,
        orderId,
        source: 'r2',
        storageKey: String(row.storage_key),
        sizeBytes: Number(row.size_bytes || 0),
        mtime,
      });
    }
  }

  // 2. Also include any untracked files directly in uploads/ (excluding backups/ and pbx-recordings/ subdirs)
  const dirEntries = await fs.readdir(uploadsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of dirEntries) {
    if (!entry.isFile()) continue;
    const filename = path.basename(entry.name);
    if (!filename || filename.startsWith('.') || seenFilenames.has(filename)) continue;
    if (!/^[a-zA-Z0-9._-]+$/.test(filename)) continue;
    if (!RECOGNIZED_EXTS.has(path.extname(filename).toLowerCase())) continue;

    const filePath = path.resolve(uploadsDir, filename);
    if (!filePath.startsWith(uploadsDir + path.sep)) continue;
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat?.isFile()) continue;

    specs.push({
      filename,
      folder: 'general',
      orderCode: null,
      orderId: null,
      source: 'local',
      filePath,
      sizeBytes: stat.size,
      mtime: stat.mtime,
    });
  }

  return specs;
};

const writeWithBackpressure = (response: ServerResponse, chunk: Buffer): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (response.destroyed || response.writableEnded) {
      reject(new Error('Conexión cerrada por el cliente durante la descarga del respaldo.'));
      return;
    }
    const ok = response.write(chunk);
    if (ok) {
      resolve();
    } else {
      response.once('drain', resolve);
      response.once('error', reject);
    }
  });

export const streamUploadsBackupZip = async (
  pool: Pool,
  writeChunk: (chunk: Buffer) => Promise<void> | void,
  options: {
    source: UploadsBackupSource;
    uploadsDir?: string;
    fetchImpl?: typeof fetch;
    r2ConfigOverride?: R2StorageConfig;
  },
): Promise<UploadsBackupSummary> => {
  const entries = await collectUploadsForBackup(pool, {
    source: options.source,
    uploadsDir: options.uploadsDir,
  });

  const needsR2 = entries.some((e) => e.source === 'r2');
  const r2Config = needsR2
    ? (options.r2ConfigOverride ?? (await readR2Settings(pool)))
    : null;
  const r2Available = Boolean(r2Config && isR2ConfigComplete(r2Config));
  const fetchImpl = options.fetchImpl ?? fetch;

  const writer = new StreamingZipWriter(writeChunk);
  const usedPaths = new Set<string>();
  const folders = new Set<string>();
  const manifestFiles: Array<{
    zipPath: string;
    filename: string;
    orderCode: string | null;
    source: 'local' | 'r2';
    sizeBytes: number;
  }> = [];

  let filesCount = 0;
  let totalBytes = 0;
  let skippedCount = 0;

  for (const spec of entries) {
    let buffer: Buffer | null = null;
    try {
      if (spec.source === 'local' && spec.filePath) {
        buffer = await fs.readFile(spec.filePath);
      } else if (spec.source === 'r2' && spec.storageKey && r2Available && r2Config) {
        const obj = await getR2Object(r2Config, spec.storageKey, fetchImpl);
        buffer = obj?.body ?? null;
      }
    } catch {
      buffer = null;
    }

    if (!buffer) {
      skippedCount += 1;
      continue;
    }

    let zipPath = `${spec.folder}/${spec.filename}`;
    if (usedPaths.has(zipPath)) {
      const ext = path.extname(spec.filename);
      const base = path.basename(spec.filename, ext);
      let n = 2;
      while (usedPaths.has(`${spec.folder}/${base}-${n}${ext}`)) n += 1;
      zipPath = `${spec.folder}/${base}-${n}${ext}`;
    }
    usedPaths.add(zipPath);
    folders.add(spec.folder);

    await writer.addEntry(zipPath, buffer, spec.mtime);
    filesCount += 1;
    totalBytes += buffer.length;
    manifestFiles.push({
      zipPath,
      filename: spec.filename,
      orderCode: spec.orderCode,
      source: spec.source,
      sizeBytes: buffer.length,
    });
  }

  // Always include a readable manifest.json at the root of the ZIP
  const manifest = {
    generatedAt: new Date().toISOString(),
    source: options.source,
    filesCount,
    totalBytes,
    foldersCount: folders.size,
    skippedCount,
    files: manifestFiles,
  };
  await writer.addEntry('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));

  const finalized = await writer.finalize();
  return {
    source: options.source,
    filesCount,
    totalBytes,
    foldersCount: folders.size,
    skippedCount,
    archiveBytes: finalized.totalArchiveBytes,
  };
};

export const handleUploadsBackupDownload = async (
  pool: Pool,
  response: ServerResponse,
  source: UploadsBackupSource,
): Promise<UploadsBackupSummary> => {
  const dateStamp = new Date().toISOString().slice(0, 10);
  const zipFilename = source === 'all'
    ? `respaldo-imagenes-radar-completo-${dateStamp}.zip`
    : `respaldo-imagenes-radar-vps-${dateStamp}.zip`;

  response.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${zipFilename}"`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });

  const summary = await streamUploadsBackupZip(
    pool,
    (chunk) => writeWithBackpressure(response, chunk),
    { source },
  );

  if (!response.writableEnded) {
    response.end();
  }
  return summary;
};
