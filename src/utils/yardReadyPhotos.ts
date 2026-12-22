import { z } from 'zod';

export const YARD_READY_PHOTOS_MIN = 3;
export const YARD_READY_PHOTOS_MAX = 10;

export const YARD_READY_PHOTO_PATTERN = /^\/uploads\/[a-zA-Z0-9._-]+\.(?:jpe?g|png|webp|gif)$/i;

export const yardReadyPhotoSchema = z
  .string()
  .trim()
  .regex(YARD_READY_PHOTO_PATTERN, 'Foto inválida.');

export const buildYardReadyPhotosSchema = (label = 'pieza lista') => z
  .array(yardReadyPhotoSchema)
  .min(YARD_READY_PHOTOS_MIN, `Debes subir al menos ${YARD_READY_PHOTOS_MIN} fotos de la ${label}.`)
  .max(YARD_READY_PHOTOS_MAX, `Puedes subir como máximo ${YARD_READY_PHOTOS_MAX} fotos de la ${label}.`)
  .refine((photos) => new Set(photos).size === photos.length, 'No repitas la misma foto.');

export const buildOptionalYardReadyPhotosSchema = (label = 'pieza lista') => z
  .array(yardReadyPhotoSchema)
  .max(YARD_READY_PHOTOS_MAX, `Puedes subir como máximo ${YARD_READY_PHOTOS_MAX} fotos de la ${label}.`)
  .refine((photos) => new Set(photos).size === photos.length, 'No repitas la misma foto.');

export const yardReadyPhotosSchema = buildYardReadyPhotosSchema();
export const yardReadyOwnerOverridePhotosSchema = buildOptionalYardReadyPhotosSchema();
export const claimReadyPhotosSchema = buildYardReadyPhotosSchema('pieza de cambio');

export const parseYardReadyPhotoList = (value: unknown): string[] => {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && YARD_READY_PHOTO_PATTERN.test(item));
};
