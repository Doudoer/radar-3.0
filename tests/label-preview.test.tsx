import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  LABEL_MEDIA_OPTIONS,
  LABEL_PRINTER_MODES,
  ThermalLabelPreview,
  readSavedLabelMedia,
  readSavedPrinterMode,
  renderThermalLabelCanvas,
} from '../src/components/PrintLabelButton';
import { buildInventoryPrintPayload } from '../src/services/printJobsApi';

describe('ThermalLabelPreview (62mm Sin QR)', () => {
  it('renders Motor label with Year/Make/Model, Motor type, Engine size, VIN, Fila/Paleta, Note and NO QR', () => {
    const payload = buildInventoryPrintPayload({
      id: '38',
      year: '1999',
      brand: 'Toyota',
      model: 'Camry',
      partType: 'Motor',
      engineSpecs: '2.2L',
      vin: '4T1BG22K3XU123456',
      palletNumber: 'Fila 2 / Paleta 6',
      notes: 'Motor probado, completo con arnés',
    });

    const html = renderToStaticMarkup(<ThermalLabelPreview data={payload} />);

    expect(html).toContain('1999 TOYOTA CAMRY');
    expect(html).toContain('TIPO DE PIEZA');
    expect(html).toContain('MOTOR');
    expect(html).toContain('TAMAÑO MOTOR');
    expect(html).toContain('2.2L');
    expect(html).toContain('4T1BG22K3XU123456');
    expect(html).toContain('FILA / PALETA: Fila 2 / Paleta 6');
    expect(html).toContain('Motor probado, completo con arnés');
    expect(html).not.toContain('Código QR');
    expect(html).not.toContain('<img');
  });

  it('renders Transmission label with AT/MT spec instead of engine size', () => {
    const payload = buildInventoryPrintPayload({
      id: '51',
      year: '2018',
      brand: 'Honda',
      model: 'Civic',
      partType: 'Transmisión',
      engineSpecs: 'AT FWD',
      vin: '2HGFC2F59JH512345',
      palletNumber: 'B-12',
      notes: 'Revisada sin fugas',
    });

    const html = renderToStaticMarkup(<ThermalLabelPreview data={payload} />);

    expect(html).toContain('2018 HONDA CIVIC');
    expect(html).toContain('TRANSMISIÓN');
    expect(html).toContain('>AT<');
    expect(html).toContain('2HGFC2F59JH512345');
    expect(html).toContain('FILA / PALETA: B-12');
    expect(html).toContain('Revisada sin fugas');
    expect(html).not.toContain('TAMAÑO MOTOR');
    expect(html).not.toContain('<img');
  });

  it('detects MT for manual transmission labels', () => {
    const payload = buildInventoryPrintPayload({
      id: '52',
      year: '2016',
      brand: 'Subaru',
      model: 'WRX',
      partType: 'Transmisión',
      engineSpecs: 'Manual 6 velocidades',
      vin: 'JF1VA1A60G9801234',
      palletNumber: 'A-4',
      notes: '',
    });

    const html = renderToStaticMarkup(<ThermalLabelPreview data={payload} />);
    expect(html).toContain('2016 SUBARU WRX');
    expect(html).toContain('>MT<');
    expect(html).toContain('FILA / PALETA: A-4');
  });

  it('exposes both remote printer and phone/device printer destinations', () => {
    expect(LABEL_PRINTER_MODES.map((m) => m.id)).toEqual(['remote', 'device']);
    expect(LABEL_PRINTER_MODES[0].title).toContain('Remota');
    expect(LABEL_PRINTER_MODES[1].title).toContain('Teléfono');
    expect(readSavedPrinterMode()).toBe('remote');
    expect(
      renderThermalLabelCanvas({
        year: '2019',
        brand: 'Ford',
        model: 'F-150',
        vehicle: '2019 Ford F-150',
        partType: 'Motor',
        engineSize: '5.0L',
        transmissionType: '',
        vin: '1FTEW1E50KFA12345',
        ubicacion: 'A-1',
        notes: 'Completo',
      }),
    ).toBeNull();
  });

  it('offers the 62 mm roll and the 4x6 MUNBYN ST425 media, defaulting to the roll', () => {
    expect(LABEL_MEDIA_OPTIONS.map((m) => m.id)).toEqual(['roll62', 'label4x6']);
    expect(LABEL_MEDIA_OPTIONS[1].title).toContain('4×6');
    expect(LABEL_MEDIA_OPTIONS[1].subtitle).toContain('ST425');
    expect(readSavedLabelMedia()).toBe('roll62');
    expect(
      renderThermalLabelCanvas(
        {
          year: '2019',
          brand: 'Ford',
          model: 'F-150',
          vehicle: '2019 Ford F-150',
          partType: 'Motor',
          engineSize: '5.0L',
          transmissionType: '',
          vin: '1FTEW1E50KFA12345',
          ubicacion: 'A-1',
          notes: 'Completo',
        },
        '2019 Ford F-150',
        'label4x6',
      ),
    ).toBeNull();
  });
});
