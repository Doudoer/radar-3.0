import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Claims } from './auth';
import { resolveClaimStorageUserId } from './actor';
import { fail } from './business';

export async function assertUploadedOrderFiles(connection: PoolConnection, orderId: string | number, images: string[], claims: Claims, allowPdf = false) {
  const actorUserId = resolveClaimStorageUserId(claims);
  for (const image of images) {
    const [files] = await connection.query<RowDataPacket[]>(
      'SELECT content_type,user_id FROM uploaded_files WHERE filename=? AND order_id=?',
      [image.slice('/uploads/'.length), orderId],
    );
    const expected = allowPdf && /\.pdf$/i.test(image) ? ['application/pdf'] : ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
    if (!files[0] || !expected.includes(files[0].content_type) ||
        claims.role !== 'admin' && Number(files[0].user_id) !== actorUserId) {
      fail(409, allowPdf ? 'El soporte debe estar subido para esta orden por ti o validado por administración.'
        : 'El comprobante debe ser una imagen subida para esta orden por ti o validada por administración.');
    }
  }
}

export const assertPaymentImages = (connection: PoolConnection, orderId: string | number, images: string[], claims: Claims) =>
  assertUploadedOrderFiles(connection, orderId, images, claims);

export async function assertYardReadyPhotosUploaded(
  connection: PoolConnection,
  orderId: string | number,
  photos: string[],
  claims: Claims,
  label = 'pieza lista',
) {
  const filenames = photos.map((photo) => photo.slice('/uploads/'.length));
  const placeholders = filenames.map(() => '?').join(',');
  const [files] = await connection.query<RowDataPacket[]>(
    `SELECT filename,content_type,user_id FROM uploaded_files WHERE order_id=? AND filename IN (${placeholders})`,
    [orderId, ...filenames],
  );
  const actorUserId = resolveClaimStorageUserId(claims);
  const found = new Map(files.map((file) => [String(file.filename), file]));
  const expectedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'];
  for (const filename of filenames) {
    const file = found.get(filename);
    if (!file || !expectedTypes.includes(String(file.content_type)) ||
        claims.role !== 'admin' && Number(file.user_id) !== actorUserId) {
      fail(409, `Las fotos de la ${label} deben ser imágenes subidas para esta orden por el operador o validadas por administración.`);
    }
  }
}

export async function assertUploadedOrderAudio(connection: PoolConnection, orderId: string | number, audios: string[], claims: Claims) {
  const actorUserId = resolveClaimStorageUserId(claims);
  for (const audio of audios) {
    const [files] = await connection.query<RowDataPacket[]>(
      'SELECT content_type,user_id FROM uploaded_files WHERE filename=? AND order_id=?',
      [audio.slice('/uploads/'.length), orderId],
    );
    if (!files[0] || !files[0].content_type.startsWith('audio/') ||
        claims.role !== 'admin' && Number(files[0].user_id) !== actorUserId) {
      fail(409, 'El audio debe estar subido para esta orden por ti o validado por administración.');
    }
  }
}
