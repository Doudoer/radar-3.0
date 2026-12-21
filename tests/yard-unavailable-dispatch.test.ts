import { describe, it, expect, vi } from 'vitest';
import type { PoolConnection } from 'mysql2/promise';
import {
  formatYardUnavailableMessage,
  queueYardUnavailableAdminDispatch,
} from '../src/server/yardUnavailableDispatch';
import { SUPERADMIN_FALLBACK_PHONE } from '../src/server/yardReadyDispatch';

const baseParams = {
  orderId: 901,
  version: 3,
  orderCode: 'ORD-901',
  customerName: 'Ana Ruiz',
  vehicle: '2012 Toyota Camry',
  part: 'Motor',
  reason: 'No encontrada en patio',
  operatorId: 15,
  operatorName: 'Luis Pérez',
};

describe('yard unavailable dispatch', () => {
  it('formats the alert with both operator confirmations', () => {
    const message = formatYardUnavailableMessage(baseParams);
    expect(message).toContain('⚠️ *ALERTA PATIO - PIEZA NO DISPONIBLE*');
    expect(message).toContain('Orden: #ORD-901');
    expect(message).toContain('Cliente: Ana Ruiz');
    expect(message).toContain('Vehículo: 2012 Toyota Camry');
    expect(message).toContain('Pieza: Motor');
    expect(message).toContain('Motivo: No encontrada en patio');
    expect(message).toContain('Consultó a José Rodríguez y está de acuerdo');
    expect(message).toContain('Buscó la pieza en el patio y no la encontró');
    expect(message).toContain('Reportada por: Luis Pérez');
    expect(message).toContain('búsqueda en subasta Copart/IAAI');
  });

  it('queues the alert only to normalized active admin phones and deduplicates them', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([[{ phone: '04141234567' }, { phone: '+584141234567' }, { phone: '' }], []])
      .mockResolvedValueOnce([[{ name: 'Luis Pérez' }], []]);
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]);
    const connection = { query, execute } as unknown as PoolConnection;

    const result = await queueYardUnavailableAdminDispatch(connection, {
      orderId: 901,
      version: 3,
      orderCode: 'ORD-901',
      customerName: 'Ana Ruiz',
      vehicle: '2012 Toyota Camry',
      part: 'Motor',
      reason: 'No encontrada en patio',
      operatorId: 15,
    });

    expect(result.notifiedRecipients).toBe(1);
    expect(result.textQueued).toBe(1);
    expect(result.message).toContain('Reportada por: Luis Pérez');
    expect(String(query.mock.calls[0][0])).toContain("role='admin'");
    expect(String(query.mock.calls[0][0])).not.toContain('operator');
    expect(query.mock.calls[1]).toEqual(['SELECT name FROM users WHERE id = ? LIMIT 1', [15]]);
    expect(execute).toHaveBeenCalledTimes(1);

    const payload = JSON.parse(String(execute.mock.calls[0][1][0]));
    expect(payload).toEqual({ to: '+584141234567', text: result.message });
    const dedupeKey = String(execute.mock.calls[0][1][1]);
    expect(dedupeKey).toMatch(/^yard-unavailable:901:v3:admin:/);
    expect(dedupeKey.length).toBeLessThanOrEqual(191);
  });

  it('falls back to the superadmin phone when no admin has a registered phone', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([[{ name: 'Luis Pérez' }], []]);
    const execute = vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]);
    const connection = { query, execute } as unknown as PoolConnection;

    const result = await queueYardUnavailableAdminDispatch(connection, baseParams);

    expect(result.notifiedRecipients).toBe(1);
    expect(result.textQueued).toBe(1);
    const payload = JSON.parse(String(execute.mock.calls[0][1][0]));
    expect(payload.to).toBe(SUPERADMIN_FALLBACK_PHONE);
    expect(payload.text).toContain('José Rodríguez');
  });
});
