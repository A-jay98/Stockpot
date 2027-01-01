# Blobs (photos)

Recipe and cook photos now, receipt photos in M3. Spec: `architecture-m2.md` §6.

## Flow

1. The PWA prepares each picked photo on the device (`web/src/lib/photos.ts`): downscale to at
   most 2048 px on the long side, re-encode as JPEG q0.85 (drops EXIF/GPS), SHA-256 the bytes.
   The hex digest is the **ref**, the same one the server computes.
2. The bytes go to Dexie `pending_blob`, and commands reference the ref straight away (offline
   too). Commands declare their refs with `registerReducer(type, fn, { blobs })`.
3. Before sending a batch, the outbox flush uploads every pending blob the batch references
   (`POST /api/v1/blobs`) and deletes it locally once stored. Being offline (or signed out)
   leaves photo and commands queued. Other failures count an attempt on the photo; after 5, or
   at once for a refusal (400/403/413/415/422), the commands that use it are set aside on the
   "Couldn't sync" sheet (`photo_upload_failed`) so they never block the rest of the outbox.
   The photo is kept; retrying the command tries it again from scratch. Pending photos older
   than 7 days that no queued or set-aside command references (picked, then discarded) are
   swept at the start of each flush.
4. The server (`internal/media`) checks type (from the bytes, matching `Content-Type`), size
   (8 MB), dimensions (4096 px per side) and fully decodes the image, stores it in the
   content-addressed `blob.Store` and records `blob_owner (ref, household_id)`. Re-uploading
   known bytes only adds an owner row. Command handlers check `media.Owned` before accepting
   a ref. `Content-Type` parameters are ignored.
5. `GET /api/v1/blobs/{ref}` answers 404 unless the active household owns the ref, with
   `Cache-Control: private, no-cache` and `ETag: "<ref>"` (revalidation is a 304, and the
   browser's HTTP cache never outlives a sign-out). `?w=256|512|1024`
   serves a JPEG thumbnail, built on first request, stored as its own blob and recorded in
   `blob_variant`. The service worker serves `/api/v1/blobs/*` cache-first (300 entries); the
   cache is cleared on sign-out and household switch.

Backups include every blob (the whole blob directory).

## Metadata (EXIF/GPS): stripped on the device, not on the server

Decision: the server stores and serves exactly the bytes it received, because the ref must be
the SHA-256 the client computed before uploading (that is what makes offline references work).
Rewriting the bytes server-side would change the ref. The PWA's `preparePhoto` always
re-encodes, which drops EXIF/GPS and applies the orientation, so app uploads carry no metadata.
Anything that stores images without going through `preparePhoto` (the m2-4 importer's
downloaded covers and photos, M3 receipts if ever uploaded by another client) must re-encode
server-side *before* computing its ref, with a shared `media` helper added by the first such
feature. Server-built thumbnails ignore EXIF orientation, which is correct for app uploads.

## Cleanup: deleting photos nothing uses

`internal/media/cleanup.go`, a daily River job (`photos.cleanup`). Status, **Check now** and the
settings are on Admin → Photos.

1. List every stored file and every ref with a record, take away the refs in use (`uses` in
   `cleanup.go`, across all households) and the thumbnails, which go with their photo. What is
   left goes into `blob_unused` with the time it was first seen unused. A photo used again loses
   its row, and so does one that is uploaded again or checked by a command (`media.Owned`).
2. Photos in `blob_unused` for `retention.unused_photo_days` (30, at least 7) are checked once
   more and deleted: `blob_owner`, `blob_shared` and `blob_variant` rows, thumbnails, bytes.
   With `flag.photo_cleanup` off, step 1 still runs and nothing is deleted.

The wait covers phones that uploaded a photo and went offline before sending the command that
uses it. Photos still on a phone are not affected: they are uploaded first.

Uploads, `media.Owned` and deletions meet on an advisory lock per ref, so bytes never disappear
between a check and the commit that relies on it. Use `media.Service` for deletions
(`Release`, `Discard`), never `blob.Store.Delete`.

**Storing refs somewhere new?** Add the column to `uses` and to `TestCleanupKeepsEveryUse`.
`TestUsesCoverEveryRefColumn` fails for a column that looks like it holds refs (`*blob*`,
`*photo*`, `*ref`, …) and isn't listed. A ref inside a JSON document needs a query of its own.
