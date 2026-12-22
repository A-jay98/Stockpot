-- Read by sqlc only, after the migrations; never run on a database.
--
-- Columns on their way out: listing one here keeps it out of the generated
-- queries, so the release after this one can drop it in a migration while a
-- rolled-back binary still works.
ALTER TABLE app_user DROP COLUMN approved_at, DROP COLUMN approved_by;
