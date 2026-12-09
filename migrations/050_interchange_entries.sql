-- Migration 050: Curaduría manual de interchange por orden vendida (solo admin).
-- Se guarda aparte de orders.yard_compatibility para no mezclar operación de patio
-- con el catálogo curado que el administrador construye consultando Car-Part.
CREATE TABLE IF NOT EXISTS interchange_entries (
  order_id INT UNSIGNED NOT NULL,
  compatible_vehicles JSON NULL,
  created_by INT NULL,
  updated_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (order_id),
  KEY idx_interchange_entries_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
