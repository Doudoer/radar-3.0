import crypto from 'node:crypto';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { PoolConnection, ResultSetHeader } from 'mysql2/promise';
import { buildPatioMediaUrl } from './publicMedia';

export const PATIO_NOTIFICATION_CHANNEL = 'PATIO_COMPATIBILIDAD' as const;

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

export interface PatioOrderSummary {
  orderCode: string;
  kind?: 'venta' | 'reclamo';
  vin?: string | null;
  vehicleYear?: string | number | null;
  vehicleMake?: string | null;
  vehicleModel?: string | null;
  mainPart?: string | null;
  productSpecs?: string | null;
}

export interface PatioCompatibilityPayload {
  compatibilityList?: string;
  compatibleVehicles?: Array<{ make?: string; model?: string; yearFrom?: number | null; yearTo?: number | null; notes?: string | null }>;
  referenceImages?: string[];
}

export interface PatioDispatchResult {
  queued: boolean;
  textQueued: number;
  photosQueued: number;
  skippedReason?: string;
}

export interface PatioDispatchOptions {
  /** Reenvío manual: usa claves nuevas para no chocar con la deduplicación por contenido. */
  resend?: boolean;
  nonce?: string;
}

export const resolvePublicBaseUrl = (request: Pick<IncomingMessage, 'headers'>): string => {
  const configured = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const rawProto = Array.isArray(request.headers['x-forwarded-proto'])
    ? request.headers['x-forwarded-proto'][0]
    : request.headers['x-forwarded-proto'];
  const proto = rawProto === 'https' ? 'https' : 'http';
  return `${proto}://${String(request.headers.host || '127.0.0.1:3000').trim()}`;
};

const formatYearRange = (from?: number | null, to?: number | null): string => {
  const start = Number(from);
  const end = Number(to);
  const hasStart = Number.isFinite(start) && start > 0;
  const hasEnd = Number.isFinite(end) && end > 0;
  if (!hasStart && !hasEnd) return 'años sin dato';
  if (!hasStart) return String(end);
  if (!hasEnd) return String(start);
  return start === end ? String(start) : `${start} – ${end}`;
};

const stripCompatibilityHeader = (text: string): string =>
  text.replace(/^\s*compatibilidad\s*:?\s*\n?/i, '').trim();

export const formatPatioCompatibilityText = (compat: PatioCompatibilityPayload): string => {
  const manual = stripCompatibilityHeader(String(compat.compatibilityList || ''));
  if (manual) return manual;
  return (compat.compatibleVehicles || [])
    .map((vehicle) => {
      const label = [vehicle.make, vehicle.model].filter(Boolean).join(' ').trim();
      if (!label) return '';
      const years = formatYearRange(vehicle.yearFrom, vehicle.yearTo);
      const notes = vehicle.notes ? ` (${vehicle.notes})` : '';
      return `• ${label}: ${years}${notes}`;
    })
    .filter(Boolean)
    .join('\n');
};

export const formatPatioMessage = (
  order: PatioOrderSummary,
  compat: PatioCompatibilityPayload,
  photoCount: number,
): string => {
  const title = order.kind === 'reclamo' ? '⚠️ *RECLAMO*' : '🚀 *NUEVA VENTA*';
  const lines = [`${title} | \`#${order.orderCode}\``];
  const vin = String(order.vin || '').trim();
  if (vin) lines.push(`VIN · ${vin}`);
  lines.push(`Año: ${order.vehicleYear ?? 'sin dato'}`);
  lines.push(`Marca: ${order.vehicleMake || 'sin dato'}`);
  lines.push(`Modelo: ${order.vehicleModel || 'sin dato'}`);
  if (order.mainPart) lines.push(`Motor/Transmisión: ${order.mainPart}`);
  const specs = String(order.productSpecs || '').trim();
  if (specs) lines.push(`Descripción: ${specs}`);
  lines.push('');
  lines.push('Compatibilidad (marcas y años):');
  lines.push(formatPatioCompatibilityText(compat) || '(sin detalle)');
  lines.push('');
  lines.push(`📷 ${photoCount} ${photoCount === 1 ? 'foto' : 'fotos'} a continuación`);
  return lines.join('\n');
};

const uniqueImageFilenames = (images: string[] | undefined): string[] => {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of images || []) {
    if (typeof raw !== 'string') continue;
    const base = path.basename(raw.trim());
    if (!base || !IMAGE_EXTENSIONS.has(path.extname(base).toLowerCase())) continue;
    if (seen.has(base)) continue;
    seen.add(base);
    result.push(base);
  }
  return result;
};

/**
 * Encola en el outbox el aviso al patio (texto + fotos como imágenes reales).
 * Por defecto la deduplicación es por contenido: guardar dos veces lo mismo no
 * reenvía nada. Con `resend` se generan claves únicas para reenviar a pedido.
 */
export async function queueYardPatioDispatch(
  connection: PoolConnection,
  orderId: number,
  order: PatioOrderSummary,
  compat: PatioCompatibilityPayload,
  baseUrl: string,
  options: PatioDispatchOptions = {},
): Promise<PatioDispatchResult> {
  const images = uniqueImageFilenames(compat.referenceImages);
  if (images.length === 0) {
    return { queued: false, textQueued: 0, photosQueued: 0, skippedReason: 'La orden no tiene fotos de referencia' };
  }
  // Sin enlaces firmables no hay fotos; no se envía un texto suelto.
  if (!buildPatioMediaUrl(baseUrl, images[0])) {
    return { queued: false, textQueued: 0, photosQueued: 0, skippedReason: 'JWT_SECRET no configurado para firmar los enlaces de fotos' };
  }

  const resendNonce = options.resend
    ? options.nonce || `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`
    : '';
  const dedupeKey = (suffix: string) => options.resend
    ? `patio:${orderId}:resend:${resendNonce}:${suffix}`
    : `patio:${orderId}:${suffix}`;

  const messageText = formatPatioMessage(order, compat, images.length);
  const textHash = crypto.createHash('sha256').update(messageText).digest('hex').slice(0, 32);
  const [textResult] = await connection.execute<ResultSetHeader>(
    'INSERT IGNORE INTO notification_outbox (payload,dedupe_key) VALUES (?,?)',
    [
      JSON.stringify({ kind: 'event', eventKey: PATIO_NOTIFICATION_CHANNEL, messageText, context: {} }),
      dedupeKey(`text:${textHash}`),
    ],
  );
  const textQueued = Number(textResult.affectedRows || 0);

  let photosQueued = 0;
  for (const filename of images) {
    const mediaUrl = buildPatioMediaUrl(baseUrl, filename);
    if (!mediaUrl) break;
    const filenameHash = crypto.createHash('sha256').update(filename).digest('hex').slice(0, 32);
    const [result] = await connection.execute<ResultSetHeader>(
      'INSERT IGNORE INTO notification_outbox (payload,dedupe_key) VALUES (?,?)',
      [
        JSON.stringify({
          kind: 'event',
          eventKey: PATIO_NOTIFICATION_CHANNEL,
          // Sin caption: WhatsApp agrupa las fotos consecutivas en un álbum.
          messageText: '',
          context: { mediaUrl, mediaType: 'image' },
        }),
        dedupeKey(`img:${filenameHash}`),
      ],
    );
    photosQueued += Number(result.affectedRows || 0);
  }

  return {
    queued: textQueued + photosQueued > 0,
    textQueued,
    photosQueued,
    skippedReason: textQueued + photosQueued === 0 ? 'El envío a patio ya estaba encolado' : undefined,
  };
}
