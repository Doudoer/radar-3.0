-- Migration 052: fotos de evidencia del operador al confirmar pieza lista.
-- Se guardan como lista JSON de URLs /uploads/... y se limpian al revertir.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS yard_ready_photos JSON NULL AFTER yard_piece_ready_ack_by;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS claim_ready_photos JSON NULL AFTER yard_ready_photos;
