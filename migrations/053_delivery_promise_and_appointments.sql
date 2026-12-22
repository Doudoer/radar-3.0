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

ALTER TABLE orders ADD INDEX IF NOT EXISTS idx_orders_appointment_date (scheduled_pickup_date, appointment_status);
ALTER TABLE orders ADD INDEX IF NOT EXISTS idx_orders_promised_delivery (promised_delivery_date, status);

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

INSERT IGNORE INTO business_holidays (holiday_date, location, name, notes) VALUES
('2026-01-01', 'NC', 'Año Nuevo', 'Feriado federal'),
('2026-01-19', 'NC', 'Día de Martin Luther King Jr.', 'Feriado federal y estatal'),
('2026-02-16', 'NC', 'Día de los Presidentes', 'Feriado federal'),
('2026-04-03', 'NC', 'Viernes Santo', 'Feriado estatal de Carolina del Norte'),
('2026-05-25', 'NC', 'Día de los Caídos', 'Feriado federal y estatal'),
('2026-06-19', 'NC', 'Juneteenth', 'Feriado federal'),
('2026-07-03', 'NC', 'Día de la Independencia (observado)', 'Feriado federal observado'),
('2026-09-07', 'NC', 'Día del Trabajo', 'Feriado federal y estatal'),
('2026-10-12', 'NC', 'Día de Colón', 'Feriado estatal de Carolina del Norte'),
('2026-11-11', 'NC', 'Día de los Veteranos', 'Feriado federal y estatal'),
('2026-11-26', 'NC', 'Acción de Gracias', 'Feriado federal y estatal'),
('2026-11-27', 'NC', 'Día después de Acción de Gracias', 'Feriado estatal de Carolina del Norte'),
('2026-12-24', 'NC', 'Nochebuena', 'Feriado estatal de Carolina del Norte'),
('2026-12-25', 'NC', 'Navidad', 'Feriado federal y estatal'),
('2027-01-01', 'NC', 'Año Nuevo', 'Feriado federal y estatal'),
('2027-01-18', 'NC', 'Día de Martin Luther King Jr.', 'Feriado federal y estatal'),
('2027-02-15', 'NC', 'Día de los Presidentes', 'Feriado federal'),
('2027-03-26', 'NC', 'Viernes Santo', 'Feriado estatal de Carolina del Norte'),
('2027-05-31', 'NC', 'Día de los Caídos', 'Feriado federal y estatal'),
('2027-06-18', 'NC', 'Juneteenth (observado)', 'Feriado federal observado'),
('2027-07-05', 'NC', 'Día de la Independencia (observado)', 'Feriado federal observado'),
('2027-09-06', 'NC', 'Día del Trabajo', 'Feriado federal y estatal'),
('2027-10-11', 'NC', 'Día de Colón', 'Feriado estatal de Carolina del Norte'),
('2027-11-11', 'NC', 'Día de los Veteranos', 'Feriado federal y estatal'),
('2027-11-25', 'NC', 'Acción de Gracias', 'Feriado federal y estatal'),
('2027-11-26', 'NC', 'Día después de Acción de Gracias', 'Feriado estatal de Carolina del Norte'),
('2027-12-24', 'NC', 'Nochebuena', 'Feriado estatal de Carolina del Norte'),
('2027-12-25', 'NC', 'Navidad', 'Feriado federal y estatal');
