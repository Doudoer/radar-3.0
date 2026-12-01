import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FeedbackProvider } from '../src/components/FeedbackProvider';
import { InventoryMobileApp } from '../src/components/InventoryMobileApp';

describe('InventoryMobileApp (PWA mobile UI for inv.*)', () => {
  it('renders mobile app shell with search bar, type chips, bottom tab bar and central add button', () => {
    const html = renderToStaticMarkup(
      <FeedbackProvider>
        <InventoryMobileApp onLogout={() => {}} canInstallPwa onInstallPwa={() => {}} />
      </FeedbackProvider>,
    );

    expect(html).toContain('data-testid="inventory-mobile-app"');
    expect(html).toContain('Buscar año, marca, modelo, VIN o paleta');
    expect(html).toContain('Motores');
    expect(html).toContain('Transmisiones');
    expect(html).toContain('Navegación de Inventario');
    expect(html).toContain('Agregar nueva pieza');
    expect(html).toContain('Instalar');
  });
});
