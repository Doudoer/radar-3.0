import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ThermalLabelPreview } from '../src/components/PrintLabelButton';

describe('ThermalLabelPreview (Brother QL-800 62mm)', () => {
  it('renders inventory label with header, piece, VIN, and location box', () => {
    const html = renderToStaticMarkup(
      <ThermalLabelPreview
        data={{
          order_id: null,
          pieza: 'Motor 2021 Ford F-150 3.5L',
          vin: '1FTFW1E80MFA12345',
          ubicacion: 'P-14',
          qr_data: JSON.stringify({ inventoryPartId: '42', ubicacion: 'P-14' }),
        }}
      />,
    );

    expect(html).toContain('RADAR  ·  INV-42');
    expect(html).toContain('Motor 2021 Ford F-150 3.5L');
    expect(html).toContain('1FTFW1E80MFA12345');
    expect(html).toContain('UBIC: P-14');
  });

  it('renders order label with order code and default fallbacks when VIN/location are empty', () => {
    const html = renderToStaticMarkup(
      <ThermalLabelPreview
        data={{
          order_id: 10,
          order_code: 'ORD-2026-099',
          pieza: 'Transmisión 2019 Toyota Camry',
          vin: null,
          ubicacion: null,
        }}
      />,
    );

    expect(html).toContain('RADAR  ·  ORD-2026-099');
    expect(html).toContain('Transmisión 2019 Toyota Camry');
    expect(html).toContain('N/A');
    expect(html).toContain('UBIC: SIN ASIGNAR');
  });
});
