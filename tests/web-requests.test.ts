import { describe, expect, it } from 'vitest';
import { normalizePhone, validateWebRequestPayload } from '../src/server/webRequests';

describe('web request validation', () => {
  it('accepts a valid part lookup and keeps contact data', () => {
    const result = validateWebRequestPayload({
      type: 'part_lookup',
      customerName: '  Marco Rivera ',
      customerPhone: '(555) 234-8910',
      vehicle: '2019 Ford F-150',
      part: 'Alternador',
      oem: 'BL3Z-10346-A',
      fulfillment: 'will_call',
    });

    expect(result.ok).toBe(true);
    if (!('value' in result)) throw new Error('expected valid payload');
    expect(result.value.customerName).toBe('Marco Rivera');
    expect(result.value.customerPhone).toBe('(555) 234-8910');
    expect(result.value.fulfillment).toBe('will_call');
    expect(result.value.items).toEqual([]);
  });

  it('rejects unknown types, short names and invalid phones', () => {
    expect(validateWebRequestPayload({ type: 'other' }).ok).toBe(false);
    expect(validateWebRequestPayload({
      type: 'part_lookup', customerName: 'M', customerPhone: '5551234567', vehicle: 'X', part: 'Y',
    }).ok).toBe(false);
    expect(validateWebRequestPayload({
      type: 'part_lookup', customerName: 'Marco', customerPhone: '55512345', vehicle: 'X', part: 'Y',
    }).ok).toBe(false);
    expect(normalizePhone('(555) 234-8910')).toBe('(555) 234-8910');
    expect(normalizePhone('12345')).toBe('');
  });

  it('requires vehicle and part for lookups and validates email', () => {
    expect(validateWebRequestPayload({
      type: 'part_lookup', customerName: 'Marco', customerPhone: '5552348910',
    }).ok).toBe(false);
    expect(validateWebRequestPayload({
      type: 'part_lookup', customerName: 'Marco', customerPhone: '5552348910',
      vehicle: 'Camry', part: 'Faro', customerEmail: 'no-es-correo',
    }).ok).toBe(false);
  });

  it('sanitizes reservation items and rejects empty carts', () => {
    expect(validateWebRequestPayload({
      type: 'cart_reservation', customerName: 'Taller Rivera', customerPhone: '5552348910', items: [],
    }).ok).toBe(false);

    const result = validateWebRequestPayload({
      type: 'cart_reservation',
      customerName: 'Taller Rivera',
      customerPhone: '5552348910',
      fulfillment: 'freight',
      shippingAddress: ' 100 Main St  ',
      items: [
        { partId: 'p1', name: 'Motor 5.3L', oem: 'ABC', quantity: 500, unitPrice: 1800 },
        { name: '   ', quantity: 2 },
        { name: 'Transmisión', quantity: 0, unitPrice: -5 },
      ],
    });

    expect(result.ok).toBe(true);
    if (!('value' in result)) throw new Error('expected valid payload');
    expect(result.value.shippingAddress).toBe('100 Main St');
    expect(result.value.items).toHaveLength(2);
    expect(result.value.items[0].quantity).toBe(99);
    expect(result.value.items[1].quantity).toBe(1);
    expect(result.value.items[1].unitPrice).toBe(0);
  });

  it('requires donor context for yard pulls and drops unknown fulfillments', () => {
    expect(validateWebRequestPayload({
      type: 'yard_pull', customerName: 'Marco', customerPhone: '5552348910', part: 'Puerta',
    }).ok).toBe(false);

    const result = validateWebRequestPayload({
      type: 'yard_pull',
      customerName: 'Marco',
      customerPhone: '5552348910',
      part: 'Puerta delantera',
      donorInfo: 'Fila 12 · 2018 Honda Civic · VIN 19XFC2F59JE000001',
      fulfillment: 'drone',
    });

    expect(result.ok).toBe(true);
    if (!('value' in result)) throw new Error('expected valid payload');
    expect(result.value.fulfillment).toBeNull();
    expect(result.value.donorInfo).toContain('Fila 12');
  });
});
