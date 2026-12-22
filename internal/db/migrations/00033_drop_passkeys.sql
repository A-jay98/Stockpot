-- Contract half of 00032: what only passkey sign-in used goes away. No
-- release since 00032 reads the credentials or writes 'pending'.
--
-- * webauthn_credential and the passkey identity links: the credentials can't
--   sign anyone in any more. Users, families and sessions are untouched.
-- * The 'pending' status: accounts still in the old approval queue never got
--   in, so they become 'disabled'.
--
-- app_user.approved_at and approved_by go in the next migration: the previous
-- release still selects them (see ../sqlc_dropped.sql).

-- +goose Up
DROP TABLE webauthn_credential;
DELETE FROM identity_link WHERE provider = 'passkey';

UPDATE app_user SET status = 'disabled', updated_at = now() WHERE status = 'pending';
ALTER TABLE app_user DROP CONSTRAINT app_user_status_check;
ALTER TABLE app_user ADD CONSTRAINT app_user_status_check CHECK (status IN ('active', 'disabled'));

-- +goose Down
-- Restores the shape only; the credentials and links are gone.
ALTER TABLE app_user DROP CONSTRAINT app_user_status_check;
ALTER TABLE app_user ADD CONSTRAINT app_user_status_check CHECK (status IN ('pending', 'active', 'disabled'));

CREATE TABLE webauthn_credential (
    id               bytea       PRIMARY KEY,
    user_handle      bytea       NOT NULL,
    name             text        NOT NULL DEFAULT '',
    public_key       bytea       NOT NULL,
    attestation_type text        NOT NULL DEFAULT '',
    aaguid           uuid,
    sign_count       bigint      NOT NULL DEFAULT 0,
    transports       text[]      NOT NULL DEFAULT '{}',
    user_present     boolean     NOT NULL DEFAULT false,
    user_verified    boolean     NOT NULL DEFAULT false,
    backup_eligible  boolean     NOT NULL DEFAULT false,
    backup_state     boolean     NOT NULL DEFAULT false,
    created_at       timestamptz NOT NULL DEFAULT now(),
    last_used_at     timestamptz
);
CREATE INDEX webauthn_credential_user_handle ON webauthn_credential (user_handle);
