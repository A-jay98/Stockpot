-- Contract half of 00039: what only Telegram used goes away. No release since
-- 00039 reads any of it.
--
-- * Chat links, link codes and the bot's poll offset.
-- * Quiet hours, which only held Telegram messages.
-- * backup_run's columns about channel messages. The run history stays.
-- * Settings, including the stored bot token.

-- +goose Up
DROP TABLE telegram_poll, telegram_link, notification_channel;
DROP INDEX notification_unsent;
ALTER TABLE notification DROP COLUMN sent_telegram_at;
ALTER TABLE notification_pref DROP COLUMN quiet_start, DROP COLUMN quiet_end;
ALTER TABLE backup_run
    DROP COLUMN destination,
    DROP COLUMN parts,
    DROP COLUMN manifest,
    DROP COLUMN message_ids,
    DROP COLUMN pruned_at,
    DROP COLUMN delete_note;
DELETE FROM setting WHERE key IN (
    'telegram.bot_token', 'backup.telegram_chat_id', 'backup.age_recipient', 'backup.keep',
    'alerts.quiet_start', 'alerts.quiet_end'
);

-- +goose Down
-- Restores the shape only; the links, quiet hours and settings are gone.
ALTER TABLE backup_run
    ADD COLUMN destination text NOT NULL DEFAULT 'sealpost' CHECK (destination IN ('telegram', 'sealpost')),
    ADD COLUMN parts       integer  NOT NULL DEFAULT 0,
    ADD COLUMN manifest    jsonb,
    ADD COLUMN message_ids bigint[] NOT NULL DEFAULT '{}',
    ADD COLUMN pruned_at   timestamptz,
    ADD COLUMN delete_note text;
ALTER TABLE notification_pref
    ADD COLUMN quiet_start text CHECK (quiet_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
    ADD COLUMN quiet_end   text CHECK (quiet_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
ALTER TABLE notification ADD COLUMN sent_telegram_at timestamptz;
CREATE INDEX notification_unsent ON notification (created_at) WHERE sent_telegram_at IS NULL;

CREATE TABLE notification_channel (
    user_id    uuid        NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
    kind       text        NOT NULL CHECK (kind IN ('telegram')),
    chat_id    bigint      NOT NULL,
    username   text,
    enabled    boolean     NOT NULL DEFAULT true,
    last_error text,
    linked_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, kind),
    CONSTRAINT notification_channel_chat UNIQUE (kind, chat_id)
);
CREATE TABLE telegram_link (
    code_hash  bytea       PRIMARY KEY,
    user_id    uuid        NOT NULL REFERENCES app_user (id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX telegram_link_user ON telegram_link (user_id);
CREATE INDEX telegram_link_expires ON telegram_link (expires_at);
CREATE TABLE telegram_poll (
    id            boolean PRIMARY KEY DEFAULT true CHECK (id),
    update_offset bigint  NOT NULL DEFAULT 0
);
INSERT INTO telegram_poll DEFAULT VALUES;
