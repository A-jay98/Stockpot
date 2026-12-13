-- Family accounts: people the admin invites start their own household
-- ("family"), owners invite a capped number of people, admins can pause a
-- household.
--
-- * invite.kind: 'join' adds the invitee to household_id (as before);
--   'family' (admin only) creates a new household the invitee owns, so it has
--   no household_id yet.
-- * household.disabled_at/by: a paused household. Its members can't open it;
--   its data stays.

-- +goose Up
ALTER TABLE invite
    ADD COLUMN kind text NOT NULL DEFAULT 'join' CHECK (kind IN ('join', 'family')),
    ALTER COLUMN household_id DROP NOT NULL,
    ADD CONSTRAINT invite_kind_household CHECK ((kind = 'join') = (household_id IS NOT NULL));

ALTER TABLE household
    ADD COLUMN disabled_at timestamptz,
    ADD COLUMN disabled_by uuid REFERENCES app_user (id);

-- Last activity per household (admin Families page).
CREATE INDEX session_household_seen ON session (household_id, last_seen_at DESC) WHERE household_id IS NOT NULL;

-- +goose Down
DROP INDEX session_household_seen;
ALTER TABLE household DROP COLUMN disabled_by, DROP COLUMN disabled_at;
DELETE FROM invite WHERE kind = 'family';
ALTER TABLE invite DROP CONSTRAINT invite_kind_household, DROP COLUMN kind;
ALTER TABLE invite ALTER COLUMN household_id SET NOT NULL;
