import { describe, expect, it, vi } from 'vitest';
import type { PoolConnection } from 'mysql2/promise';
import { resolveClaimActorId, resolveClaimActorName, resolveClaimStorageUserId, isYardGlobalSession, resolveYardOperatorName } from '../src/server/actor';
import { assertUploadedOrderFiles, assertUploadedOrderAudio, assertYardReadyPhotosUploaded } from '../src/server/paymentEvidence';

const globalClaims = { sub: 'yard-global', role: 'vendedor_yarda', scope: 'yard_global' };
const numericClaims = { sub: '15', role: 'vendedor_yarda' };
const adminClaims = { sub: '1', role: 'admin' };

describe('claim actor normalization', () => {
  it('maps the shared yard session to storage id 0 and nullable ids to null', () => {
    expect(isYardGlobalSession(globalClaims)).toBe(true);
    expect(isYardGlobalSession(numericClaims)).toBe(false);
    expect(resolveClaimActorId(globalClaims)).toBeNull();
    expect(resolveClaimStorageUserId(globalClaims)).toBe(0);
    expect(resolveClaimActorName(globalClaims)).toBe('Personal de Patio');
    expect(resolveYardOperatorName(globalClaims)).toBe('Personal de Patio');
  });

  it('keeps numeric claims unchanged', () => {
    expect(resolveClaimActorId(numericClaims)).toBe(15);
    expect(resolveClaimStorageUserId(numericClaims)).toBe(15);
    expect(resolveClaimActorName(numericClaims)).toBe('15');
    expect(resolveYardOperatorName(numericClaims)).toBeUndefined();
  });
});

describe('global yard evidence ownership', () => {
  it('accepts photos stored under id 0 for the global session and rejects other owners', async () => {
    const photos = ['/uploads/ready-1.jpg', '/uploads/ready-2.jpg', '/uploads/ready-3.jpg'];
    const files = photos.map(photo => ({ filename: photo.slice('/uploads/'.length), content_type: 'image/jpeg', user_id: 0 }));
    const connection = { query: vi.fn().mockResolvedValue([files, []]) } as unknown as PoolConnection;
    await expect(assertYardReadyPhotosUploaded(connection, 901, photos, globalClaims as any)).resolves.toBeUndefined();

    const otherOwner = { query: vi.fn().mockResolvedValue([files.map(file => ({ ...file, user_id: 15 })), []]) } as unknown as PoolConnection;
    await expect(assertYardReadyPhotosUploaded(otherOwner, 901, photos, globalClaims as any)).rejects.toMatchObject({ statusCode: 409 });

    const adminConnection = { query: vi.fn().mockResolvedValue([files.map(file => ({ ...file, user_id: 15 })), []]) } as unknown as PoolConnection;
    await expect(assertYardReadyPhotosUploaded(adminConnection, 901, photos, adminClaims as any)).resolves.toBeUndefined();
  });

  it('applies the same ownership rule to uploaded order files and audio', async () => {
    const imageConnection = { query: vi.fn().mockResolvedValue([[{ content_type: 'image/jpeg', user_id: 0 }], []]) } as unknown as PoolConnection;
    await expect(assertUploadedOrderFiles(imageConnection, 901, ['/uploads/receipt.jpg'], globalClaims as any)).resolves.toBeUndefined();
    const otherImage = { query: vi.fn().mockResolvedValue([[{ content_type: 'image/jpeg', user_id: 15 }], []]) } as unknown as PoolConnection;
    await expect(assertUploadedOrderFiles(otherImage, 901, ['/uploads/receipt.jpg'], globalClaims as any)).rejects.toMatchObject({ statusCode: 409 });

    const audioConnection = { query: vi.fn().mockResolvedValue([[{ content_type: 'audio/webm', user_id: 0 }], []]) } as unknown as PoolConnection;
    await expect(assertUploadedOrderAudio(audioConnection, 901, ['/uploads/audio.webm'], globalClaims as any)).resolves.toBeUndefined();
    const otherAudio = { query: vi.fn().mockResolvedValue([[{ content_type: 'audio/webm', user_id: 15 }], []]) } as unknown as PoolConnection;
    await expect(assertUploadedOrderAudio(otherAudio, 901, ['/uploads/audio.webm'], globalClaims as any)).rejects.toMatchObject({ statusCode: 409 });
  });
});
