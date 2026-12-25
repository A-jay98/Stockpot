-- Telegram is gone: backups only go through sealpost, and alerts only to the
-- in-app inbox.
--
-- Expand only: the Telegram tables, columns and settings stay for one
-- release, so a rolled-back binary still runs. The next migration drops them.

-- +goose Up
ALTER TABLE backup_run ALTER COLUMN destination SET DEFAULT 'sealpost';

-- +goose Down
ALTER TABLE backup_run ALTER COLUMN destination SET DEFAULT 'telegram';
