import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { dbDateText, dbTimeText } from '../src/utils/businessCalendar';
import { mapOrder } from '../src/server/orders';
import type { Order } from '../src/types';

describe('database date and time normalization', () => {
  it('normalizes MariaDB DATE values returned as Date objects by mysql2', () => {
    expect(dbDateText(new Date('2026-12-29T00:00:00.000Z'))).toBe('2026-12-29');
    expect(dbDateText('2026-12-29')).toBe('2026-12-29');
    expect(dbDateText('2026-12-29 00:00:00')).toBe('2026-12-29');
    expect(dbDateText(null)).toBeNull();
    expect(dbDateText(new Date('fecha inválida'))).toBeNull();
    expect(dbDateText('sin-fecha')).toBeNull();
  });

  it('normalizes TIME values returned as strings or Date objects', () => {
    expect(dbTimeText('09:30:00')).toBe('09:30');
    expect(dbTimeText('9:05')).toBe('09:05');
    expect(dbTimeText(new Date('2026-12-29T14:45:00.000Z'))).toBe('14:45');
    expect(dbTimeText(null)).toBeNull();
  });

  it('keeps promised delivery and appointment values readable after mapping an order row', () => {
    const mapped = mapOrder({
      id: 901,
      order_code: 'ORD-DATE-901',
      version: 1,
      created_at: '2026-12-20T16:00:00Z',
      status: 'Pagado',
      product_type: 'Motor',
      promised_delivery_from: new Date('2026-12-29T00:00:00.000Z'),
      promised_delivery_date: new Date('2026-12-30T00:00:00.000Z'),
      scheduled_pickup_date: new Date('2026-12-30T00:00:00.000Z'),
      scheduled_pickup_time: new Date('2026-12-30T14:30:00.000Z'),
      first_name: 'Ana',
      last_name: 'Torres',
    } as unknown as RowDataPacket) as Order;

    expect(mapped.promisedDeliveryFrom).toBe('2026-12-29');
    expect(mapped.promisedDeliveryDate).toBe('2026-12-30');
    expect(mapped.appointmentDate).toBe('2026-12-30');
    expect(mapped.appointmentTime).toBe('14:30');
    expect(mapped.appointmentDate).not.toContain('GMT');
  });
});
