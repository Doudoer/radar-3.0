import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { PoolConnection } from 'mysql2/promise';
import {
  claimReadyPhotosSchema,
  YARD_READY_PHOTOS_MAX,
  YARD_READY_PHOTOS_MIN,
  parseYardReadyPhotoList,
  yardReadyOwnerOverridePhotosSchema,
  yardReadyPhotosSchema,
} from '../src/utils/yardReadyPhotos';
import {
  SUPERADMIN_FALLBACK_PHONE,
  formatYardReadyMessage,
  queueYardReadyDispatch,
} from '../src/server/yardReadyDispatch';
import { verifyPatioMediaToken } from '../src/server/publicMedia';

const SECRET = 'unit-test-secret-for-ready-media-tokens-0123456789';

const photos = ['/uploads/ready-1.jpg', '/uploads/ready-2.png', '/uploads/ready-3.webp'];

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
});

afterEach(() => {
  delete process.env.JWT_SECRET;
});

describe('yardReadyPhotosSchema', () => {
  it('accepts 3 to 10 valid unique uploaded photos', () => {
    expect(yardReadyPhotosSchema.safeParse(photos).success).toBe(true);
    const ten = Array.from({ length: YARD_READY_PHOTOS_MAX }, (_, i) => `/uploads/lista-${i + 1}.jpg`);
    expect(yardReadyPhotosSchema.safeParse(ten).success).toBe(true);
  });

  it('rejects fewer than 3, more than 10, duplicates and invalid paths', () => {
    expect(yardReadyPhotosSchema.safeParse(photos.slice(0, YARD_READY_PHOTOS_MIN - 1)).success).toBe(false);
    const eleven = Array.from({ length: YARD_READY_PHOTOS_MAX + 1 }, (_, i) => `/uploads/lista-${i + 1}.jpg`);
    expect(yardReadyPhotosSchema.safeParse(eleven).success).toBe(false);
    expect(yardReadyPhotosSchema.safeParse(['/uploads/a.jpg', '/uploads/a.jpg', '/uploads/b.jpg']).success).toBe(false);
    expect(yardReadyPhotosSchema.safeParse(['https://radar.test/uploads/a.jpg', '/uploads/b.jpg', '/uploads/c.jpg']).success).toBe(false);
    expect(yardReadyPhotosSchema.safeParse(['/uploads/a.pdf', '/uploads/b.jpg', '/uploads/c.jpg']).success).toBe(false);
    expect(yardReadyPhotosSchema.safeParse(['/uploads/../secreto.jpg', '/uploads/b.jpg', '/uploads/c.jpg']).success).toBe(false);
    const claimResult = claimReadyPhotosSchema.safeParse(photos.slice(0, 2));
    expect(claimResult.success).toBe(false);
    expect(claimResult.error?.issues[0]?.message).toBe('Debes subir al menos 3 fotos de la pieza de cambio.');
  });

  it('accepts optional uploaded photos for an owner-authorized admin confirmation', () => {
    expect(yardReadyOwnerOverridePhotosSchema.safeParse([]).success).toBe(true);
    expect(yardReadyOwnerOverridePhotosSchema.safeParse(photos.slice(0, 2)).success).toBe(true);
    expect(yardReadyOwnerOverridePhotosSchema.safeParse(photos).success).toBe(true);
    expect(yardReadyOwnerOverridePhotosSchema.safeParse(['/uploads/a.jpg', '/uploads/a.jpg']).success).toBe(false);
    expect(yardReadyOwnerOverridePhotosSchema.safeParse(Array.from({ length: YARD_READY_PHOTOS_MAX + 1 }, (_, i) => `/uploads/lista-${i + 1}.jpg`)).success).toBe(false);
    expect(yardReadyOwnerOverridePhotosSchema.safeParse(['https://radar.test/uploads/a.jpg']).success).toBe(false);
  });

  it('parses stored JSON lists safely', () => {
    expect(parseYardReadyPhotoList(JSON.stringify(photos))).toEqual(photos);
    expect(parseYardReadyPhotoList(photos)).toEqual(photos);
    expect(parseYardReadyPhotoList('no-es-json')).toEqual([]);
    expect(parseYardReadyPhotoList(null)).toEqual([]);
    expect(parseYardReadyPhotoList(JSON.stringify(['/uploads/a.jpg', 'http://evil/x.jpg', 7]))).toEqual(['/uploads/a.jpg']);
  });
});

