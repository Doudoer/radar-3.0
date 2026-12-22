-- Migration 054: permite notas operativas completas en canales de notificación.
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

ALTER TABLE whatsapp_notification_settings MODIFY COLUMN trigger_notes TEXT NULL;
