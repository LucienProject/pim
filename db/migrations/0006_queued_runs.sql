-- Imports et exports passent par le worker : entre la demande et le début du traitement, ils sont « en attente ».
SET search_path = pim;

ALTER TABLE export_run DROP CONSTRAINT export_run_status_check;
ALTER TABLE export_run ADD CONSTRAINT export_run_status_check CHECK (status IN ('queued', 'running', 'done', 'failed'));
ALTER TABLE export_run ALTER COLUMN status SET DEFAULT 'queued';

ALTER TABLE import_run DROP CONSTRAINT import_run_status_check;
ALTER TABLE import_run ADD CONSTRAINT import_run_status_check CHECK (status IN ('draft', 'queued', 'running', 'done', 'failed'));
