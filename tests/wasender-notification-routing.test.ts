import { describe, it, expect } from 'vitest';
import {
  DEFAULT_NOTIFICATION_CHANNELS,
  NotificationChannelKey,
} from '../src/integrations/wasender/notificationTypes';
import { formatWasenderPhone } from '../src/integrations/wasender/client';
import {
  formatNuevaVentaMessage,
  formatBusquedaSubastasMessage,
  formatNuevoReclamoMessage,
  formatSeguimientoReclamoMessage,
  formatRespaldoAutomaticoMessage,
  formatListaReclamosMessage,
  formatOrdenCanceladaMessage,
  formatSolicitudReembolsoMessage,
  formatCambioEstatusMessage,
  formatEntregaProgramadaMessage,
} from '../src/integrations/wasender/notificationTemplates';
import { ensureNotificationTables, resolveRecipientsForEvent, seedMissingNotificationChannels } from '../src/integrations/wasender/notificationService';

describe('Wasender WhatsApp Notification Routing Rules', () => {
  it('should define all 12 business channels with correct defaults', () => {
    const keys = DEFAULT_NOTIFICATION_CHANNELS.map((ch) => ch.key);
    expect(keys).toContain('NUEVA_VENTA');
    expect(keys).toContain('BUSQUEDA_SUBASTAS');
    expect(keys).toContain('NUEVO_RECLAMO');
    expect(keys).toContain('SEGUIMIENTO_RECLAMO');
    expect(keys).toContain('RESPALDO_AUTOMATICO');
    expect(keys).toContain('LISTA_RECLAMOS');
    expect(keys).toContain('ORDEN_CANCELADA');
    expect(keys).toContain('SOLICITUD_REEMBOLSO');
    expect(keys).toContain('CAMBIO_ESTATUS');
    expect(keys).toContain('ALERTA_SEGURIDAD');
    expect(keys).toContain('PATIO_COMPATIBILIDAD');
    expect(keys).toContain('ENTREGA_PROGRAMADA');
    expect(DEFAULT_NOTIFICATION_CHANNELS.length).toBe(12);
  });

  it('defines ENTREGA_PROGRAMADA as configurable multicast with superadmin enabled and configurable channel', () => {
    const channel = DEFAULT_NOTIFICATION_CHANNELS.find((ch) => ch.key === 'ENTREGA_PROGRAMADA');
    expect(channel?.name).toBe('Aviso de entrega programada');
    expect(channel?.targetType).toBe('configurable_multicast');
    expect(channel?.superadminEnabled).toBe(true);
    expect(channel?.isEnabled).toBe(true);
    expect(channel?.operatorIds).toEqual([]);
    expect(channel?.externalContactIds).toEqual([]);
  });

  it('should enforce superadmin_only target type for security-critical channels', () => {
    const refund = DEFAULT_NOTIFICATION_CHANNELS.find((ch) => ch.key === 'SOLICITUD_REEMBOLSO');
    const cancelled = DEFAULT_NOTIFICATION_CHANNELS.find((ch) => ch.key === 'ORDEN_CANCELADA');
    const backup = DEFAULT_NOTIFICATION_CHANNELS.find((ch) => ch.key === 'RESPALDO_AUTOMATICO');
    const auctions = DEFAULT_NOTIFICATION_CHANNELS.find((ch) => ch.key === 'BUSQUEDA_SUBASTAS');
    const securityAlert = DEFAULT_NOTIFICATION_CHANNELS.find((ch) => ch.key === 'ALERTA_SEGURIDAD');

    expect(refund?.targetType).toBe('superadmin_only');
    expect(cancelled?.targetType).toBe('superadmin_only');
    expect(backup?.targetType).toBe('superadmin_only');
    expect(auctions?.targetType).toBe('superadmin_only');
    expect(securityAlert?.targetType).toBe('superadmin_only');
  });

  it('should enforce creator_dynamic target type for CAMBIO_ESTATUS', () => {
    const statusChange = DEFAULT_NOTIFICATION_CHANNELS.find((ch) => ch.key === 'CAMBIO_ESTATUS');
    expect(statusChange?.targetType).toBe('creator_dynamic');
    expect(statusChange?.triggerNotes).toContain('Listo para Retiro');
  });

  it('should format Venezuelan and international phone numbers correctly', () => {
    expect(formatWasenderPhone('04127307933')).toBe('+584127307933');
    expect(formatWasenderPhone('4127307933')).toBe('+584127307933');
    expect(formatWasenderPhone('+58 412-730-7933')).toBe('+584127307933');
    expect(formatWasenderPhone('13055551234')).toBe('+13055551234');
    expect(formatWasenderPhone('+1 (305) 555-1234')).toBe('+13055551234');
  });

  it('seeds missing channels on every server start with an idempotent insert', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool: any = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return [{ affectedRows: 1 }];
      },
    };

    await seedMissingNotificationChannels(mockPool);

    expect(calls.length).toBe(DEFAULT_NOTIFICATION_CHANNELS.length);
    for (const call of calls) {
      expect(call.sql).toContain('INSERT INTO whatsapp_notification_settings');
      expect(call.sql).toContain('WHERE NOT EXISTS');
      expect(call.params[call.params.length - 1]).toBe(call.params[0]);
    }
    const keys = calls.map((call) => call.params[0]);
    expect(keys).toContain('PATIO_COMPATIBILIDAD');
  });

  it('validates CAMBIO_ESTATUS condition logic for ready states', () => {
    const isReadyForPickupOrDelivery = (status: string) => {
      const st = (status || '').toLowerCase().trim();
      return (
        st.includes('retiro') ||
        st.includes('envio') ||
        st.includes('despacho') ||
        st === 'listo para retiro' ||
        st === 'listo para despacho' ||
        st === 'listo para envio'
      );
    };

    expect(isReadyForPickupOrDelivery('Listo para Retiro')).toBe(true);
    expect(isReadyForPickupOrDelivery('listo para retiro')).toBe(true);
    expect(isReadyForPickupOrDelivery('Listo para Despacho')).toBe(true);
    expect(isReadyForPickupOrDelivery('Listo para Envio')).toBe(true);

    expect(isReadyForPickupOrDelivery('Cotización')).toBe(false);
    expect(isReadyForPickupOrDelivery('Pagado')).toBe(false);
    expect(isReadyForPickupOrDelivery('En Tránsito')).toBe(false);
    expect(isReadyForPickupOrDelivery('Cancelado')).toBe(false);
  });

  it('validates formatting of all 9 notification templates', () => {

    const nuevaVenta = formatNuevaVentaMessage({
      orderCode: 'ORD-524932',
      customerName: 'Ricardo Santiago',
      customerPhone: '+19103053788',
      vehicleYear: 2016,
      vehicleMake: 'NISSAN',
      vehicleModel: 'Sentra',
      vin: '3N1AB7AP6GY311454',
      mainPart: 'Transmission',
      productSpecs: 'AT, (CVT), (1.8L)',
      totalPrice: 1500,
      downPayment: 200,
      deliveryType: 'retiro_tienda',
    });
    expect(nuevaVenta).toContain('🚀 *NUEVA VENTA* | `#ORD-524932`');
    expect(nuevaVenta).toContain('Ricardo Santiago (+19103053788)');
    expect(nuevaVenta).toContain('3N1AB7AP6GY311454');
    expect(nuevaVenta).toContain('⚙️ *Pieza:* Transmission');
    expect(nuevaVenta).toContain('📝 *Descripción:* AT, (CVT), (1.8L)');
    expect(nuevaVenta).toContain('Retiro en Tienda / Local');

    const subastas = formatBusquedaSubastasMessage({
      customerName: "G' Black Tires",
      saleDate: '6/8/2026',
      totalPrice: 2700,
      vehicleYear: 2015,
      vehicleMake: 'RAM',
      vehicleModel: '1500',
      mainPart: 'Engine',
      vin: '1C6RR7GG3FS524370',
      description: '3.6L (VIN G, 8th digit), w/o automatic engine stop and start',
      auctionLinks: [
        { house: 'Copart', date: '28/9/2026', url: 'https://www.copart.com/lot/69789446' },
      ],
    });
    expect(subastas).toContain('🚗 *BÚSQUEDA SUBASTA*🚗');
    expect(subastas).toContain("G' Black Tires");
    expect(subastas).toContain('Copart');

    const nuevoReclamo = formatNuevoReclamoMessage({
      orderCode: 'ORD-900283',
      customerName: 'Dan Diggf',
      customerPhone: '9197535676',
      vehicleYear: 2012,
      vehicleMake: 'CHEVROLET',
      vehicleModel: 'Traverse',
      vin: '1GNKVJEDXCJ12534',
      mainPart: 'Transmission',
      productSpecs: 'AT, AWD',
      claimReason: 'Falla interna comprobada.',
    });
    expect(nuevoReclamo).toContain('⚠️ *NUEVO RECLAMO* | `#ORD-900283`');
    expect(nuevoReclamo).toContain('Dan Diggf (9197535676)');

    const segReclamo = formatSeguimientoReclamoMessage({
      orderCode: 'ORD-044700',
      callNumber: 1,
      customerName: 'Casimiro Figueroa',
      customerPhone: '9192626168',
      vehicleYear: 2005,
      vehicleMake: 'CHEVROLET',
      vehicleModel: 'Silverado',
      mainPart: 'Transmission',
      productSpecs: 'AT, 5.3L, 4x4,',
      originalClaimReason: 'Reclamo original',
      callNotes: 'Detalle de la llamada',
      attendantName: 'Favio Andrade',
    });
    expect(segReclamo).toContain('🚨 *SEGUIMIENTO RECLAMO* | `#ORD-044700` *(Llamada #1)*');
    expect(segReclamo).toContain('Favio Andrade');

    const respaldo = formatRespaldoAutomaticoMessage({
      downloadUrl: 'https://radar-rsy.store/api/uploads/backups/backup_sample.sql.gz',
    });
    expect(respaldo).toContain('*Respaldo Automático Diario*');
    expect(respaldo).toContain('https://radar-rsy.store/api/uploads/backups/backup_sample.sql.gz');

    const respaldoConR2 = formatRespaldoAutomaticoMessage({
      downloadUrl: 'https://radar-rsy.store/api/uploads/backups/backup_sample.sql.gz',
      offsiteCopy: {
        status: 'uploaded',
        bucket: 'archivos-rsy',
        key: 'db-backups/backup_sample.sql.gz',
      },
    });
    expect(respaldoConR2).toContain('Cloudflare R2');
    expect(respaldoConR2).toContain('archivos-rsy/db-backups/backup_sample.sql.gz');

    const respaldoConFalloR2 = formatRespaldoAutomaticoMessage({
      downloadUrl: 'https://radar-rsy.store/api/uploads/backups/backup_sample.sql.gz',
      offsiteCopy: { status: 'failed', error: 'HTTP 503' },
    });
    expect(respaldoConFalloR2).toContain('no se pudo completar');
    expect(respaldoConFalloR2).toContain('La copia local quedó disponible.');

    const lista = formatListaReclamosMessage({
      dateFormatted: '12/09/2026',
      claims: [
        {
          index: 1,
          orderCode: 'ORD-869013',
          customerName: 'Javier Cedillos',
          customerPhone: '9802307137',
          vehicleYear: 2014,
          vehicleMake: 'CHEVROLET',
          vehicleModel: 'Silverado',
          mainPart: 'Transmission',
          productSpecs: 'AT, 4x4, 5.3L, w/o tow package',
          claimReason: 'Falla convertidora',
          daysElapsed: 9,
          callCount: 0,
        },
      ],
    });
    expect(lista).toContain('📋 *REPORTE DIARIO DE RECLAMOS PENDIENTES*');
    expect(lista).toContain('Javier Cedillos');

    const cancelada = formatOrdenCanceladaMessage({
      orderCode: 'ORD-690538',
      customerName: "Luca's Auto",
      vehicleYear: 2013,
      vehicleMake: 'NISSAN',
      vehicleModel: 'Rogue',
      mainPart: 'Transmission',
      productSpecs: 'AT, (CVT), 4x2 (FWD), w/o tow package',
      refundAmount: 950.0,
    });
    expect(cancelada).toContain('Tipo: Orden cancelada - Reembolso pendiente');
    expect(cancelada).toContain('Reembolso pendiente para orden ORD-690538');

    const reembolso = formatSolicitudReembolsoMessage({
      orderCode: 'ORD-10398',
      beneficiaryName: 'Taller Mecánico San Rafael',
      amount: 320.0,
      reason: 'Pieza no compatible',
    });
    expect(reembolso).toContain('💸 *RADAR V3 • Solicitud de Reembolso*');
    expect(reembolso).toContain('$320.00');

    const estatus = formatCambioEstatusMessage({
      orderCode: 'ORD-358924',
      vehicleYear: 2008,
      vehicleMake: 'FORD',
      vehicleModel: 'Explorer Sport Trac',
      mainPart: 'Transmission',
      customerName: 'Shadetree  Auto',
      customerPhone: '4345751490',
      newStatus: 'Listo para Retiro',
      advisorName: 'Favio Andrade',
    });
    expect(estatus).toContain('🔔 *ACTUALIZACIÓN DE ORDEN / PIEZA LISTA*');
    expect(estatus).toContain('Shadetree  Auto (4345751490)');
    expect(estatus).toContain('Favio Andrade');
  });

  it('formats ENTREGA_PROGRAMADA messages for yard pickup, home delivery and corrections', () => {
    const retiro = formatEntregaProgramadaMessage({
      orderCode: '#ORD-1234',
      customerName: 'Nombre del cliente',
      mainPart: 'Transmission',
      vehicleYear: 2016,
      vehicleMake: 'NISSAN',
      vehicleModel: 'Sentra',
      vin: '1HGCM82633A004352',
      productSpecs: 'AT, 4x2, 2.0L',
      photoCount: 3,
      modality: 'retiro_tienda',
      date: '2026-06-15',
      time: '10:30',
      advisorName: 'Favio Andrade',
    });
    expect(retiro).toContain('Radar · Recogida programada hoy');
    expect(retiro).toContain('Orden: ORD-1234');
    expect(retiro).toContain('Cliente: Nombre del cliente');
    expect(retiro).toContain('Transmission · 2016 NISSAN Sentra');
    expect(retiro).toContain('VIN: 1HGCM82633A004352');
    expect(retiro).toContain('Descripción: AT, 4x2, 2.0L');
    expect(retiro).toContain('Modalidad: Recogida en yarda');
    expect(retiro).toContain('10:30 a. m.');
    expect(retiro).toContain('Carolina del Norte');
    expect(retiro).toContain('Asesor: Favio Andrade');
    expect(retiro).toContain('📷 3 fotos de la pieza a continuación');
    expect(retiro).toContain('El cliente de esta orden irá a recoger la pieza hoy.');

    const envio = formatEntregaProgramadaMessage({
      orderCode: 'ORD-5678',
      customerName: 'Taller Central',
      mainPart: 'Engine',
      modality: 'envio_domicilio',
      date: '2026-06-15',
      time: '14:00',
      advisorName: 'Ana Ruiz',
    });
    expect(envio).toContain('Radar · Entrega programada hoy');
    expect(envio).toContain('Modalidad: Envío / delivery');
    expect(envio).toContain('2:00 p. m.');
    expect(envio).toContain('La entrega de esta orden está programada para hoy.');
    expect(envio).not.toContain('VIN:');
    expect(envio).not.toContain('Descripción:');
    expect(envio).not.toContain('📷');

    const correccion = formatEntregaProgramadaMessage({
      orderCode: 'ORD-5678',
      customerName: 'Taller Central',
      modality: 'retiro_tienda',
      date: '2026-06-15',
      time: '16:00',
      advisorName: 'Ana Ruiz',
      correction: true,
    });
    expect(correccion).toContain('Radar · Corrección de entrega programada');
    expect(correccion).toContain('4:00 p. m.');
    expect(correccion).toContain('actualizada');
  });

  it('strictly isolates RESPALDO_AUTOMATICO exclusively to Super Admin phone (+584127307933)', async () => {
    const mockPool: any = {
      query: async (sql: string) => {
        if (sql.includes('CREATE TABLE')) return [[]];
        if (sql.includes('SELECT * FROM whatsapp_notification_settings WHERE channel_key = ?')) {
          return [[{
            channel_key: 'RESPALDO_AUTOMATICO',
            channel_name: 'Respaldo Automático de Base de Datos',
            is_enabled: 1,
            target_type: 'superadmin_only',
            superadmin_enabled: 1,
            operator_ids: '[4, 6]',
            external_contact_ids: '[1]',
          }]];
        }
        if (sql.includes("FROM users WHERE role = 'admin'")) {
          // Multiple admins in DB: System Admin (id: 1, +584127307933) and Favio (id: 3, +584121213270)
          return [[
            { id: 1, name: 'System Admin', phone: '+584127307933', role: 'admin' },
            { id: 3, name: 'Favio Andrade', phone: '+584121213270', role: 'admin' },
          ]];
        }
        return [[]];
      },
    };

    const result = await resolveRecipientsForEvent(mockPool, 'RESPALDO_AUTOMATICO');
    expect(result.allowed).toBe(true);
    expect(result.recipients.length).toBe(1);
    expect(result.recipients[0].phone).toBe('+584127307933');
    expect(result.recipients[0].name).toBe('System Admin');

    // Ensure secondary admins (+584121213270), operators, and external contacts are strictly NOT included
    const allPhones = result.recipients.map((r) => r.phone);
    expect(allPhones).not.toContain('+584121213270');
  });

  it('guarantees Super Admin delivery (+584127307933) for NUEVA_VENTA even when admin user phone is null in DB', async () => {
    const mockPool: any = {
      query: async (sql: string) => {
        if (sql.includes('SELECT * FROM whatsapp_notification_settings WHERE channel_key = ?')) {
          return [[{
            channel_key: 'NUEVA_VENTA',
            channel_name: 'Nueva Venta',
            is_enabled: 1,
            target_type: 'configurable_multicast',
            superadmin_enabled: 1,
            operator_ids: '[]',
            external_contact_ids: '[]',
          }]];
        }
        if (sql.includes("FROM users WHERE role = 'admin'")) {
          // Admin exists in DB but phone is null
          return [[{ id: 1, name: 'Douglas Admin', phone: null, role: 'admin' }]];
        }
        if (sql.includes('FROM whatsapp_external_contacts')) {
          return [[]];
        }
        return [[]];
      },
    };

    const result = await resolveRecipientsForEvent(mockPool, 'NUEVA_VENTA');
    expect(result.allowed).toBe(true);
    expect(result.recipients.length).toBeGreaterThanOrEqual(1);
    expect(result.recipients[0].phone).toBe('+584127307933');
    expect(result.recipients[0].source).toBe('superadmin');
  });

  it('guarantees Super Admin delivery (+584127307933) for NUEVO_RECLAMO even when admin user phone is null in DB', async () => {
    const mockPool: any = {
      query: async (sql: string) => {
        if (sql.includes('SELECT * FROM whatsapp_notification_settings WHERE channel_key = ?')) {
          return [[{
            channel_key: 'NUEVO_RECLAMO',
            channel_name: 'Nuevo Reclamo',
            is_enabled: 1,
            target_type: 'configurable_multicast',
            superadmin_enabled: 1,
            operator_ids: '[]',
            external_contact_ids: '[]',
          }]];
        }
        if (sql.includes("FROM users WHERE role = 'admin'")) {
          return [[{ id: 1, name: 'Douglas Admin', phone: '', role: 'admin' }]];
        }
        if (sql.includes('FROM whatsapp_external_contacts')) {
          return [[]];
        }
        return [[]];
      },
    };

    const result = await resolveRecipientsForEvent(mockPool, 'NUEVO_RECLAMO');
    expect(result.allowed).toBe(true);
    expect(result.recipients.length).toBeGreaterThanOrEqual(1);
    expect(result.recipients[0].phone).toBe('+584127307933');
    expect(result.recipients[0].source).toBe('superadmin');
  });

  it('delivers NUEVA_VENTA to both Super Admin and the creator advisor when advisor phone is available', async () => {
    const mockPool: any = {
      query: async (sql: string) => {
        if (sql.includes('SELECT * FROM whatsapp_notification_settings WHERE channel_key = ?')) {
          return [[{
            channel_key: 'NUEVA_VENTA',
            channel_name: 'Nueva Venta',
            is_enabled: 1,
            target_type: 'configurable_multicast',
            superadmin_enabled: 1,
            operator_ids: '[]',
            external_contact_ids: '[]',
          }]];
        }
        if (sql.includes("FROM users WHERE role = 'admin'")) {
          return [[{ id: 1, name: 'System Admin', phone: '+584127307933', role: 'admin' }]];
        }
        if (sql.includes('FROM whatsapp_external_contacts')) {
          return [[]];
        }
        return [[]];
      },
    };

    const result = await resolveRecipientsForEvent(mockPool, 'NUEVA_VENTA', {
      creatorPhone: '+584121213270',
      creatorName: 'Favio Andrade',
    });
    expect(result.allowed).toBe(true);
    const phones = result.recipients.map((r) => r.phone);
    expect(phones).toContain('+584127307933');
    expect(phones).toContain('+584121213270');
  });

  it('routes PATIO_COMPATIBILIDAD to the admin AND the operator selected in the channel card', async () => {
    const mockPool: any = {
      query: async (sql: string) => {
        if (sql.includes('SELECT * FROM whatsapp_notification_settings WHERE channel_key = ?')) {
          return [[{
            channel_key: 'PATIO_COMPATIBILIDAD',
            channel_name: 'Patio · Compatibilidad y Fotos',
            is_enabled: 1,
            target_type: 'configurable_multicast',
            superadmin_enabled: 1,
            operator_ids: '[3]',
            external_contact_ids: '[]',
          }]];
        }
        if (sql.includes("FROM users WHERE role = 'admin'")) {
          return [[{ id: 1, name: 'System Admin', phone: '+584127307933', role: 'admin' }]];
        }
        if (sql.includes('FROM users WHERE id IN (?)')) {
          return [[{ id: 3, name: 'Alejandro Palacios', phone: '+19146441995', role: 'operador' }]];
        }
        if (sql.includes('FROM whatsapp_external_contacts')) {
          return [[]];
        }
        return [[]];
      },
    };

    const result = await resolveRecipientsForEvent(mockPool, 'PATIO_COMPATIBILIDAD');
    expect(result.allowed).toBe(true);
    const phones = result.recipients.map((r) => r.phone);
    expect(phones).toContain('+584127307933');
    expect(phones).toContain('+19146441995');
    expect(result.recipients.length).toBe(2);
  });

  it('does not route PATIO_COMPATIBILIDAD to any operator when none is selected in the card', async () => {
    const mockPool: any = {
      query: async (sql: string) => {
        if (sql.includes('SELECT * FROM whatsapp_notification_settings WHERE channel_key = ?')) {
          return [[{
            channel_key: 'PATIO_COMPATIBILIDAD',
            channel_name: 'Patio · Compatibilidad y Fotos',
            is_enabled: 1,
            target_type: 'configurable_multicast',
            superadmin_enabled: 1,
            operator_ids: '[]',
            external_contact_ids: '[]',
          }]];
        }
        if (sql.includes("FROM users WHERE role = 'admin'")) {
          return [[{ id: 1, name: 'System Admin', phone: '+584127307933', role: 'admin' }]];
        }
        if (sql.includes('FROM whatsapp_external_contacts')) {
          return [[]];
        }
        return [[]];
      },
    };

    const result = await resolveRecipientsForEvent(mockPool, 'PATIO_COMPATIBILIDAD');
    expect(result.allowed).toBe(true);
    expect(result.recipients.map((r) => r.phone)).toEqual(['+584127307933']);
  });

  it('routes ENTREGA_PROGRAMADA to admins with phone, selected operators and configured external contacts without duplicates', async () => {
    const mockPool: any = {
      query: async (sql: string) => {
        if (sql.includes('SELECT * FROM whatsapp_notification_settings WHERE channel_key = ?')) {
          return [[{
            channel_key: 'ENTREGA_PROGRAMADA',
            channel_name: 'Aviso de entrega programada',
            is_enabled: 1,
            target_type: 'configurable_multicast',
            superadmin_enabled: 1,
            operator_ids: '[3]',
            external_contact_ids: '[9]',
          }]];
        }
        if (sql.includes("FROM users WHERE role = 'admin'")) {
          return [[
            { id: 1, name: 'System Admin', phone: '+584127307933', role: 'admin' },
            { id: 2, name: 'Admin Sin Telefono', phone: '', role: 'admin' },
          ]];
        }
        if (sql.includes('FROM users WHERE id IN (?)')) {
          return [[{ id: 3, name: 'Alejandro Palacios', phone: '+19146441995', role: 'operador' }]];
        }
        if (sql.includes('FROM whatsapp_external_contacts')) {
          return [[
            { id: 9, name: 'Yarda NC', phone: '+19105550100', label: 'Yarda', is_active: 1, subscribed_channels: '[]' },
            { id: 10, name: 'No Configurado', phone: '+19105550101', label: 'Otro', is_active: 1, subscribed_channels: '[]' },
          ]];
        }
        return [[]];
      },
    };

    const result = await resolveRecipientsForEvent(mockPool, 'ENTREGA_PROGRAMADA');
    expect(result.allowed).toBe(true);
    const phones = result.recipients.map((r) => r.phone);
    expect(phones).toEqual(expect.arrayContaining(['+584127307933', '+19146441995', '+19105550100']));
    expect(phones).not.toContain('+19105550101');
    expect(result.recipients.length).toBe(3);
  });

  it('skips ENTREGA_PROGRAMADA without hardcoded phone fallback when no configured recipients have a phone', async () => {
    const mockPool: any = {
      query: async (sql: string) => {
        if (sql.includes('SELECT * FROM whatsapp_notification_settings WHERE channel_key = ?')) {
          return [[{
            channel_key: 'ENTREGA_PROGRAMADA',
            channel_name: 'Aviso de entrega programada',
            is_enabled: 1,
            target_type: 'configurable_multicast',
            superadmin_enabled: 0,
            operator_ids: '[]',
            external_contact_ids: '[9]',
          }]];
        }
        if (sql.includes('FROM whatsapp_external_contacts')) {
          return [[{ id: 9, name: 'Yarda sin telefono', phone: null, label: 'Yarda', is_active: 1, subscribed_channels: '[]' }]];
        }
        return [[]];
      },
    };

    const result = await resolveRecipientsForEvent(mockPool, 'ENTREGA_PROGRAMADA');
    expect(result.allowed).toBe(false);
    expect(result.recipients).toEqual([]);
    expect(result.skippedReason).toContain('Sin destinatarios configurados');
  });
});

