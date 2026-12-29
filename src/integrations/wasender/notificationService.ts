import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { WasenderClient, formatWasenderPhone } from './client';
import { deliver, DeliveryPayload } from '../../server/outbox';
import { runScheduledJob } from '../../server/scheduledJobs';
import {
  NotificationChannelConfig,
  NotificationChannelKey,
  ExternalContact,
  OperatorContact,
  NotificationConfigResponse,
  DEFAULT_NOTIFICATION_CHANNELS,
} from './notificationTypes';
import {
  ListaReclamosTemplateData,
  PendingClaimItem,
  formatListaReclamosMessage,
} from './notificationTemplates';

/** Keeps logs free of personal data: channel + masked phone only. */
const maskPhoneForLog = (phone: string): string => {
  const digits = phone.replace(/\D/g, '');
  return `***${digits.slice(-4)}`;
};

/**
 * Ensures MySQL tables for WhatsApp notification routing exist and widens trigger notes when needed.
 */
export async function ensureNotificationTables(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_notification_settings (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      channel_key VARCHAR(60) NOT NULL UNIQUE,
      channel_name VARCHAR(120) NOT NULL,
      category VARCHAR(80) NOT NULL,
      description TEXT NULL,
      is_enabled TINYINT(1) NOT NULL DEFAULT 1,
      target_type VARCHAR(40) NOT NULL DEFAULT 'configurable_multicast',
      superadmin_enabled TINYINT(1) NOT NULL DEFAULT 1,
      operator_ids JSON NULL,
      external_contact_ids JSON NULL,
      trigger_notes TEXT NULL,
      badge_label VARCHAR(80) NULL,
      icon VARCHAR(50) NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_external_contacts (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      phone VARCHAR(50) NOT NULL,
      label VARCHAR(100) NULL,
      notes TEXT NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      subscribed_channels JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  const [triggerNoteColumns] = await pool.query<RowDataPacket[]>(
    `SELECT DATA_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'whatsapp_notification_settings' AND COLUMN_NAME = 'trigger_notes'
     LIMIT 1`,
  );
  const triggerNotesType = String(triggerNoteColumns[0]?.DATA_TYPE || '').toLowerCase();
  if (triggerNotesType && !triggerNotesType.endsWith('text')) {
    await pool.query('ALTER TABLE whatsapp_notification_settings MODIFY COLUMN trigger_notes TEXT NULL');
  }

  // Ensure primary admin user has the official Super Admin phone configured if null or empty
  try {
    await pool.query(
      "UPDATE users SET phone = '+584127307933' WHERE (id = 1 OR role = 'admin') AND (phone IS NULL OR TRIM(phone) = '') LIMIT 1"
    );
  } catch {
    // Non-blocking in case users table schema is during initial migration
  }
}

/**
 * Inserts any missing default channels. DDL-free and idempotent so it can run
 * on every server start even if the migration step never runs.
 */
export async function seedMissingNotificationChannels(pool: Pool): Promise<void> {
  for (const def of DEFAULT_NOTIFICATION_CHANNELS) {
    await pool.query(
      `INSERT INTO whatsapp_notification_settings
        (channel_key, channel_name, category, description, is_enabled, target_type, superadmin_enabled, operator_ids, external_contact_ids, trigger_notes, badge_label, icon)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM DUAL
       WHERE NOT EXISTS (SELECT 1 FROM whatsapp_notification_settings WHERE channel_key = ?)`,
      [
        def.key,
        def.name,
        def.category,
        def.description,
        def.isEnabled ? 1 : 0,
        def.targetType,
        def.superadminEnabled ? 1 : 0,
        JSON.stringify(def.operatorIds),
        JSON.stringify(def.externalContactIds),
        def.triggerNotes,
        def.badgeLabel,
        def.icon,
        def.key,
      ]
    );
  }
}

/**
 * Fetches the full notification configuration: channels, registered operators, external contacts, and sandbox status.
 */
export async function getNotificationConfig(
  pool: Pool,
  wasender: WasenderClient
): Promise<NotificationConfigResponse> {
  // 1. Fetch channels from DB
  const [channelRows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM whatsapp_notification_settings ORDER BY id ASC'
  );

  const channels: NotificationChannelConfig[] = channelRows.map((row) => {
    let operatorIds: number[] = [];
    let externalContactIds: number[] = [];
    try {
      operatorIds = typeof row.operator_ids === 'string' ? JSON.parse(row.operator_ids) : row.operator_ids || [];
    } catch {
      operatorIds = [];
    }
    try {
      externalContactIds =
        typeof row.external_contact_ids === 'string'
          ? JSON.parse(row.external_contact_ids)
          : row.external_contact_ids || [];
    } catch {
      externalContactIds = [];
    }

    return {
      key: row.channel_key as NotificationChannelKey,
      name: row.channel_name,
      category: row.category,
      description: row.description || '',
      targetType: row.target_type,
      isEnabled: Boolean(row.is_enabled),
      superadminEnabled: Boolean(row.superadmin_enabled),
      operatorIds: Array.isArray(operatorIds) ? operatorIds : [],
      externalContactIds: Array.isArray(externalContactIds) ? externalContactIds : [],
      triggerNotes: row.trigger_notes || '',
      badgeLabel: row.badge_label || '',
      icon: row.icon || 'notifications',
    };
  });

  // 2. Fetch operators / users with their phones
  const [userRows] = await pool.query<RowDataPacket[]>(
    'SELECT id, name, email, phone, role, avatar_url FROM users ORDER BY name ASC'
  );

  const operators: OperatorContact[] = userRows.map((u) => ({
    id: Number(u.id),
    name: String(u.name || 'Usuario'),
    email: String(u.email || ''),
    phone: u.phone ? String(u.phone) : null,
    role: String(u.role || 'operator'),
    avatarUrl: u.avatar_url ? String(u.avatar_url) : null,
  }));

  // 3. Fetch external contacts
  const [contactRows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM whatsapp_external_contacts ORDER BY name ASC'
  );

  const externalContacts: ExternalContact[] = contactRows.map((c) => {
    let subscribedChannels: NotificationChannelKey[] = [];
    try {
      subscribedChannels =
        typeof c.subscribed_channels === 'string'
          ? JSON.parse(c.subscribed_channels)
          : c.subscribed_channels || [];
    } catch {
      subscribedChannels = [];
    }

    return {
      id: Number(c.id),
      name: String(c.name),
      phone: String(c.phone),
      label: c.label ? String(c.label) : undefined,
      notes: c.notes ? String(c.notes) : undefined,
      isActive: Boolean(c.is_active),
      subscribedChannels: Array.isArray(subscribedChannels) ? subscribedChannels : [],
      createdAt: c.created_at ? String(c.created_at) : undefined,
      updatedAt: c.updated_at ? String(c.updated_at) : undefined,
    };
  });

  return {
    channels,
    operators,
    externalContacts,
    sandboxInfo: {
      isTestMode: wasender.isTestMode,
      designatedTestPhone: wasender.designatedTestPhone,
      sessionName: 'Douglas Movistar',
      connectedPhone: '+584145380654',
      accountName: 'Control Rodriguez Salvage Yard',
    },
  };
}

/**
 * Saves channel configurations.
 */
export async function updateNotificationChannels(
  pool: Pool,
  channels: NotificationChannelConfig[]
): Promise<void> {

  for (const ch of channels) {
    const isBackupChannel = ch.key === 'RESPALDO_AUTOMATICO';
    await pool.query(
      `UPDATE whatsapp_notification_settings
       SET is_enabled = ?,
           superadmin_enabled = ?,
           operator_ids = ?,
           external_contact_ids = ?
       WHERE channel_key = ?`,
      [
        ch.isEnabled ? 1 : 0,
        isBackupChannel ? 1 : (ch.superadminEnabled ? 1 : 0),
        JSON.stringify(isBackupChannel ? [] : (ch.operatorIds || [])),
        JSON.stringify(isBackupChannel ? [] : (ch.externalContactIds || [])),
        ch.key,
      ]
    );
  }
}

/**
 * External contacts CRUD
 */
export async function createExternalContact(
  pool: Pool,
  contact: Omit<ExternalContact, 'id' | 'createdAt' | 'updatedAt'>
): Promise<ExternalContact> {

  const [result] = await pool.query<ResultSetHeader>(
    `INSERT INTO whatsapp_external_contacts (name, phone, label, notes, is_active, subscribed_channels)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      contact.name,
      contact.phone,
      contact.label || null,
      contact.notes || null,
      contact.isActive !== false ? 1 : 0,
      JSON.stringify(contact.subscribedChannels || []),
    ]
  );

  return {
    ...contact,
    id: result.insertId,
  };
}

export async function updateExternalContact(
  pool: Pool,
  id: number,
  contact: Partial<ExternalContact>
): Promise<void> {

  const fields: string[] = [];
  const values: any[] = [];

  if (contact.name !== undefined) {
    fields.push('name = ?');
    values.push(contact.name);
  }
  if (contact.phone !== undefined) {
    fields.push('phone = ?');
    values.push(contact.phone);
  }
  if (contact.label !== undefined) {
    fields.push('label = ?');
    values.push(contact.label);
  }
  if (contact.notes !== undefined) {
    fields.push('notes = ?');
    values.push(contact.notes);
  }
  if (contact.isActive !== undefined) {
    fields.push('is_active = ?');
    values.push(contact.isActive ? 1 : 0);
  }
  if (contact.subscribedChannels !== undefined) {
    fields.push('subscribed_channels = ?');
    values.push(JSON.stringify(contact.subscribedChannels));
  }

  if (fields.length > 0) {
    values.push(id);
    await pool.query(`UPDATE whatsapp_external_contacts SET ${fields.join(', ')} WHERE id = ?`, values);
  }
}

export async function deleteExternalContact(pool: Pool, id: number): Promise<void> {
  await pool.query('DELETE FROM whatsapp_external_contacts WHERE id = ?', [id]);
}

export interface ResolvedRecipient {
  phone: string;
  name: string;
  roleOrLabel: string;
  source: 'superadmin' | 'creator_operator' | 'assigned_operator' | 'external_contact';
}

export interface ResolveRecipientsResult {
  allowed: boolean;
  channelKey: NotificationChannelKey;
  channelName: string;
  recipients: ResolvedRecipient[];
  skippedReason?: string;
}

/**
 * Resolves the phone numbers that must receive a notification based on the channel key and context.
 */
export async function resolveRecipientsForEvent(
  pool: Pool,
  eventKey: NotificationChannelKey,
  context: {
    creatorUserId?: number;
    creatorPhone?: string;
    creatorName?: string;
    orderStatus?: string;
  } = {}
): Promise<ResolveRecipientsResult> {

  // Fetch channel rule
  const [channelRows] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM whatsapp_notification_settings WHERE channel_key = ?',
    [eventKey]
  );

  if (channelRows.length === 0) {
    return {
      allowed: false,
      channelKey: eventKey,
      channelName: eventKey,
      recipients: [],
      skippedReason: `Canal ${eventKey} no encontrado en la configuración`,
    };
  }

  const channel = channelRows[0];
  if (!channel.is_enabled) {
    return {
      allowed: false,
      channelKey: eventKey,
      channelName: channel.channel_name,
      recipients: [],
      skippedReason: `El canal "${channel.channel_name}" se encuentra desactivado globalmente`,
    };
  }

  const recipients: ResolvedRecipient[] = [];
  const addedPhones = new Set<string>();

  const addRecipient = (phone: string | null | undefined, name: string, roleOrLabel: string, source: ResolvedRecipient['source']) => {
    if (!phone) return;
    const normalized = formatWasenderPhone(phone);
    if (!addedPhones.has(normalized)) {
      addedPhones.add(normalized);
      recipients.push({ phone: normalized, name, roleOrLabel, source });
    }
  };

  const addSuperadmins = async () => {
    const [admins] = await pool.query<RowDataPacket[]>(
      "SELECT id, name, phone FROM users WHERE role = 'admin' AND deleted_at IS NULL ORDER BY (id = 1) DESC, id ASC"
    );
    let addedCount = 0;
    for (const a of admins) {
      if (a.phone && String(a.phone).trim()) {
        addRecipient(a.phone, a.name, 'Super Admin', 'superadmin');
        addedCount++;
      }
    }
    // Fallback: If Super Admin notifications are enabled but no admin has a phone in users,
    // fallback to the official Super Admin phone (+584127307933) so vital alerts are never skipped.
    if (addedCount === 0) {
      const fallbackName = admins[0]?.name || 'Super Admin';
      addRecipient('+584127307933', fallbackName, 'Super Admin', 'superadmin');
    }
  };

  // 0. AVISO DE ENTREGA PROGRAMADA (8:00 a. m. hora de Carolina del Norte)
  // Destinatarios configurados explícitamente: administradores activos con teléfono,
  // operadores seleccionados y contactos externos (por ejemplo, el contacto de yarda).
  // No usa teléfonos fijos de respaldo: si no hay destinatarios con teléfono, se omite y se informa.
  if (eventKey === 'ENTREGA_PROGRAMADA') {
    const superadminFlag = channel.superadmin_enabled === true || Number(channel.superadmin_enabled) === 1;
    if (superadminFlag) {
      const [admins] = await pool.query<RowDataPacket[]>(
        "SELECT id, name, phone FROM users WHERE role = 'admin' AND deleted_at IS NULL AND phone IS NOT NULL AND TRIM(phone) <> '' ORDER BY (id = 1) DESC, id ASC"
      );
      for (const admin of admins) {
        if (admin.phone && String(admin.phone).trim()) {
          addRecipient(admin.phone, admin.name, 'Super Admin', 'superadmin');
        } else {
          console.warn('[Wasender] Canal ENTREGA_PROGRAMADA: administrador configurado sin teléfono; se omite.');
        }
      }
    }

    let configuredOperatorIds: number[] = [];
    try {
      configuredOperatorIds = Array.isArray(channel.operator_ids)
        ? channel.operator_ids
        : JSON.parse(channel.operator_ids || '[]');
    } catch {
      configuredOperatorIds = [];
    }
    configuredOperatorIds = configuredOperatorIds.map(Number).filter((id) => Number.isFinite(id) && id > 0);
    if (configuredOperatorIds.length > 0) {
      const [ops] = await pool.query<RowDataPacket[]>(
        'SELECT id, name, phone FROM users WHERE id IN (?) AND deleted_at IS NULL',
        [configuredOperatorIds]
      );
      for (const op of ops) {
        if (op.phone && String(op.phone).trim()) {
          addRecipient(op.phone, op.name, 'Operador Asignado', 'assigned_operator');
        } else {
          console.warn('[Wasender] Canal ENTREGA_PROGRAMADA: operador configurado sin teléfono; se omite.');
        }
      }
    }

    let configuredContactIds: number[] = [];
    try {
      configuredContactIds = Array.isArray(channel.external_contact_ids)
        ? channel.external_contact_ids
        : JSON.parse(channel.external_contact_ids || '[]');
    } catch {
      configuredContactIds = [];
    }
    configuredContactIds = configuredContactIds.map(Number).filter((id) => Number.isFinite(id) && id > 0);

    const [contacts] = await pool.query<RowDataPacket[]>(
      'SELECT * FROM whatsapp_external_contacts WHERE is_active = 1'
    );
    for (const c of contacts) {
      let subs: string[] = [];
      try {
        subs = typeof c.subscribed_channels === 'string' ? JSON.parse(c.subscribed_channels) : c.subscribed_channels || [];
      } catch {
        subs = [];
      }
      const isConfigured = configuredContactIds.includes(Number(c.id)) || (Array.isArray(subs) && subs.includes(eventKey));
      if (!isConfigured) continue;
      if (c.phone && String(c.phone).trim()) {
        addRecipient(c.phone, c.name, c.label || 'Contacto Externo', 'external_contact');
      } else {
        console.warn('[Wasender] Canal ENTREGA_PROGRAMADA: contacto externo configurado sin teléfono; se omite.');
      }
    }

    return {
      allowed: recipients.length > 0,
      channelKey: eventKey,
      channelName: channel.channel_name,
      recipients,
      skippedReason: recipients.length === 0
        ? 'Sin destinatarios configurados para el aviso de entrega programada.'
        : undefined,
    };
  }

  // 0. EXCLUSIVIDAD ABSOLUTA: RESPALDO_AUTOMATICO
  // Por estrictas políticas de seguridad e integridad del archivo SQL,
  // la copia de respaldo de la base de datos se envía ÚNICA Y EXCLUSIVAMENTE
  // al número del Super Administrador (+584127307933). Jamás a otros administradores ni operadores.
  if (eventKey === 'RESPALDO_AUTOMATICO') {
    const [superadmins] = await pool.query<RowDataPacket[]>(
      "SELECT id, name, phone FROM users WHERE role = 'admin' AND (id = 1 OR phone LIKE '%4127307933%') ORDER BY (id = 1) DESC, (phone LIKE '%4127307933%') DESC LIMIT 1"
    );
    const targetAdmin = superadmins[0];
    const targetPhone = targetAdmin?.phone || '+584127307933';
    addRecipient(targetPhone, targetAdmin?.name || 'Super Admin', 'Super Admin (Exclusivo)', 'superadmin');

    return {
      allowed: recipients.length > 0,
      channelKey: eventKey,
      channelName: channel.channel_name,
      recipients,
      skippedReason: recipients.length === 0 ? 'No se pudo resolver el número del Super Administrador (+584127307933)' : undefined,
    };
  }

  // 1. SUPERADMIN ONLY CHANNELS (SOLICITUD_REEMBOLSO, ORDEN_CANCELADA, BUSQUEDA_SUBASTAS, ALERTA_SEGURIDAD)
  if (channel.target_type === 'superadmin_only') {
    if (channel.superadmin_enabled !== false) {
      await addSuperadmins();
    }

    // Also notify operators manually designated by the administrator
    let operatorIds: number[] = [];
    try {
      operatorIds = Array.isArray(channel.operator_ids)
        ? channel.operator_ids
        : JSON.parse(channel.operator_ids || '[]');
    } catch {
      operatorIds = [];
    }
    if (operatorIds.length > 0) {
      const [ops] = await pool.query<RowDataPacket[]>(
        'SELECT id, name, phone, role FROM users WHERE id IN (?)',
        [operatorIds]
      );
      for (const op of ops) {
        if (op.phone) addRecipient(op.phone, op.name, 'Operador Asignado', 'assigned_operator');
      }
    }

    // Also notify external contacts manually designated
    let contactIds: number[] = [];
    try {
      contactIds = Array.isArray(channel.external_contact_ids)
        ? channel.external_contact_ids
        : JSON.parse(channel.external_contact_ids || '[]');
    } catch {
      contactIds = [];
    }
    if (contactIds.length > 0) {
      const [contacts] = await pool.query<RowDataPacket[]>(
        'SELECT id, name, phone, label FROM whatsapp_external_contacts WHERE id IN (?) AND is_active = 1',
        [contactIds]
      );
      for (const c of contacts) {
        if (c.phone) addRecipient(c.phone, c.name, c.label || 'Contacto Externo', 'external_contact');
      }
    }

    return {
      allowed: recipients.length > 0,
      channelKey: eventKey,
      channelName: channel.channel_name,
      recipients,
      skippedReason: recipients.length === 0 ? 'No hay destinatarios con teléfono registrado' : undefined,
    };
  }

  // 2. CREATOR DYNAMIC RULE (CAMBIO_ESTATUS)
  if (channel.target_type === 'creator_dynamic') {
    // Check specific status condition: ONLY "Listo para Retiro" or "Listo para Envio" / "Listo para Despacho"
    const st = (context.orderStatus || '').toLowerCase().trim();
    const isReadyForPickupOrDelivery =
      st.includes('retiro') ||
      st.includes('envio') ||
      st.includes('envío') ||
      st.includes('despacho') ||
      st === 'listo para retiro' ||
      st === 'listo para despacho' ||
      st === 'listo para envio' ||
      st === 'listo_retiro' ||
      st === 'listo_despacho' ||
      st === 'listo_envio';

    if (!isReadyForPickupOrDelivery) {
      return {
        allowed: false,
        channelKey: eventKey,
        channelName: channel.channel_name,
        recipients: [],
        skippedReason: `Regla no aplica: El estatus "${context.orderStatus || 'N/A'}" no corresponde a "Listo para Retiro" ni "Listo para Despacho".`,
      };
    }

    // Lookup creator user phone
    let foundPhone: string | null = null;
    let foundName: string = context.creatorName || 'Operador Creador';

    if (context.creatorUserId) {
      const [creatorRows] = await pool.query<RowDataPacket[]>(
        'SELECT name, phone FROM users WHERE id = ?',
        [context.creatorUserId]
      );
      if (creatorRows.length > 0) {
        if (creatorRows[0].name) foundName = creatorRows[0].name;
        if (creatorRows[0].phone) foundPhone = creatorRows[0].phone;
      }
    }

    if (!foundPhone && context.creatorPhone) {
      foundPhone = context.creatorPhone;
    }

    if (foundPhone) {
      addRecipient(foundPhone, foundName, 'Operador Creador / Asesor', 'creator_operator');
    }

    // Also notify Super Admin if enabled in config
    if (channel.superadmin_enabled) {
      await addSuperadmins();
    }

    // Also notify extra configured operators
    let operatorIds: number[] = [];
    try {
      operatorIds = Array.isArray(channel.operator_ids)
        ? channel.operator_ids
        : JSON.parse(channel.operator_ids || '[]');
    } catch {
      operatorIds = [];
    }
    if (operatorIds.length > 0) {
      const [ops] = await pool.query<RowDataPacket[]>(
        'SELECT id, name, phone FROM users WHERE id IN (?) AND deleted_at IS NULL',
        [operatorIds]
      );
      for (const op of ops) {
        if (op.phone) addRecipient(op.phone, op.name, 'Operador Asignado', 'assigned_operator');
      }
    }

    // Also notify extra configured external contacts
    let contactIds: number[] = [];
    try {
      contactIds = Array.isArray(channel.external_contact_ids)
        ? channel.external_contact_ids
        : JSON.parse(channel.external_contact_ids || '[]');
    } catch {
      contactIds = [];
    }
    if (contactIds.length > 0) {
      const [contacts] = await pool.query<RowDataPacket[]>(
        'SELECT id, name, phone, label FROM whatsapp_external_contacts WHERE id IN (?) AND is_active = 1',
        [contactIds]
      );
      for (const c of contacts) {
        if (c.phone) addRecipient(c.phone, c.name, c.label || 'Contacto Externo', 'external_contact');
      }
    }

    return {
      allowed: recipients.length > 0,
      channelKey: eventKey,
      channelName: channel.channel_name,
      recipients,
      skippedReason:
        recipients.length === 0
          ? 'El operador creador de la orden no tiene un número telefónico registrado en su perfil.'
          : undefined,
    };
  }

  // 3. CONFIGURABLE MULTICAST (NUEVA_VENTA, NUEVO_RECLAMO, LISTA_RECLAMOS)
  // A) Super Admin if enabled
  if (channel.superadmin_enabled) {
    await addSuperadmins();
  }

  // B) Assigned Operators
  let operatorIds: number[] = [];
  try {
    operatorIds =
      typeof channel.operator_ids === 'string'
        ? JSON.parse(channel.operator_ids)
        : channel.operator_ids || [];
  } catch {
    operatorIds = [];
  }

  if (Array.isArray(operatorIds) && operatorIds.length > 0) {
    const [ops] = await pool.query<RowDataPacket[]>(
      'SELECT id, name, phone, role FROM users WHERE id IN (?)',
      [operatorIds]
    );
    for (const op of ops) {
      if (op.phone) {
        addRecipient(op.phone, op.name, 'Operador Asignado', 'assigned_operator');
      }
    }
  }

  // C) Subscribed External Contacts
  let externalContactIds: number[] = [];
  try {
    externalContactIds =
      typeof channel.external_contact_ids === 'string'
        ? JSON.parse(channel.external_contact_ids)
        : channel.external_contact_ids || [];
  } catch {
    externalContactIds = [];
  }

  // Either explicit IDs in channel or contact has eventKey in subscribed_channels
  const [contacts] = await pool.query<RowDataPacket[]>(
    'SELECT * FROM whatsapp_external_contacts WHERE is_active = 1'
  );

  for (const c of contacts) {
    let subs: string[] = [];
    try {
      subs = typeof c.subscribed_channels === 'string' ? JSON.parse(c.subscribed_channels) : c.subscribed_channels || [];
    } catch {
      subs = [];
    }

    const isSubscribed = subs.includes(eventKey) || externalContactIds.includes(Number(c.id));
    if (isSubscribed && c.phone) {
      addRecipient(c.phone, c.name, c.label || 'Contacto Externo', 'external_contact');
    }
  }

  // D) For NUEVA_VENTA, also notify the creator / assigned advisor if registered with a valid phone
  if (eventKey === 'NUEVA_VENTA' && (context.creatorPhone || context.creatorUserId)) {
    let sellerPhone = context.creatorPhone;
    let sellerName = context.creatorName || 'Asesor Vendedor';
    if (!sellerPhone && context.creatorUserId) {
      const [uRows] = await pool.query<RowDataPacket[]>(
        'SELECT name, phone FROM users WHERE id = ? AND deleted_at IS NULL',
        [context.creatorUserId]
      );
      if (uRows[0]?.phone) {
        sellerPhone = uRows[0].phone;
        if (uRows[0].name) sellerName = uRows[0].name;
      }
    }
    if (sellerPhone) {
      addRecipient(sellerPhone, sellerName, 'Asesor Vendedor', 'creator_operator');
    }
  }

  return {
    allowed: recipients.length > 0,
    channelKey: eventKey,
    channelName: channel.channel_name,
    recipients,
    skippedReason:
      recipients.length === 0
        ? 'No hay destinatarios con número telefónico activo para este canal.'
        : undefined,
  };
}

/**
 * Dispatches a notification across all resolved recipients for a given channel.
 */
export async function queueSystemNotification(
  connection: PoolConnection,
  eventKey: NotificationChannelKey,
  messageText: string,
  context: Parameters<typeof dispatchSystemNotification>[4] = {},
) {
  await connection.execute('INSERT INTO notification_outbox (payload) VALUES (?)', [
    JSON.stringify({ kind: 'event', eventKey, messageText, context }),
  ]);
}

export async function dispatchSystemNotification(
  pool: Pool,
  wasender: WasenderClient,
  eventKey: NotificationChannelKey,
  messageText: string,
  context: {
    creatorUserId?: number;
    creatorPhone?: string;
    creatorName?: string;
    orderStatus?: string;
    mediaUrl?: string;
    mediaType?: 'image' | 'file';
    mediaFilename?: string;
    photoMediaUrls?: string[];
    outboxEventId?: number;
  } = {}
): Promise<{
  ok: boolean;
  channelKey: NotificationChannelKey;
  channelName: string;
  totalResolved: number;
  dispatchedCount: number;
  photosQueued: number;
  recipients: ResolvedRecipient[];
  skippedReason?: string;
  deliveryResults: Array<{
    phone: string;
    name: string;
    success: boolean;
    data?: any;
    error?: string;
    recipientUsed?: string;
    isTestRedirect?: boolean;
  }>;
}> {
  if (!wasender.configured) {
    return { ok:false, channelKey:eventKey, channelName:eventKey, totalResolved:0, dispatchedCount:0, photosQueued:0, recipients:[], skippedReason:'Integración deshabilitada o sin credencial', deliveryResults:[] };
  }
  const resolution = await resolveRecipientsForEvent(pool, eventKey, context);

  if (!resolution.allowed || resolution.recipients.length === 0) {
    console.log(`[Wasender Dispatch] Canal "${eventKey}" omitido. Razón: ${resolution.skippedReason || 'Sin destinatarios válidos'}`);
    return {
      ok: false,
      channelKey: eventKey,
      channelName: resolution.channelName,
      totalResolved: 0,
      dispatchedCount: 0,
      photosQueued: 0,
      recipients: [],
      skippedReason: resolution.skippedReason || 'No se encontraron destinatarios válidos',
      deliveryResults: [],
    };
  }

  console.log(`[Wasender Dispatch] Transmitiendo notificación para canal [${eventKey}] a ${resolution.recipients.length} destinatario(s):`, resolution.recipients.map((r) => maskPhoneForLog(r.phone)));

  const deliveryResults: Array<{
    phone: string;
    name: string;
    success: boolean;
    data?: any;
    error?: string;
    recipientUsed?: string;
    isTestRedirect?: boolean;
  }> = [];
  let dispatchedCount = 0;

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  for (let i = 0; i < resolution.recipients.length; i++) {
    const recipient = resolution.recipients[i];
    if (i > 0) {
      // Respect Wasender account protection policy (1 message every 5 seconds)
      await sleep(5100);
    }

    const delivery: DeliveryPayload = { to: recipient.phone, text: messageText, mediaUrl: context.mediaUrl, mediaType: context.mediaType, filename: context.mediaFilename };
    const [queued] = await pool.execute<ResultSetHeader>(
      "INSERT IGNORE INTO notification_outbox (payload,status,attempts,available_at,dedupe_key) VALUES (?,'processing',1,UTC_TIMESTAMP()+INTERVAL 5 MINUTE,?)",
      [JSON.stringify(delivery), context.outboxEventId ? `${context.outboxEventId}:${eventKey}:${recipient.phone}` : null],
    );
    if (!queued.affectedRows) continue;
    try {
      const res = await deliver(wasender, delivery);
      await pool.execute("UPDATE notification_outbox SET status='sent' WHERE id=?", [queued.insertId]);

      dispatchedCount++;
      console.log(`[Wasender Dispatch] Notificación enviada. Canal [${eventKey}] destinatario ${maskPhoneForLog(recipient.phone)}`);
      deliveryResults.push({
        phone: recipient.phone,
        name: recipient.name,
        success: true,
        data: res.data,
        recipientUsed: res.recipientUsed,
        isTestRedirect: res.isTestRedirect,
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Error desconocido al transmitir vía Wasender';
      console.error(`[Wasender Dispatch] Error enviando. Canal [${eventKey}] destinatario ${maskPhoneForLog(recipient.phone)}:`, errMsg);
      await pool.execute("UPDATE notification_outbox SET status='retry',last_error=?,available_at=UTC_TIMESTAMP()+INTERVAL 1 MINUTE WHERE id=?", [errMsg, queued.insertId]);
      deliveryResults.push({
        phone: recipient.phone,
        name: recipient.name,
        success: false,
        error: errMsg,
      });
    }
  }

  let photosQueued = 0;
  const photoMediaUrls = Array.isArray(context.photoMediaUrls)
    ? [...new Set(context.photoMediaUrls.map((url) => (typeof url === 'string' ? url.trim() : '')).filter(Boolean))]
    : [];
  if (photoMediaUrls.length > 0) {
    for (const recipient of resolution.recipients) {
      for (let index = 0; index < photoMediaUrls.length; index++) {
        const photoDelivery: DeliveryPayload = {
          to: recipient.phone,
          text: '',
          mediaUrl: photoMediaUrls[index],
          mediaType: 'image',
        };
        const dedupeKey = context.outboxEventId
          ? `${context.outboxEventId}:${eventKey}:${recipient.phone}:photo:${index + 1}`
          : null;
        const [photoRow] = await pool.execute<ResultSetHeader>(
          "INSERT IGNORE INTO notification_outbox (payload,status,attempts,dedupe_key) VALUES (?,'pending',0,?)",
          [JSON.stringify(photoDelivery), dedupeKey],
        );
        if (photoRow.affectedRows) photosQueued++;
      }
    }
  }

  return {
    ok: dispatchedCount > 0,
    channelKey: eventKey,
    channelName: resolution.channelName,
    totalResolved: resolution.recipients.length,
    dispatchedCount,
    photosQueued,
    recipients: resolution.recipients,
    deliveryResults,
  };
}

/**
 * Builds the structured data for the daily claims report from MySQL database.
 */
export async function buildDailyClaimsReportData(pool: Pool): Promise<ListaReclamosTemplateData> {
  const [rows] = await pool.query<RowDataPacket[]>(`
    SELECT cl.id AS claim_id, cl.description AS claim_reason, cl.created_at AS claim_created_at,
           o.order_code, o.year, o.brand, o.model, o.product_type, o.product_specs,
           c.first_name, c.last_name, c.phone AS customer_phone,
           (SELECT COUNT(cr.id) FROM call_register cr WHERE cr.claim_id = cl.id AND cr.deleted_at IS NULL) AS call_count
    FROM claims cl
    INNER JOIN orders o ON o.id = cl.order_id
    LEFT JOIN customers c ON c.id = o.customer_id
    WHERE cl.status IN ('Pending', 'In Process') AND cl.deleted_at IS NULL AND o.deleted_at IS NULL
    ORDER BY cl.created_at ASC
  `);

  const now = Date.now();
  const claims: PendingClaimItem[] = rows.map((r, idx) => {
    const createdAt = r.claim_created_at ? new Date(r.claim_created_at).getTime() : now;
    const daysElapsed = Math.max(0, Math.floor((now - createdAt) / (1000 * 60 * 60 * 24)));
    const fullName = [r.first_name, r.last_name].filter(Boolean).join(' ') || 'Cliente';

    return {
      index: idx + 1,
      orderCode: r.order_code || `ORD-${r.claim_id}`,
      customerName: fullName,
      customerPhone: r.customer_phone,
      vehicleYear: r.year,
      vehicleMake: r.brand,
      vehicleModel: r.model,
      mainPart: r.product_type,
      productSpecs: r.product_specs,
      claimReason: r.claim_reason,
      daysElapsed,
      callCount: Number(r.call_count || 0),
    };
  });

  const dateFormatted = new Intl.DateTimeFormat('es-VE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'America/New_York',
  }).format(new Date());

  return {
    dateFormatted,
    claims,
  };
}

/**
 * Starts a background scheduler checking every 30s to dispatch the Daily Claims Report at 08:00 AM (Eastern Time / Carolina del Norte).
 */
export function startDailyClaimsReportScheduler(pool: Pool, wasender: WasenderClient): NodeJS.Timeout {
  let lastDispatchedDate = '';

  const checkAndRun = async () => {
    try {
      const now = new Date();
      // Format in America/New_York (North Carolina / Eastern Time)
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      const parts = formatter.formatToParts(now);
      const hour = parts.find((p) => p.type === 'hour')?.value;
      const minute = parts.find((p) => p.type === 'minute')?.value;
      const year = parts.find((p) => p.type === 'year')?.value;
      const month = parts.find((p) => p.type === 'month')?.value;
      const day = parts.find((p) => p.type === 'day')?.value;

      const todayStr = `${year}-${month}-${day}`;

      if (Number(hour) >= 8 && lastDispatchedDate !== todayStr && wasender.configured) {
        await runScheduledJob(pool, `claims-report:${todayStr}`, async () => {
        console.log(`[Daily Claims Scheduler] ⏰ Ejecutando reporte diario de reclamos (08:00 AM Eastern Time)...`);
        const reportData = await buildDailyClaimsReportData(pool);
        const reportMsg = formatListaReclamosMessage(reportData);
        await pool.execute('INSERT IGNORE INTO notification_outbox (payload,dedupe_key) VALUES (?,?)', [
          JSON.stringify({ kind:'event', eventKey:'LISTA_RECLAMOS', messageText:reportMsg, context:{} }), `claims-report:${todayStr}`,
        ]);
        });
        lastDispatchedDate = todayStr;
      }
    } catch (err) {
      console.error('[Daily Claims Scheduler] Error en chequeo de reporte diario:', err);
    }
  };

  const interval = setInterval(checkAndRun, 30_000);
  return interval;
}
