-- Backups can also go through sealpost, which ships them after the run ends:
-- 'shipping' is a run handed over and not yet reported on.

-- +goose Up
ALTER TABLE backup_run
    ADD COLUMN destination text NOT NULL DEFAULT 'telegram'
        CHECK (destination IN ('telegram', 'sealpost')),
    DROP CONSTRAINT backup_run_status_check,
    ADD CONSTRAINT backup_run_status_check
        CHECK (status IN ('running', 'shipping', 'ok', 'failed'));

-- +goose Down
DELETE FROM backup_run WHERE destination = 'sealpost';
ALTER TABLE backup_run
    DROP COLUMN destination,
    DROP CONSTRAINT backup_run_status_check,
    ADD CONSTRAINT backup_run_status_check CHECK (status IN ('running', 'ok', 'failed'));
