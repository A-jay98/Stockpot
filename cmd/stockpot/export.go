package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"

	"github.com/a-jay98/stockpot/internal/backup"
)

const exportUsage = `usage: stockpot export --out <directory> [flags]

Writes a backup (db.dump, blobs.tar) into an existing directory, unencrypted.
Restore it with stockpot restore --from <directory>. See docs/restore.md.

`

// runExport implements `stockpot export`.
func runExport(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("export", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	fs.Usage = func() { fmt.Fprint(os.Stderr, exportUsage); fs.PrintDefaults() }
	var (
		out     = fs.String("out", "", "directory to write into")
		dbURL   = fs.String("database-url", os.Getenv("STOCKPOT_DATABASE_URL"), "database to dump (default: libpq PG* variables)")
		blobDir = fs.String("blob-dir", "", "blob directory (e.g. /var/lib/stockpot/blobs)")
		pgDump  = fs.String("pg-dump", "pg_dump", "pg_dump binary")
	)
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *out == "" || *blobDir == "" {
		fs.Usage()
		return errors.New("--out and --blob-dir are required")
	}
	// A missing blob directory would silently export no photos.
	if _, err := os.Stat(*blobDir); err != nil {
		return err
	}
	svc := backup.NewService(backup.Deps{BlobDir: *blobDir, DatabaseURL: *dbURL, PGDump: *pgDump})
	return svc.Export(ctx, *out)
}
