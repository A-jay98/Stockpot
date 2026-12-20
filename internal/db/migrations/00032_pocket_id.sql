-- Sign-in moves to Pocket ID (OIDC).
--
-- * invite.signup_token_id: the Pocket ID signup token minted for this
--   invite's invitee (one at a time), deleted again once the invite is used
--   or revoked.
-- * The approval queue is gone, so its setting row goes too.
--
-- Expand only: webauthn_credential, the 'pending' status and the approval
-- columns stay for one release, so a rolled-back binary still runs. A later
-- migration drops them.

-- +goose Up
ALTER TABLE invite ADD COLUMN signup_token_id text;
DELETE FROM setting WHERE key = 'auth.invite_requires_approval';

-- +goose Down
ALTER TABLE invite DROP COLUMN signup_token_id;
