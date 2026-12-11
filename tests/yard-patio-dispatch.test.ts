import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { PoolConnection } from 'mysql2/promise';
import {
  PATIO_MEDIA_TOKEN_TTL_MS,
  buildPatioMediaUrl,
  signPatioMediaToken,
  verifyPatioMediaToken,
} from '../src/server/publicMedia';
import {
  formatPatioCompatibilityText,
  formatPatioMessage,
  queueYardPatioDispatch,
  resolvePublicBaseUrl,
} from '../src/server/yardPatioDispatch';

const SECRET = 'unit-test-secret-for-patio-media-tokens-0123456789';

const order = {
  orderCode: 'A-100',
  kind: 'venta' as const,
  vin: '5N929760',
  vehicleYear: 2012,
  vehicleMake: 'Toyota',
  vehicleModel: 'Camry',
  mainPart: 'Motor',
  productSpecs: '2.5L 4 cilindros',
};

const compatibility = {
  compatibilityList: 'Compatibilidad\n*Nissan Altima: 2007 y 2012.\n*Nissan Maxima: 2009 – 2014.',
  compatibleVehicles: [{ make: 'Nissan', model: 'Altima', yearFrom: 2007, yearTo: 2012 }],
};

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
});

afterEach(() => {
  delete process.env.JWT_SECRET;
});

