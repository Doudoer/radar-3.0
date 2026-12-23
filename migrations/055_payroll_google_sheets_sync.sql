CREATE TABLE IF NOT EXISTS payroll_manual_entries (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  external_id VARCHAR(120) NULL,
  entry_type ENUM('advance', 'pending_owed', 'payment') NOT NULL DEFAULT 'advance',
  amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  applied_amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  entry_date DATE NOT NULL,
  notes VARCHAR(500) NULL,
  source ENUM('google_sheets', 'radar') NOT NULL DEFAULT 'google_sheets',
  status ENUM('pending', 'partial', 'applied', 'cancelled') NOT NULL DEFAULT 'pending',
  applied_settlement_id BIGINT UNSIGNED NULL,
  applied_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_payroll_manual_external (external_id),
  INDEX idx_payroll_manual_user_status (user_id, status, entry_date),
  INDEX idx_payroll_manual_settlement (applied_settlement_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE payroll_settlements ADD COLUMN IF NOT EXISTS exchange_fee_rate DECIMAL(6, 4) NOT NULL DEFAULT 0.0500 AFTER net_payout;
ALTER TABLE payroll_settlements ADD COLUMN IF NOT EXISTS exchange_fee DECIMAL(10, 2) NOT NULL DEFAULT 0.00 AFTER exchange_fee_rate;
ALTER TABLE payroll_settlements ADD COLUMN IF NOT EXISTS net_after_exchange DECIMAL(10, 2) NOT NULL DEFAULT 0.00 AFTER exchange_fee;
ALTER TABLE payroll_settlements ADD COLUMN IF NOT EXISTS advances_applied DECIMAL(10, 2) NOT NULL DEFAULT 0.00 AFTER net_after_exchange;
ALTER TABLE payroll_settlements ADD COLUMN IF NOT EXISTS pending_credit_applied DECIMAL(10, 2) NOT NULL DEFAULT 0.00 AFTER advances_applied;
ALTER TABLE payroll_settlements ADD COLUMN IF NOT EXISTS final_payout DECIMAL(10, 2) NOT NULL DEFAULT 0.00 AFTER pending_credit_applied;
