-- Migration 051: alinea refund_requests con el esquema de 002.
-- Producción creó la tabla antes de que 002 incluyera deleted_at; el listado
-- filtra r.deleted_at IS NULL y fallaba con "Unknown column".
ALTER TABLE refund_requests ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP NULL DEFAULT NULL;
CREATE INDEX IF NOT EXISTS refund_requests_deleted ON refund_requests (deleted_at);