describe('formatYardReadyMessage', () => {
  const base = {
    kind: 'venta' as const,
    orderCode: 'ORD-10',
    customerName: 'Ana Ruiz',
    vehicle: '2012 Toyota Camry',
    part: 'Motor',
    stockNumber: 'P-4',
    claimReason: null,
    operatorName: 'Luis Pérez',
  };

  it('includes photo notice and evidence text for admins', () => {
    const admin = formatYardReadyMessage(base, 3, true);
    expect(admin).toContain('✅ *PIEZA LISTA EN YARDA*');
    expect(admin).toContain('Orden: #ORD-10');
    expect(admin).toContain('Confirmada por: Luis Pérez');
    expect(admin).toContain('📷 3 fotos de la pieza a continuación');
    expect(admin).toContain('verificada con fotos');
  });

  it('omits photo notice for plain text recipients', () => {
    const plain = formatYardReadyMessage(base, 3, false);
    expect(plain).not.toContain('📷');
    expect(plain).toContain('Contacta al cliente para acordar retiro/entrega');
  });

  it('formats claim ready notices with reason and pallet', () => {
    const claim = formatYardReadyMessage({ ...base, kind: 'reclamo', claimReason: 'Pieza incorrecta' }, 2, true);
    expect(claim).toContain('🔔 *PIEZA DE CAMBIO LISTA*');
    expect(claim).toContain('Ubicación / Pallet: P-4');
    expect(claim).toContain('Motivo del reclamo: Pieza incorrecta');
    expect(claim).toContain('📷 2 fotos de la pieza a continuación');
  });

  it('documents owner authorization without claiming that photos verified the piece', () => {
    const owner = formatYardReadyMessage({ ...base, ownerAuthorized: true }, 0, false);
    expect(owner).toContain('Autorizada por: notificación del dueño (José Rodríguez)');
    expect(owner).toContain('confirmación del dueño');
    expect(owner).not.toContain('verificada con fotos');
    expect(owner).not.toContain('📷');
  });
});