describe('patio media tokens', () => {
  it('firma y verifica un enlace de foto', () => {
    const token = signPatioMediaToken('1700000000000-abcdef-foto.jpg');
    expect(token).toBeTruthy();
    expect(verifyPatioMediaToken(token!)).toBe('1700000000000-abcdef-foto.jpg');
  });

  it('rechaza tokens manipulados o expirados', () => {
    const token = signPatioMediaToken('foto.png')!;
    const [encoded, exp, sig] = token.split('.');
    const tampered = `${Buffer.from('otra.jpg').toString('base64url')}.${exp}.${sig}`;
    expect(verifyPatioMediaToken(tampered)).toBeNull();
    expect(verifyPatioMediaToken(`${encoded}.${exp}.${sig.slice(0, -2)}00`)).toBeNull();
    expect(verifyPatioMediaToken(token, Date.now() + PATIO_MEDIA_TOKEN_TTL_MS + 1)).toBeNull();
    expect(verifyPatioMediaToken('solo-una-parte')).toBeNull();
  });

  it('rechaza nombres de archivo inseguros o que no son imágenes', () => {
    expect(signPatioMediaToken('../secreto.jpg')).toBeNull();
    expect(signPatioMediaToken('carpeta/foto.jpg')).toBeNull();
    expect(signPatioMediaToken('documento.pdf')).toBeNull();
    expect(buildPatioMediaUrl('https://radar.test/', 'foto.webp')).toMatch(/^https:\/\/radar\.test\/media\/patio\//);
  });
});

describe('formato del mensaje de patio', () => {
  it('incluye tipo de orden, VIN, datos de la pieza, compatibilidad y cantidad de fotos', () => {
    const message = formatPatioMessage(order, compatibility, 2);
    expect(message).toContain('🚀 *NUEVA VENTA* | `#A-100`');
    expect(message).toContain('VIN · 5N929760');
    expect(message).toContain('Año: 2012');
    expect(message).toContain('Marca: Toyota');
    expect(message).toContain('Modelo: Camry');
    expect(message).toContain('Motor/Transmisión: Motor');
    expect(message).toContain('Descripción: 2.5L 4 cilindros');
    expect(message).toContain('*Nissan Altima: 2007 y 2012.');
    expect(message.match(/Compatibilidad \(marcas y años\):/g)).toHaveLength(1);
    expect(message).toContain('📷 2 fotos a continuación');
  });

  it('marca los reenvíos de reclamo con su propio encabezado', () => {
    const message = formatPatioMessage({ ...order, kind: 'reclamo', vin: null }, compatibility, 1);
    expect(message).toContain('⚠️ *RECLAMO* | `#A-100`');
    expect(message).not.toContain('VIN ·');
    expect(message).toContain('📷 1 foto a continuación');
  });

  it('genera compatibilidad desde vehículos estructurados cuando no hay texto manual', () => {
    const text = formatPatioCompatibilityText({
      compatibleVehicles: [
        { make: 'Honda', model: 'CR-V', yearFrom: 2005, yearTo: 2009 },
        { make: 'Honda', model: 'Element', yearFrom: 2006, yearTo: 2006 },
        { make: 'Toyota', model: 'RAV4', yearFrom: null, yearTo: null },
      ],
    });
    expect(text).toContain('• Honda CR-V: 2005 – 2009');
    expect(text).toContain('• Honda Element: 2006');
    expect(text).toContain('• Toyota RAV4: años sin dato');
  });

  it('resuelve la URL pública con APP_URL o con la cabecera Host', () => {
    const request = { headers: { host: 'radar.local:3000' } } as any;
    delete process.env.APP_URL;
    expect(resolvePublicBaseUrl(request)).toBe('http://radar.local:3000');
    process.env.APP_URL = 'https://radar-rsy.store/';
    expect(resolvePublicBaseUrl(request)).toBe('https://radar-rsy.store');
    delete process.env.APP_URL;
  });
});

describe('queueYardPatioDispatch', () => {
  const makeConnection = (affectedRows = [1, 1, 1]) => {
    const execute = vi.fn();
    affectedRows.forEach((rows) => execute.mockResolvedValueOnce([{ affectedRows: rows }, []]));
    return { connection: { execute } as unknown as PoolConnection, execute };
  };

  it('no encola nada cuando la orden no tiene fotos', async () => {
    const { connection, execute } = makeConnection();
    const result = await queueYardPatioDispatch(connection, 42, order, { ...compatibility, referenceImages: [] }, 'https://radar.test');
    expect(result.queued).toBe(false);
    expect(result.skippedReason).toBe('La orden no tiene fotos de referencia');
    expect(execute).not.toHaveBeenCalled();
  });

  it('encola el texto y una imagen sin caption por foto con enlaces firmados', async () => {
    const { connection, execute } = makeConnection([1, 1, 1]);
    const result = await queueYardPatioDispatch(
      connection,
      42,
      order,
      { ...compatibility, referenceImages: ['/uploads/uno.jpg', '/uploads/dos.png', 'ignorar.pdf', 7 as any] },
      'https://radar.test',
    );

    expect(result).toEqual({ queued: true, textQueued: 1, photosQueued: 2, skippedReason: undefined });
    expect(execute).toHaveBeenCalledTimes(3);

    const textPayload = JSON.parse(String(execute.mock.calls[0][1][0]));
    expect(textPayload.eventKey).toBe('PATIO_COMPATIBILIDAD');
    expect(textPayload.messageText).toContain('Marca: Toyota');
    expect(textPayload.messageText).toContain('Compatibilidad (marcas y años):');
    expect(String(execute.mock.calls[0][1][1])).toMatch(/^patio:42:text:[a-f0-9]{32}$/);

    const firstImage = JSON.parse(String(execute.mock.calls[1][1][0]));
    expect(firstImage.messageText).toBe('');
    expect(firstImage.context.mediaType).toBe('image');
    expect(firstImage.context.mediaUrl).toMatch(/^https:\/\/radar\.test\/media\/patio\//);
    const token = String(firstImage.context.mediaUrl).split('/media/patio/')[1];
    expect(verifyPatioMediaToken(token)).toBe('uno.jpg');

    const secondImage = JSON.parse(String(execute.mock.calls[2][1][0]));
    expect(secondImage.messageText).toBe('');

    const dedupeKeys = execute.mock.calls.map((call) => String(call[1][1]));
    expect(new Set(dedupeKeys).size).toBe(3);
    dedupeKeys.forEach((key) => expect(key.length).toBeLessThanOrEqual(191));
  });

  it('no reenvía nada cuando el contenido ya estaba encolado', async () => {
    const { connection, execute } = makeConnection([0, 0]);
    const result = await queueYardPatioDispatch(
      connection,
      42,
      order,
      { ...compatibility, referenceImages: ['/uploads/uno.jpg'] },
      'https://radar.test',
    );
    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.queued).toBe(false);
    expect(result.skippedReason).toBe('El envío a patio ya estaba encolado');
  });

  it('reenvía con claves nuevas aunque el mismo contenido ya estuviera encolado', async () => {
    const { connection, execute } = makeConnection([1, 1, 1]);
    const result = await queueYardPatioDispatch(
      connection,
      42,
      order,
      { ...compatibility, referenceImages: ['/uploads/uno.jpg', '/uploads/dos.png'] },
      'https://radar.test',
      { resend: true, nonce: 'abc123' },
    );

    expect(result).toEqual({ queued: true, textQueued: 1, photosQueued: 2, skippedReason: undefined });
    const keys = execute.mock.calls.map((call) => String(call[1][1]));
    expect(keys).toHaveLength(3);
    keys.forEach((key) => {
      expect(key).toMatch(/^patio:42:resend:abc123:(text|img):[a-f0-9]{32}$/);
      expect(key.length).toBeLessThanOrEqual(191);
    });
    expect(new Set(keys).size).toBe(3);
    const firstImage = JSON.parse(String(execute.mock.calls[1][1][0]));
    expect(firstImage.messageText).toBe('');
    expect(String(firstImage.context.mediaUrl)).toMatch(/^https:\/\/radar\.test\/media\/patio\//);
  });

  it('encola una imagen sin caption por cada una de las 7 fotos habituales de una orden', async () => {
    const { connection, execute } = makeConnection(Array(8).fill(1));
    const images = Array.from({ length: 7 }, (_, i) => `/uploads/patio-${i + 1}.jpg`);
    const result = await queueYardPatioDispatch(
      connection,
      42,
      order,
      { ...compatibility, referenceImages: images },
      'https://radar.test',
    );

    expect(result).toEqual({ queued: true, textQueued: 1, photosQueued: 7, skippedReason: undefined });
    expect(execute).toHaveBeenCalledTimes(8);
    const keys = execute.mock.calls.map((call) => String(call[1][1]));
    expect(new Set(keys).size).toBe(8);
    keys.forEach((key) => expect(key.length).toBeLessThanOrEqual(191));
    const imagePayloads = execute.mock.calls.slice(1).map((call) => JSON.parse(String(call[1][0])));
    imagePayloads.forEach((payload) => {
      expect(payload.messageText).toBe('');
      expect(payload.context.mediaType).toBe('image');
    });
    expect(new Set(imagePayloads.map((payload) => payload.context.mediaUrl)).size).toBe(7);
  });
});
