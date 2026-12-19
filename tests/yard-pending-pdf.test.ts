import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { Order } from '../src/types';
import {
  generateYardCompletePdf,
  sortYardClaimOrdersFifo,
  sortYardPendingOrdersFifo,
} from '../src/utils/yardPendingPdf';

const makeOrder = (overrides: Partial<Order>): Order => ({
  id: '1',
  code: 'RSY-1001',
  status: 'pagado',
  mainPart: 'Transmision Automatica',
  deliveryType: 'envio_domicilio',
  createdAt: '2026-11-16',
  createdAtIso: '2026-11-16T10:00:00Z',
  paidAtIso: '2026-11-16T10:05:00Z',
  yardPieceReady: false,
  customer: { id: '1', name: 'Carlos Perez', phone: '555-0101', type: 'Particular', email: '', location: '', initials: 'CP' },
  vehicle: { year: 2015, make: 'Honda', model: 'Civic', vin: '1HGCM82633A004352', plate: '', mileage: '0', color: '' },
  ...overrides,
} as Order);

const makeClaim = (overrides: Partial<Order>): Order => makeOrder({
  id: 'c1',
  code: 'RSY-CLAIM-1',
  status: 'reclamo',
  claimReason: 'Pieza con ruido al instalar',
  claimLoggedAt: '2026-11-15T09:00:00Z',
  ...overrides,
});

describe('Yard complete work PDF', () => {
  it('sorts only pending yard orders FIFO', () => {
    const orders: Order[] = [
      makeOrder({ id: '1', code: 'RSY-NEW', paidAtIso: '2026-11-16T12:00:00Z' }),
      makeOrder({ id: '2', code: 'RSY-READY', yardPieceReady: true }),
      makeOrder({ id: '3', code: 'RSY-OLD', paidAtIso: '2026-11-16T09:00:00Z' }),
      makeOrder({ id: '4', code: 'RSY-DELIVERED', status: 'entregado' }),
      makeClaim({ id: '5', code: 'RSY-CLAIM' }),
    ];

    const sorted = sortYardPendingOrdersFifo(orders);
    expect(sorted.map((o) => o.code)).toEqual(['RSY-OLD', 'RSY-NEW']);
  });

  it('sorts claims FIFO by claim date', () => {
    const orders: Order[] = [
      makeClaim({ id: '1', code: 'CLAIM-NEW', claimLoggedAt: '2026-11-20T10:00:00Z' }),
      makeClaim({ id: '2', code: 'CLAIM-OLD', claimLoggedAt: '2026-11-10T10:00:00Z' }),
      makeOrder({ id: '3', code: 'PENDING-ONLY' }),
    ];

    const sorted = sortYardClaimOrdersFifo(orders);
    expect(sorted.map((o) => o.code)).toEqual(['CLAIM-OLD', 'CLAIM-NEW']);
  });

  it('generates a valid multi-page PDF when there are many pending parts and claims', async () => {
    const pending: Order[] = Array.from({ length: 28 }, (_, i) =>
      makeOrder({
        id: String(i + 1),
        code: `RSY-${2000 + i}`,
        mainPart: `Motor / Pieza #${i + 1}`,
        paidAtIso: `2026-11-16T${String(8 + Math.floor(i / 6)).padStart(2, '0')}:00:00Z`,
      }),
    );
    const claims: Order[] = Array.from({ length: 12 }, (_, i) =>
      makeClaim({
        id: String(100 + i),
        code: `RCL-${3000 + i}`,
        claimReason: `Reclamo por pieza defectuosa #${i + 1}`,
        claimPieceReady: i % 2 === 0,
        claimLoggedAt: `2026-11-${String(10 + i).padStart(2, '0')}T09:00:00Z`,
        productSpecs: `Especificacion tecnica de la pieza de cambio #${i + 1}`,
        yardCompatibility: { compatibilityList: '2013-2015 Honda Civic 1.8L * 2014-2016 Acura ILX 2.0L' },
      }),
    );

    const bytes = await generateYardCompletePdf([...pending, ...claims], 'Admin Patio');
    expect(bytes.length).toBeGreaterThan(1000);
    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBeGreaterThanOrEqual(2);
  });

  it('generates a valid single-page PDF when there is no pending work', async () => {
    const bytes = await generateYardCompletePdf([], 'Admin Patio');
    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBe(1);
  });

  it('renders claims even when there are no pending parts', async () => {
    const bytes = await generateYardCompletePdf([makeClaim({})], 'Admin Patio');
    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBe(1);
  });
});
