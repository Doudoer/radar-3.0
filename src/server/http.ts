import { promises as fs } from 'node:fs';
import path from 'node:path';
import { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { frontendRoot, maxBodyBytes } from './config';

export const readBody = async (request: IncomingMessage, maxBytes: number = maxBodyBytes) => {
  const contentType = String(request.headers['content-type'] || '').toLowerCase();
  if (contentType.split(';')[0].trim() !== 'application/json') {
    throw Object.assign(new Error('Content-Type debe ser application/json'), { statusCode: 415 });
  }
  const contentLength = Number(request.headers['content-length'] || 0);
  if (contentLength > maxBytes) {
    throw Object.assign(new Error('Payload demasiado grande'), { statusCode: 413 });
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    totalBytes += Buffer.byteLength(chunk);
    if (totalBytes > maxBytes) {
      throw Object.assign(new Error('Payload demasiado grande'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  } catch {
    throw Object.assign(new Error('JSON invalido'), { statusCode: 400 });
  }
};

export const sendJson = (response: ServerResponse, status: number, data: unknown) => {
  const json = JSON.stringify(data);
  const acceptEncoding = String((response.req as IncomingMessage)?.headers?.['accept-encoding'] || '').toLowerCase();

  // Comprimir con Gzip si el cliente lo acepta y el payload supera 1 KB
  if (acceptEncoding.includes('gzip') && json.length > 1024) {
    try {
      const gzipped = gzipSync(Buffer.from(json, 'utf-8'));
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Vary': 'Origin, Accept-Encoding',
        'Content-Length': String(gzipped.length),
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
      });
      response.end(gzipped);
      return;
    } catch {
      // Fallback a respuesta sin comprimir si falla zlib
    }
  }

  const buffer = Buffer.from(json, 'utf-8');
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(buffer.length),
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
  });
  response.end(buffer);
};

const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

const compressibleExtensions = new Set(['.html', '.js', '.css', '.json', '.svg']);

interface CachedStaticFile {
  body: Buffer;
  gzipped: Buffer | null;
  mtime: number;
  etag: string;
  contentType: string;
}

const staticFileCache = new Map<string, CachedStaticFile>();

const spaHostPrefixes = ['yard.', 'calls.', 'inv.'];
const spaHostFragments = ['yard.localhost', 'calls.localhost', 'inv.localhost'];
const spaPortalParams = new Set(['yard', 'calls', 'inv']);
const hashedAssetPrefixes = ['/assets/', '/landing/assets/'];

const isSpaOnlyHost = (hostname: string) =>
  spaHostPrefixes.some((prefix) => hostname.startsWith(prefix)) ||
  spaHostFragments.some((fragment) => hostname.includes(fragment));

