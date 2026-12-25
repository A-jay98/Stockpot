# Restoring a backup

Backups go through [sealpost](https://github.com/a-jay98/sealpost). Every night
(and on "Back up now") Stockpot writes `db.dump` (pg_dump custom format),
`blobs.tar` and a manifest into the spool, `STOCKPOT_BACKUP_SPOOL_DIR`; sealpost
encrypts and ships them with its own key and reports back to Admin → Backups.

The secret key (`STOCKPOT_SECRET_KEY_FILE`) is **not** in the backup: keep a
copy off the server. Without it the encrypted settings (LLM API keys) cannot be
read after a restore and have to be entered again.

## Restore onto a fresh server

1. Install the same Stockpot release and `postgresql` (`pg_restore` at least as
   new as the `pg_dump` that made the backup).
2. Create an **empty, unmigrated** database and role, e.g. `createdb stockpot`
   (with the owner the app will use). Do not run `stockpot migrate` first: the
   restore brings the schema. It runs `pg_restore` in a single transaction
   without `--clean`, so a non-empty database fails and is left unchanged.
3. Fetch and decrypt a run, then load it as the user that owns the blob
   directory:

   ```sh
   sealpost restore --from <ref> --identity <age key> --out ./run
   stockpot restore --from ./run --blob-dir /var/lib/stockpot/blobs \
     --database-url 'postgres:///stockpot?host=/run/postgresql'
   ```
4. Point the new install at the database (`STOCKPOT_DATABASE_URL`, and the saved
   `STOCKPOT_SECRET_KEY_FILE`) and start it; `stockpot migrate` runs on start and
   applies any migrations newer than the backup.
5. Check Admin → Overview. A restored database carries the old settings, so
   `flag.backups` is **still on**: turn it off on a trial or second instance that
   has a spool, or it will ship backups too.

`stockpot export --out <dir> --blob-dir <blobs>` writes the same files by hand
(unencrypted), for a copy outside the schedule.

## Old backups in a Telegram channel

Until December 2026 Stockpot could also post its own encrypted backups to a
Telegram channel. Only r82 (commit `48eea0e`) and earlier can restore those
(`stockpot restore --manifest`, see this page at that commit). Restore with a
build of that commit, then start the current release on the result.
