-- Photo cleanup (docs/blobs.md): the daily job that deletes stored photos
-- nothing uses any more. Not synced.
--
-- * blob_unused: since when a stored blob has had no use. The job adds and
--   removes rows; uploading or using the photo again removes its row too. A
--   blob is deleted once its row is older than retention.unused_photo_days.
-- * photo_cleanup_run: what each run found and deleted, for Admin → Photos.
--   uses holds [{use, photos, bytes}].

-- +goose Up
CREATE TABLE blob_unused (
    ref   text        PRIMARY KEY CHECK (ref ~ '^[0-9a-f]{64}$'),
    since timestamptz NOT NULL
);

CREATE TABLE photo_cleanup_run (
    id            uuid        PRIMARY KEY,
    started_at    timestamptz NOT NULL,
    finished_at   timestamptz NOT NULL,
    stored_files  bigint      NOT NULL DEFAULT 0,
    stored_bytes  bigint      NOT NULL DEFAULT 0,
    unused_photos bigint      NOT NULL DEFAULT 0,
    unused_bytes  bigint      NOT NULL DEFAULT 0,
    deleted       bigint      NOT NULL DEFAULT 0,
    freed_bytes   bigint      NOT NULL DEFAULT 0,
    uses          jsonb       NOT NULL DEFAULT '[]',
    error         text
);
CREATE INDEX photo_cleanup_run_started ON photo_cleanup_run (started_at DESC);

-- +goose Down
DROP TABLE photo_cleanup_run;
DROP TABLE blob_unused;