const stripLandingPrefix = (pathname: string) => {
  if (pathname === '/' || pathname === '/landing' || pathname === '/landing/') return '';
  return pathname.replace(/^\/landing\//, '');
};

export const serveFrontend = async (request: IncomingMessage, response: ServerResponse) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;

  let url: URL;
  let requestPath: string;
  try {
    url = new URL(request.url || '/', 'http://localhost');
    requestPath = decodeURIComponent(url.pathname);
  } catch {
    sendJson(response, 400, { message: 'Ruta invalida' });
    return true;
  }
  const extensionRequested = path.extname(requestPath).toLowerCase();
  const serviceWorkerPath = requestPath === '/sw.js';
  const isHashedAsset = hashedAssetPrefixes.some((prefix) => requestPath.startsWith(prefix));
  if (requestPath.split('/').some(part => part.startsWith('.')) ||
      /^\/(?:server\.js|migrate\.js|backups|storage|src|node_modules|package(?:-lock)?\.json)(?:\/|$)/i.test(requestPath) ||
      (extensionRequested && (!contentTypes[extensionRequested] || (extensionRequested === '.js' && !isHashedAsset && !serviceWorkerPath)))) {
    sendJson(response, 404, { message: 'Archivo no encontrado' });
    return true;
  }

  const hostname = String(request.headers.host || '').toLowerCase().split(':')[0];
  const portalParam = (url.searchParams.get('portal') || '').toLowerCase();
  const spaOnly = isSpaOnlyHost(hostname) || spaPortalParams.has(portalParam);
  const isLandingPath = requestPath === '/' || requestPath === '/landing' || requestPath.startsWith('/landing/');
  const serveLanding = isLandingPath && !spaOnly;

  const root = serveLanding ? path.join(frontendRoot, 'landing') : frontendRoot;
  const relativeRequest = serveLanding ? stripLandingPrefix(requestPath) : requestPath.replace(/^\//, '');
  const requestedFile = relativeRequest === '' ? 'index.html' : relativeRequest;
  const candidate = path.resolve(root, requestedFile);
  const isInsideRoot = candidate === root || candidate.startsWith(`${root}${path.sep}`);
  const filePath = isInsideRoot ? candidate : path.join(root, 'index.html');

  let resolvedPath = filePath;
  let fileStats;
  try {
    fileStats = await fs.stat(resolvedPath);
    if (!fileStats.isFile()) throw new Error('Not a file');
    const realPath = await fs.realpath(resolvedPath);
    const realRoot = await fs.realpath(root);
    if (!realPath.startsWith(`${realRoot}${path.sep}`)) {
      sendJson(response, 404, { message: 'Archivo no encontrado' });
      return true;
    }
  } catch {
    // Un asset del landing inexistente no debe devolver el HTML del SPA.
    if (serveLanding && extensionRequested) {
      sendJson(response, 404, { message: 'Archivo no encontrado' });
      return true;
    }
    resolvedPath = path.join(root, 'index.html');
    try {
      fileStats = await fs.stat(resolvedPath);
    } catch {
      if (!serveLanding) return false;
      // Build del landing ausente (p. ej. dev sin landing): servir el SPA.
      resolvedPath = path.join(frontendRoot, 'index.html');
      try {
        fileStats = await fs.stat(resolvedPath);
      } catch {
        return false;
      }
    }
  }

  try {
    const extension = path.extname(resolvedPath).toLowerCase();
    const contentType = contentTypes[extension] || 'application/octet-stream';
    const mtime = fileStats.mtimeMs;

    let cached = staticFileCache.get(resolvedPath);
    if (!cached || cached.mtime !== mtime) {
      const body = await fs.readFile(resolvedPath);
      let gzipped: Buffer | null = null;
      if (compressibleExtensions.has(extension) && body.length > 512) {
        try {
          gzipped = gzipSync(body);
        } catch {
          gzipped = null;
        }
      }
      cached = {
        body,
        gzipped,
        mtime,
        etag: `W/"${fileStats.size.toString(16)}-${Math.floor(mtime).toString(16)}"`,
        contentType,
      };
      staticFileCache.set(resolvedPath, cached);
    }

    // Soporte para ETag (304 Not Modified)
    const cacheControl = extension === '.html'
      ? 'no-cache, no-store, must-revalidate, max-age=0'
      : serviceWorkerPath || (serveLanding && !requestPath.startsWith('/landing/assets/'))
        ? 'no-cache'
        : 'public, max-age=31536000, immutable';
    const clientEtag = request.headers['if-none-match'];
    if (clientEtag && clientEtag === cached.etag) {
      response.writeHead(304, {
        'ETag': cached.etag,
        'Cache-Control': cacheControl,
        ...(extension === '.html' ? { 'Pragma': 'no-cache', 'Expires': '0' } : {}),
      });
      response.end();
      return true;
    }

    const acceptEncoding = String(request.headers['accept-encoding'] || '').toLowerCase();
    const canGzip = acceptEncoding.includes('gzip') && cached.gzipped !== null;
    const bodyToSend = canGzip ? cached.gzipped! : cached.body;

    const headers: Record<string, string> = {
      'Content-Type': cached.contentType,
      'Content-Length': String(bodyToSend.length),
      'ETag': cached.etag,
      'Cache-Control': cacheControl,
      ...(extension === '.html' ? { 'Pragma': 'no-cache', 'Expires': '0' } : {}),
    };

    if (canGzip) {
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Origin, Accept-Encoding';
    }

    response.writeHead(200, headers);
    if (request.method === 'HEAD') {
      response.end();
      return true;
    }

    response.end(bodyToSend);
    return true;
  } catch {
    return false;
  }
};
