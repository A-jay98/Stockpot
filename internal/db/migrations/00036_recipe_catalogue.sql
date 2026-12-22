-- Every recipe a Discover source has can now be browsed, photos included.
--
-- * blob_shared: photos the server fetched for everybody (Discover covers).
--   Any household may read and use one, without a blob_owner row each. A row
--   outlives its discover_recipe: saved copies still show the photo.
-- * A discover_recipe's cover_blob always names a shared blob from here on.

-- +goose Up
CREATE TABLE blob_shared (
    ref          text        PRIMARY KEY CHECK (ref ~ '^[0-9a-f]{64}$'),
    size         bigint      NOT NULL CHECK (size > 0),
    content_type text        NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    width        int         NOT NULL CHECK (width > 0),
    height       int         NOT NULL CHECK (height > 0),
    created_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO blob_shared (ref, size, content_type, width, height)
    SELECT DISTINCT ON (o.ref) o.ref, o.size, o.content_type, o.width, o.height
    FROM blob_owner o JOIN discover_recipe d ON d.cover_blob = o.ref;
UPDATE discover_recipe d SET cover_blob = NULL
    WHERE cover_blob IS NOT NULL AND NOT EXISTS (SELECT 1 FROM blob_shared s WHERE s.ref = d.cover_blob);

-- +goose Down
-- Covers go back to one blob_owner row per household on the next run.
DROP TABLE blob_shared;
