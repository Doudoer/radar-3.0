CREATE TABLE IF NOT EXISTS print_jobs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  order_id INT NULL,
  pieza VARCHAR(150) NOT NULL,
  vin VARCHAR(50) NULL,
  ubicacion VARCHAR(50) NULL,
  qr_data TEXT NULL,
  status ENUM('pending', 'printing', 'printed', 'error') NOT NULL DEFAULT 'pending',
  error_msg TEXT NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  printed_at TIMESTAMP NULL DEFAULT NULL,
  INDEX print_jobs_status_created (status, created_at, id),
  INDEX print_jobs_order (order_id),
  INDEX print_jobs_created_by (created_by)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
