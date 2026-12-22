-- End of the move to Pocket ID (after 00032 and 00033).
--
-- * app_user.approved_at and approved_by, from the old approval queue: no
--   release since 00033 reads them.
-- * Accounts that never signed in with Pocket ID: what Admin → Users → Remove
--   did for each. They leave their families (the families keep their data, and
--   the seat frees up), are disabled and signed out. The audit log keeps which
--   families each one was in, so an admin can invite the person again.

-- +goose Up
WITH old AS (
    SELECT u.id, u.display_name, u.status, u.system_role,
           coalesce((SELECT jsonb_agg(m.household_id) FROM membership m WHERE m.user_id = u.id), '[]') AS households
    FROM app_user u
    WHERE NOT EXISTS (SELECT 1 FROM identity_link l WHERE l.user_id = u.id)
)
INSERT INTO audit_event (action, target_type, target_id, before, after)
SELECT 'user.remove', 'user', id::text,
       jsonb_build_object('user', jsonb_build_object('id', id, 'displayName', display_name, 'status', status, 'systemRole', system_role),
                          'householdIds', households),
       jsonb_build_object('user', jsonb_build_object('id', id, 'displayName', display_name, 'status', 'disabled', 'systemRole', system_role))
FROM old
WHERE status <> 'disabled' OR households <> '[]';

DELETE FROM membership m
WHERE NOT EXISTS (SELECT 1 FROM identity_link l WHERE l.user_id = m.user_id);

UPDATE session s SET revoked_at = now()
WHERE s.revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM identity_link l WHERE l.user_id = s.user_id);

UPDATE app_user u SET status = 'disabled', updated_at = now()
WHERE u.status <> 'disabled' AND NOT EXISTS (SELECT 1 FROM identity_link l WHERE l.user_id = u.id);

ALTER TABLE app_user DROP COLUMN approved_at, DROP COLUMN approved_by;

-- +goose Down
-- Restores the shape only; removed accounts stay removed.
ALTER TABLE app_user
    ADD COLUMN approved_at timestamptz,
    ADD COLUMN approved_by uuid REFERENCES app_user (id);
