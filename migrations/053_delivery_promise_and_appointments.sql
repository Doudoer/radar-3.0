-- Migración 053: fecha prometida de entrega (días hábiles lunes-sábado, Carolina del Norte),
-- calendario laboral editable y cita programada con fecha y hora local confirmadas.
-- No se edita ninguna migración aplicada. scheduled_pickup_at se conserva por compatibilidad.

ALTER TABLE orders ADD COLUMN IF NOT EXISTS promised_delivery_from DATE NULL AFTER scheduled_pickup_at;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS promised_delivery_date DATE NULL AFTER promised_delivery_from;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS promised_delivery_source VARCHAR(20) NULL AFTER promised_delivery_date;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS promised_delivery_updated_at DATETIME NULL AFTER promised_delivery_source;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS promised_delivery_updated_by INT NULL AFTER promised_delivery_updated_at;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS promised_delivery_note VARCHAR(500) NULL AFTER promised_delivery_updated_by;

ALTER TABLE orders ADD COLUMN IF NOT EXISTS scheduled_pickup_date DATE NULL AFTER promised_delivery_note;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS scheduled_pickup_time TIME NULL AFTER scheduled_pickup_date;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS appointment_status VARCHAR(30) NOT NULL DEFAULT 'unscheduled' AFTER scheduled_pickup_time;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS appointment_confirmed_at DATETIME NULL AFTER appointment_status;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS appointment_confirmed_by INT NULL AFTER appointment_confirmed_at;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS appointment_change_reason VARCHAR(500) NULL AFTER appointment_confirmed_by;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS appointment_reminder_status VARCHAR(20) NULL AFTER appointment_change_reason;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS appointment_reminder_sent_at DATETIME NULL AFTER appointment_reminder_status;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS appointment_reminder_last_error VARCHAR(500) NULL AFTER appointment_reminder_sent_at;

CREATE INDEX IF NOT EXISTS idx_orders_appointment_date ON orders (scheduled_pickup_date, appointment_status);
CREATE INDEX IF NOT EXISTS idx_orders_promised_delivery ON orders (promised_delivery_date, status);

CREATE TABLE IF NOT EXISTS business_holidays (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  holiday_date DATE NOT NULL,
  location VARCHAR(40) NOT NULL DEFAULT 'NC',
  name VARCHAR(160) NOT NULL,
  notes VARCHAR(255) NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_business_holiday (holiday_date, location),
  INDEX idx_business_holiday_date (holiday_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS order_schedule_history (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT UNSIGNED NOT NULL,
  kind VARCHAR(30) NOT NULL,
  previous_from DATE NULL,
  previous_date DATE NULL,
  previous_time TIME NULL,
  new_from DATE NULL,
  new_date DATE NULL,
  new_time TIME NULL,
  modality VARCHAR(30) NULL,
  reason VARCHAR(500) NULL,
  source VARCHAR(20) NULL,
  actor_id INT NULL,
  actor_name VARCHAR(160) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_order_schedule_history (order_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
