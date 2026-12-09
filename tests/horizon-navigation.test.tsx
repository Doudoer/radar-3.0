import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Sidebar } from '../src/components/Sidebar';

describe('Horizon navigation preserves Radar access and routes', () => {
  it('marks only the selected destination and keeps claims and refunds separate', () => {
    const html = renderToStaticMarkup(<Sidebar currentScreen="reembolsos" userRole="admin" onNavigate={() => {}} />);
    expect(html).toContain('horizon-sidebar');
    expect(html).toContain('Navegación principal');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="page"[^>]*>.*?currency_exchange.*?Reembolsos/s);
    expect(html).toContain('Reclamos');
    expect(html).toContain('Relación Semanal');
    expect(html).toContain('Interchange');
  });
  it('keeps the vault destination hidden for operators', () => {
    const html = renderToStaticMarkup(<Sidebar currentScreen="ordenes" userRole="operator" onNavigate={() => {}} />);
    expect(html).not.toContain('Relación Semanal');
    expect(html).not.toContain('Sistema');
    expect(html).not.toContain('Usuarios');
    expect(html).not.toContain('Interchange');
    expect(html).toContain('Lista de Órdenes');
  });
  it('separates operational navigation from administration without dropping destinations', () => {
    const html = renderToStaticMarkup(<Sidebar currentScreen="dashboard" userRole="admin" onNavigate={() => {}} />);
    expect(html).toContain('aria-label="Operación"');
    expect(html).toContain('aria-label="Administración"');
    expect(html.match(/class="horizon-nav-item /g)).toHaveLength(16);
    expect(html).toContain('Mi trabajo de hoy');
    expect(html).toContain('Solicitudes web');
    expect(html).toContain('Landing');
    expect(html).toContain('Llamadas PBX');
    expect(html).toContain('Mi perfil');
  });
  it('shows the landing manager only to administration and marketing', () => {
    for (const role of ['admin', 'marketing']) {
      const html = renderToStaticMarkup(<Sidebar currentScreen="dashboard" userRole={role} onNavigate={() => {}} />);
      expect(html).toContain('Landing');
    }
    for (const role of ['operator', 'dispatcher', 'rct', 'vendedor_yarda']) {
      const html = renderToStaticMarkup(<Sidebar currentScreen="dashboard" userRole={role} onNavigate={() => {}} />);
      expect(html).not.toContain('Landing');
    }
  });
  it('preserves the mobile drawer and alias selection', () => {
    const html = renderToStaticMarkup(<Sidebar currentScreen="finanzas" userRole="admin" isOpenMobile onNavigate={() => {}} />);
    expect(html).toContain('translate-x-0');
    expect(html).toMatch(/aria-current="page"[^>]*>.*?domain.*?Relación Semanal/s);
  });
  it('hides Llamadas PBX when PBX monitoring is disabled', () => {
    const html = renderToStaticMarkup(<Sidebar currentScreen="dashboard" userRole="operator" pbxEnabled={false} onNavigate={() => {}} />);
    expect(html).not.toContain('Llamadas PBX');
  });
});