describe('ensureNotificationTables', () => {
  it('widens trigger_notes when needed without seeding channel rows during migration', async () => {
    const calls: string[] = [];
    const mockPool: any = {
      query: async (sql: string) => {
        calls.push(sql);
        if (sql.includes('information_schema.COLUMNS')) return [[{ DATA_TYPE: 'varchar' }], []];
        if (sql.includes('UPDATE users')) return [{ affectedRows: 0 }, []];
        return [{}, []];
      },
    };

    await ensureNotificationTables(mockPool);

    expect(calls.some((sql) => sql.includes('ALTER TABLE whatsapp_notification_settings MODIFY COLUMN trigger_notes TEXT NULL'))).toBe(true);
    expect(calls.some((sql) => sql.includes('INSERT INTO whatsapp_notification_settings'))).toBe(false);
  });

  it('does not alter trigger_notes when the column is already text', async () => {
    const calls: string[] = [];
    const mockPool: any = {
      query: async (sql: string) => {
        calls.push(sql);
        if (sql.includes('information_schema.COLUMNS')) return [[{ DATA_TYPE: 'text' }], []];
        if (sql.includes('UPDATE users')) return [{ affectedRows: 0 }, []];
        return [{}, []];
      },
    };

    await ensureNotificationTables(mockPool);

    expect(calls.some((sql) => sql.includes('ALTER TABLE whatsapp_notification_settings'))).toBe(false);
  });
});
