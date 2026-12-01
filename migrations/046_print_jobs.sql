CREATE TABLE IF NOT EXISTS print_jobs (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_id INT UNSIGNED NULL,
  pieza VARCHAR(150) NOT NULL,
  vin VARCHAR(50) NULL,
  ubicacion VARCHAR(50) NULL,
  qr_data TEXT NULL,
  status ENUM('pending', 'printing', 'printed', 'error') NOT NULL DEFAULT 'pending',
  error_msg TEXT NULL,
  created_by INT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  printed_at TIMESTAMP NULL DEFAULT NULL,
  INDEX print_jobs_status_created (status, created_at, id),
  INDEX print_jobs_order (order_id),
  INDEX print_jobs_created_by (created_by),
  CONSTRAINT print_jobs_order_fk FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE SET NULL,
  CONSTRAINT print_jobs_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
