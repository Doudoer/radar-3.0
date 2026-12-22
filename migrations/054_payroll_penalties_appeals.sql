-- Migration 054: Unified payroll settlements, adjustments, incremental penalties and appeal lifecycle
-- Additive only: safe for the deployment gate and existing production data.

CREATE TABLE IF NOT EXISTS payroll_settlements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  period_start DATETIME NOT NULL,
  period_end DATETIME NOT NULL,
  cutoff_at DATETIME NOT NULL,
  mode ENUM('official', 'advance') NOT NULL DEFAULT 'official',
  weekly_salary DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  payable_commissions DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  current_accrued_commissions DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  pending_yard_commissions DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  automatic_penalties DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  manual_faults DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  previous_carryover DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  adjustments_credit DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  adjustments_debit DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  adjustments_net DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  total_deductions DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  applied_deduction DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  net_commissions DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  next_carryover DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  net_payout DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  status ENUM('draft', 'finalized', 'paid', 'reversed') NOT NULL DEFAULT 'finalized',
  breakdown JSON NULL,
  closed_by INT UNSIGNED NULL,
  closed_at DATETIME NULL,
  paid_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_payroll_settlement_period (user_id, period_start, period_end, mode),
  INDEX idx_payroll_settlements_period (period_end, status),
  INDEX idx_payroll_settlements_user (user_id, period_end)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payroll_adjustments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  order_id INT UNSIGNED NULL,
  commission_id BIGINT UNSIGNED NULL,
  adjustment_type VARCHAR(32) NOT NULL,
  direction ENUM('debit', 'credit') NOT NULL,
  amount DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
  period_start DATETIME NULL,
  period_end DATETIME NULL,
  status ENUM('pending', 'applied', 'void') NOT NULL DEFAULT 'pending',
  reason VARCHAR(500) NULL,
  reference_key VARCHAR(160) NOT NULL,
  metadata JSON NULL,
  created_by INT UNSIGNED NULL,
  applied_at DATETIME NULL,
  applied_settlement_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_payroll_adjustment_ref (reference_key),
  INDEX idx_payroll_adjustments_user_status (user_id, status, period_end),
  INDEX idx_payroll_adjustments_order (order_id, adjustment_type),
  INDEX idx_payroll_adjustments_settlement (applied_settlement_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE order_penalties ADD COLUMN IF NOT EXISTS weekly_salary_snapshot DECIMAL(10, 2) NULL AFTER weekly_salary;
ALTER TABLE order_penalties ADD COLUMN IF NOT EXISTS accrued_units_total INT NOT NULL DEFAULT 0 AFTER units;
ALTER TABLE order_penalties ADD COLUMN IF NOT EXISTS billed_units_total INT NOT NULL DEFAULT 0 AFTER accrued_units_total;
ALTER TABLE order_penalties ADD COLUMN IF NOT EXISTS appeal_paused_at DATETIME NULL;
ALTER TABLE order_penalties ADD COLUMN IF NOT EXISTS appeal_resumed_at DATETIME NULL;
ALTER TABLE order_penalties ADD COLUMN IF NOT EXISTS amended_units_total INT NULL;
CREATE INDEX IF NOT EXISTS idx_order_penalties_obligation ON order_penalties (order_id, reference_key, period_end, status);
CREATE INDEX IF NOT EXISTS idx_order_penalties_source ON order_penalties (source, period_end);

ALTER TABLE penalty_appeals ADD COLUMN IF NOT EXISTS deadline_at DATETIME NULL;
ALTER TABLE penalty_appeals ADD COLUMN IF NOT EXISTS original_penalty_status VARCHAR(20) NULL;
ALTER TABLE penalty_appeals ADD COLUMN IF NOT EXISTS effective_period_end DATETIME NULL;
ALTER TABLE penalty_appeals ADD COLUMN IF NOT EXISTS resolution_action VARCHAR(32) NULL;
ALTER TABLE penalty_appeals ADD COLUMN IF NOT EXISTS credit_adjustment_id BIGINT UNSIGNED NULL;
ALTER TABLE penalty_appeals ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_penalty_appeals_deadline ON penalty_appeals (status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_penalty_appeals_credit ON penalty_appeals (credit_adjustment_id);

ALTER TABLE fault_appeals ADD COLUMN IF NOT EXISTS deadline_at DATETIME NULL;
ALTER TABLE fault_appeals ADD COLUMN IF NOT EXISTS evidence_urls JSON NULL;
ALTER TABLE fault_appeals ADD COLUMN IF NOT EXISTS category VARCHAR(60) NULL;
ALTER TABLE fault_appeals ADD COLUMN IF NOT EXISTS original_fault_status VARCHAR(20) NULL;
ALTER TABLE fault_appeals ADD COLUMN IF NOT EXISTS paused_at DATETIME NULL;
ALTER TABLE fault_appeals ADD COLUMN IF NOT EXISTS resumed_at DATETIME NULL;
ALTER TABLE fault_appeals ADD COLUMN IF NOT EXISTS resolution_action VARCHAR(32) NULL;
CREATE INDEX IF NOT EXISTS idx_fault_appeals_deadline ON fault_appeals (status, deadline_at);

ALTER TABLE employee_faults ADD COLUMN IF NOT EXISTS effective_at DATETIME NULL;
ALTER TABLE employee_faults ADD COLUMN IF NOT EXISTS appeal_paused_at DATETIME NULL;
ALTER TABLE employee_faults ADD COLUMN IF NOT EXISTS payroll_period_end DATETIME NULL;
ALTER TABLE employee_faults ADD COLUMN IF NOT EXISTS settlement_id BIGINT UNSIGNED NULL;
CREATE INDEX IF NOT EXISTS idx_employee_faults_effective ON employee_faults (user_id, effective_at, status);
CREATE INDEX IF NOT EXISTS idx_employee_faults_period ON employee_faults (payroll_period_end, status);

ALTER TABLE employee_commissions ADD COLUMN IF NOT EXISTS settlement_id BIGINT UNSIGNED NULL;
ALTER TABLE employee_commissions ADD COLUMN IF NOT EXISTS paid_at DATETIME NULL;
ALTER TABLE employee_commissions ADD COLUMN IF NOT EXISTS voided_reason VARCHAR(64) NULL;
CREATE INDEX IF NOT EXISTS idx_commissions_settlement ON employee_commissions (settlement_id);
