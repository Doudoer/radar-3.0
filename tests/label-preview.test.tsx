import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import {
  ThermalLabelPreview,
  buildThermalLabelPdfFromPng,
  renderThermalLabelCanvas,
} from '../src/components/PrintLabelButton';
import { buildInventoryPrintPayload } from '../src/services/printJobsApi';

// 1x1 px PNG fixture
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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

  it('renders the exact 4x6 MUNBYN ST425 canvas only when a DOM is available', () => {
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

  it('builds a real 4x6 inch PDF (288x432 pt) with the label image at full page', async () => {
    const pngBytes = Uint8Array.from(atob(PNG_1X1), (ch) => ch.charCodeAt(0));
    const bytes = await buildThermalLabelPdfFromPng(pngBytes);

    expect(bytes.byteLength).toBeGreaterThan(0);
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(1);
    const page = pdf.getPage(0);
    expect(page.getWidth()).toBe(288);
    expect(page.getHeight()).toBe(432);
  });
});
