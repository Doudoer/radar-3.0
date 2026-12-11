import crypto from 'node:crypto';

export const PATIO_MEDIA_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const readSecret = (): string => String(process.env.JWT_SECRET || '').trim();

const isSafeImageFilename = (filename: string): boolean => {
  if (!filename || filename.length > 255) return false;
  if (filename !== filename.trim()) return false;
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) return false;
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return false;
  return IMAGE_EXTENSIONS.has(filename.slice(dot).toLowerCase());
};

/**
 * Token de corta vida para que Wasender descargue una foto de patio sin sesión.
 * Formato: base64url(filename).expiracion.hmac
 */
export const signPatioMediaToken = (filename: string, now = Date.now()): string | null => {
  const secret = readSecret();
  if (!secret || !isSafeImageFilename(filename)) return null;
  const encoded = Buffer.from(filename, 'utf8').toString('base64url');
  const expiresAt = String(now + PATIO_MEDIA_TOKEN_TTL_MS);
  const signature = crypto.createHmac('sha256', secret).update(`${encoded}.${expiresAt}`).digest('hex');
  return `${encoded}.${expiresAt}.${signature}`;
};

export const verifyPatioMediaToken = (token: string, now = Date.now()): string | null => {
  const secret = readSecret();
  if (!secret || !token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [encoded, expiresAtRaw, signature] = parts;
  const expiresAt = Number(expiresAtRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;
  const expected = crypto.createHmac('sha256', secret).update(`${encoded}.${expiresAtRaw}`).digest('hex');
  const provided = Buffer.from(signature, 'hex');
  const wanted = Buffer.from(expected, 'hex');
  if (provided.length !== wanted.length || !crypto.timingSafeEqual(provided, wanted)) return null;
  let filename: string;
  try {
    filename = Buffer.from(encoded, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  return isSafeImageFilename(filename) ? filename : null;
};

export const buildPatioMediaUrl = (baseUrl: string, filename: string, now = Date.now()): string | null => {
  const token = signPatioMediaToken(filename, now);
  if (!token) return null;
  return `${baseUrl.replace(/\/+$/, '')}/media/patio/${token}`;
};