describe('queueYardReadyDispatch', () => {
  const makeConnection = (recipientRows: unknown[], operatorRows: unknown[] = [{ name: 'Luis Pérez' }]) => {
    const query = vi.fn()
      .mockResolvedValueOnce([recipientRows, []])
      .mockResolvedValueOnce([operatorRows, []]);
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]);
    return { connection: { query, execute } as unknown as PoolConnection, query, execute };
  };

  it('queues admin text and photos plus advisor text only', async () => {
    const { connection, query, execute } = makeConnection([
      { phone: '04141234567', is_admin: 1 },
      { phone: '+584141234567', is_admin: 0 },
      { phone: '04249876543', is_admin: 0 },
    ]);

    const result = await queueYardReadyDispatch(connection, {
      kind: 'venta',
      orderId: 10,
      version: 3,
      orderCode: 'ORD-10',
      customerName: 'Ana Ruiz',
      vehicle: '2012 Toyota Camry',
      part: 'Motor',
      operatorId: 5,
      advisorId: 9,
      photos,
      baseUrl: 'https://radar.test',
    });

    expect(result).toEqual({ notifiedRecipients: 2, textQueued: 2, photosQueued: 3 });
    expect(query).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(5);

    const payloads = execute.mock.calls.map((call) => JSON.parse(String(call[1][0])));
    const texts = payloads.filter((payload) => payload.text);
    expect(texts).toHaveLength(2);
    expect(texts.find((payload) => payload.to === '+584141234567').text).toContain('📷 3 fotos');
    expect(texts.find((payload) => payload.to === '+584249876543').text).not.toContain('📷');

    const images = payloads.filter((payload) => payload.mediaType === 'image');
    expect(images).toHaveLength(3);
    images.forEach((image) => {
      expect(image.to).toBe('+584141234567');
      expect(image.text).toBe('');
      expect(image.mediaUrl).toMatch(/^https:\/\/radar\.test\/media\/patio\//);
      expect(verifyPatioMediaToken(image.mediaUrl.split('/media/patio/')[1])).toMatch(/^ready-[123]\.(jpg|png|webp)$/);
    });

    const keys = execute.mock.calls.map((call) => String(call[1][1]));
    expect(keys.every((key) => key.startsWith('yard-ready:venta:10:v3:'))).toBe(true);
    expect(keys.every((key) => key.length <= 191)).toBe(true);
    expect(new Set(keys).size).toBe(5);
  });

  it('falls back to the superadmin phone when no admin has a phone', async () => {
    const { connection, execute } = makeConnection([
      { phone: '04149876543', is_admin: 0 },
    ]);

    const result = await queueYardReadyDispatch(connection, {
      kind: 'venta',
      orderId: 11,
      version: 1,
      orderCode: 'ORD-11',
      customerName: 'Ana Ruiz',
      vehicle: '2012 Toyota Camry',
      part: 'Motor',
      operatorId: 5,
      advisorId: 9,
      photos,
      baseUrl: 'https://radar.test',
    });

    expect(result).toEqual({ notifiedRecipients: 2, textQueued: 2, photosQueued: 3 });
    const payloads = execute.mock.calls.map((call) => JSON.parse(String(call[1][0])));
    const adminText = payloads.find((payload) => payload.to === SUPERADMIN_FALLBACK_PHONE && payload.text);
    expect(adminText.text).toContain('📷 3 fotos');
    const adminImages = payloads.filter((payload) => payload.to === SUPERADMIN_FALLBACK_PHONE && payload.mediaType === 'image');
    expect(adminImages).toHaveLength(3);
  });

  it('queues claim notifications to admins, operators and assignees', async () => {
    const { connection, query, execute } = makeConnection(
      [
        { phone: '04141234567', is_admin: 1 },
        { phone: '04160000001', is_admin: 1 },
      ],
      [{ name: 'Luis Pérez' }],
    );

    const result = await queueYardReadyDispatch(connection, {
      kind: 'reclamo',
      orderId: 22,
      version: 2,
      orderCode: 'ORD-22',
      customerName: 'Ana Ruiz',
      vehicle: '2012 Toyota Camry',
      part: 'Espejo',
      stockNumber: 'P-7',
      claimReason: 'Pieza incorrecta',
      operatorId: 5,
      advisorId: 9,
      claimAssigneeId: 8,
      photos: photos.slice(0, 3),
      baseUrl: 'https://radar.test',
    });

    expect(result).toEqual({ notifiedRecipients: 2, textQueued: 2, photosQueued: 6 });
    expect(String(query.mock.calls[0][0])).toContain("role IN ('admin','operator')");
    expect(query.mock.calls[0][1]).toEqual([8, 9]);
    const payloads = execute.mock.calls.map((call) => JSON.parse(String(call[1][0])));
    expect(payloads.filter((payload) => payload.mediaType === 'image')).toHaveLength(6);
    payloads.filter((payload) => payload.text).forEach((payload) => {
      expect(payload.text).toContain('🔔 *PIEZA DE CAMBIO LISTA*');
      expect(payload.text).toContain('Motivo del reclamo: Pieza incorrecta');
      expect(payload.text).toContain('📷 3 fotos');
    });
  });

  it('queues an owner-authorized notice without photos or photo-verification wording', async () => {
    const { connection, execute } = makeConnection([
      { phone: '04141234567', is_admin: 1 },
      { phone: '04249876543', is_admin: 0 },
    ]);

    const result = await queueYardReadyDispatch(connection, {
      kind: 'venta',
      orderId: 13,
      version: 1,
      orderCode: 'ORD-13',
      customerName: 'Ana Ruiz',
      vehicle: '2012 Toyota Camry',
      part: 'Motor',
      operatorId: 1,
      operatorName: 'Douglas Villalobos',
      advisorId: 9,
      photos: [],
      ownerAuthorized: true,
      baseUrl: 'https://radar.test',
    });

    expect(result).toEqual({ notifiedRecipients: 2, textQueued: 2, photosQueued: 0 });
    const payloads = execute.mock.calls.map((call) => JSON.parse(String(call[1][0])));
    expect(payloads).toHaveLength(2);
    const adminText = payloads.find((payload) => payload.to === '+584141234567')?.text || '';
    expect(adminText).toContain('Autorizada por: notificación del dueño (José Rodríguez)');
    expect(adminText).not.toContain('verificada con fotos');
    expect(adminText).not.toContain('📷');
    payloads.forEach((payload) => expect(payload.mediaType).toBeUndefined());
  });

  it('does not count photos when the signing secret is missing', async () => {
    delete process.env.JWT_SECRET;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { connection, execute } = makeConnection([{ phone: '04141234567', is_admin: 1 }]);

    const result = await queueYardReadyDispatch(connection, {
      kind: 'venta',
      orderId: 12,
      version: 1,
      orderCode: 'ORD-12',
      customerName: 'Ana Ruiz',
      vehicle: '2012 Toyota Camry',
      part: 'Motor',
      operatorId: 5,
      advisorId: 9,
      photos,
      baseUrl: 'https://radar.test',
    });

    expect(result).toEqual({ notifiedRecipients: 1, textQueued: 1, photosQueued: 0 });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('JWT_SECRET'));
    warn.mockRestore();
  });
});
