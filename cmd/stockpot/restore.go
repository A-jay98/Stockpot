package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/a-jay98/stockpot/internal/backup"
)

const restoreUsage = `usage: stockpot restore --from <directory> --blob-dir <dir> [flags]

Restores what "sealpost restore" (or "stockpot export") wrote into an EMPTY
database and blob directory. See docs/restore.md.

`

// runRestore implements `stockpot restore`.
func runRestore(ctx context.Context, args []string, out io.Writer) error {
	fs := flag.NewFlagSet("restore", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	fs.Usage = func() { fmt.Fprint(os.Stderr, restoreUsage); fs.PrintDefaults() }
	var (
		from    = fs.String("from", "", "directory holding an export (db.dump, blobs.tar)")
		dbURL   = fs.String("database-url", os.Getenv("STOCKPOT_DATABASE_URL"), "target database (default: libpq PG* variables)")
		blobDir = fs.String("blob-dir", "", "target blob directory (e.g. /var/lib/stockpot/blobs)")
		pgRest  = fs.String("pg-restore", "pg_restore", "pg_restore binary")
	)
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *from == "" || *blobDir == "" {
		fs.Usage()
		return errors.New("--from and --blob-dir are required")
	}
	return backup.Restore(ctx, *from, backup.RestoreOptions{
		DatabaseURL: *dbURL, BlobDir: *blobDir, PGRestore: *pgRest,
		Logf: func(f string, a ...any) { _, _ = fmt.Fprintf(out, f+"\n", a...) },
	})
}
