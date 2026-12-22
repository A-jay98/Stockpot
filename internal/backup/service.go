// Package backup makes nightly encrypted backups of the database and blobs
// and keeps them in a private Telegram channel: pg_dump (custom format) and a
// tar of the blob directory are each compressed with zstd, encrypted with
// age to a public key whose private half only the owner holds and split into
// parts the Bot API can carry. A backup that fits in one part is sent as a
// single zip of its parts and manifest; a larger one as the parts followed
// by the manifest. Restore
// (Restore, `stockpot restore`) reverses it.
package backup

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"filippo.io/age"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/klauspost/compress/zstd"

	"github.com/a-jay98/stockpot/internal/buildinfo"
	"github.com/a-jay98/stockpot/internal/jobs"
	"github.com/a-jay98/stockpot/internal/settings"
	"github.com/a-jay98/stockpot/internal/telegram"
)

// DefaultPartSize is the size of an uploaded part. Bots can upload 50 MB but
// download only 20 MB through getFile, and restore must be able to fetch
// every part, so parts stay safely under 20 MB.
const DefaultPartSize = 19 << 20

// uploadAttempts bounds retries of one part on rate limits and outages.
const uploadAttempts = 6

// uploadTimeout bounds one upload attempt, so a stalled connection becomes a retry.
const uploadTimeout = 5 * time.Minute

// Deps are what the service needs.
type Deps struct {
	Pool     *pgxpool.Pool
	Settings *settings.Store
	Telegram *telegram.Client
	// BlobDir is the directory tarred as the blobs artifact.
	BlobDir string
	// DatabaseURL is passed to pg_dump; empty means libpq's PG* variables.
	DatabaseURL string
	// PGDump is the pg_dump binary ("pg_dump" from PATH when empty).
	PGDump string
	// SchemaVersion reports the applied migration version for the manifest.
	SchemaVersion func(context.Context) (int64, error)
	// PartSize overrides DefaultPartSize (tests).
	PartSize int
	// SpoolDir is the sealpost job directory; empty turns that off.
	SpoolDir string
	// Now and Sleep are replaceable in tests.
	Now   func() time.Time
	Sleep func(context.Context, time.Duration) error
}

// Service runs backups and applies retention.
type Service struct {
	mu        sync.Mutex
	chanCache channelCache
	client    *jobs.Client
	d         Deps
}

// NewService returns a service.
func NewService(d Deps) *Service {
	if d.PGDump == "" {
		d.PGDump = "pg_dump"
	}
	if d.PartSize <= 0 {
		d.PartSize = DefaultPartSize
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Sleep == nil {
		d.Sleep = func(ctx context.Context, dur time.Duration) error {
			t := time.NewTimer(dur)
			defer t.Stop()
			select {
			case <-t.C:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	}
	return &Service{d: d}
}

// ErrNotConfigured means the bot token, chat or age key is missing.
var ErrNotConfigured = errors.New("backups are not configured: set the Telegram bot token, chat id and age public key")

type target struct {
	chat      telegram.ChatID
	recipient age.Recipient
}

func (s *Service) target() (target, error) {
	chat := SettingChatID.Get(s.d.Settings)
	rec := SettingAgeRecipient.Get(s.d.Settings)
	if chat == "" || rec == "" || telegram.SettingBotToken.Get(s.d.Settings) == "" {
		return target{}, ErrNotConfigured
	}
	r, err := age.ParseX25519Recipient(rec)
	if err != nil {
		return target{}, fmt.Errorf("backup.age_recipient: %w", err)
	}
	return target{chat: telegram.ChatID(chat), recipient: r}, nil
}

// Configured reports whether a run could start.
func (s *Service) Configured() bool {
	_, err := s.target()
	return err == nil || s.d.SpoolDir != ""
}

// Run makes a backup for every destination that is set up (the sealpost
// spool, the Telegram channel), recording each in backup_run. One failing
// doesn't stop the other. Errors are also stored on the run. It fails fast
// with ErrAlreadyRunning.
func (s *Service) Run(ctx context.Context, trigger string, jobID *int64) error {
	tg, tgErr := s.target()
	if tgErr != nil && s.d.SpoolDir == "" {
		return tgErr
	}
	if err := failStale(ctx, s.d.Pool); err != nil {
		return err
	}
	var spoolErr error
	if s.d.SpoolDir != "" {
		spoolErr = s.runSpool(ctx, trigger, jobID)
	}
	if tgErr == nil {
		tgErr = s.runTelegram(ctx, tg, trigger, jobID)
	} else if errors.Is(tgErr, ErrNotConfigured) {
		tgErr = nil
	}
	return errors.Join(spoolErr, tgErr)
}

// runTelegram makes one backup into the Telegram channel.
func (s *Service) runTelegram(ctx context.Context, tg target, trigger string, jobID *int64) (err error) {
	id, err := startRun(ctx, s.d.Pool, DestinationTelegram, trigger, jobID, s.d.Now())
	if err != nil {
		return err
	}
	slog.InfoContext(ctx, "backup started", "run", id, "trigger", trigger)
	run := &runState{s: s, id: id, tg: tg}
	defer func() {
		// The run's own context may be cancelled (shutdown): record anyway.
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		if err != nil {
			slog.ErrorContext(ctx, "backup failed", "run", id, "err", err)
			run.deleteMessages(rctx)
			if ferr := finishFailed(rctx, s.d.Pool, id, truncate(err.Error(), 2000), s.d.Now()); ferr != nil {
				slog.ErrorContext(ctx, "backup: record failure", "run", id, "err", ferr)
			}
			return
		}
		if perr := s.Prune(rctx); perr != nil {
			slog.WarnContext(ctx, "backup retention failed", "err", perr)
		}
	}()

	version := int64(0)
	if s.d.SchemaVersion != nil {
		if version, err = s.d.SchemaVersion(ctx); err != nil {
			return fmt.Errorf("schema version: %w", err)
		}
	}
	m := Manifest{
		Version: ManifestVersion, RunID: id, CreatedAt: s.d.Now().UTC(),
		AppVersion: buildinfo.Get().Version, SchemaVersion: version,
		AgeRecipient: SettingAgeRecipient.Get(s.d.Settings), PartSize: int64(s.d.PartSize),
	}
	for _, art := range []struct {
		name    string
		produce func(context.Context, io.Writer) error
	}{
		{ArtifactDB, s.dumpDatabase},
		{ArtifactBlobs, s.tarBlobs},
	} {
		a, err := run.artifact(ctx, art.name, art.produce)
		if err != nil {
			return fmt.Errorf("%s: %w", art.name, err)
		}
		m.Artifacts = append(m.Artifacts, a)
	}
	if err := run.finish(ctx, &m); err != nil {
		return err
	}
	if err := finishOK(ctx, s.d.Pool, id, m, s.d.Now()); err != nil {
		return err
	}
	slog.InfoContext(ctx, "backup finished", "run", id, "parts", m.PartCount(), "bytes", m.Size())
	return nil
}

type runState struct {
	s   *Service
	id  uuid.UUID
	tg  target
	ids []int64
	// While the whole backup fits in one part, parts are held here and sent
	// at the end as a single zip (finish). Once it outgrows that, held parts
	// are uploaded and the rest stream out one file per part.
	held     []heldPart
	heldSize int
	split    bool
	// sent maps a part's filename to its Telegram message, for the manifest.
	sent map[string]telegram.Message
}

type heldPart struct {
	filename string
	data     []byte
}

func partFilename(id uuid.UUID, name string, idx int) string {
	return fmt.Sprintf("stockpot-%s-%s.zst.age.%03d", short(id), name, idx)
}

// part takes one finished part of an artifact.
func (r *runState) part(ctx context.Context, name string, idx int, data []byte) (Part, error) {
	sum := sha256.Sum256(data)
	p := Part{Index: idx, Filename: partFilename(r.id, name, idx), Size: int64(len(data)), SHA256: hex.EncodeToString(sum[:])}
	if !r.split && r.heldSize+len(data) <= r.s.d.PartSize {
		r.held = append(r.held, heldPart{filename: p.Filename, data: bytes.Clone(data)})
		r.heldSize += len(data)
		return p, nil
	}
	if err := r.spill(ctx); err != nil {
		return p, err
	}
	return p, r.sendPart(ctx, p.Filename, data)
}

// spill switches to one file per part, uploading what was held.
func (r *runState) spill(ctx context.Context) error {
	if r.split {
		return nil
	}
	r.split = true
	for _, h := range r.held {
		if err := r.sendPart(ctx, h.filename, h.data); err != nil {
			return err
		}
	}
	r.held, r.heldSize = nil, 0
	return nil
}

func (r *runState) sendPart(ctx context.Context, filename string, data []byte) error {
	sum := sha256.Sum256(data)
	caption := fmt.Sprintf("Stockpot backup %s · %s · sha256 %s", short(r.id), filename, hex.EncodeToString(sum[:])[:16])
	msg, err := r.upload(ctx, filename, caption, data)
	if err != nil {
		return err
	}
	if r.sent == nil {
		r.sent = map[string]telegram.Message{}
	}
	r.sent[filename] = msg
	return nil
}

// finish sends the manifest: inside one zip with every part when they were
// all held and the zip fits in a part, else as its own file after the parts.
// m is completed with Telegram ids for the run record.
func (r *runState) finish(ctx context.Context, m *Manifest) error {
	if !r.split {
		bundle := Part{Index: 1, Filename: "stockpot-" + short(r.id) + ".zip"}
		m.Bundle = &bundle
		z, err := r.zip(*m)
		if err != nil {
			return err
		}
		if len(z) <= r.s.d.PartSize {
			sum := sha256.Sum256(z)
			bundle.Size, bundle.SHA256 = int64(len(z)), hex.EncodeToString(sum[:])
			m.Bundle = &bundle
			caption := fmt.Sprintf("Stockpot backup %s · %s · %s", short(r.id), m.CreatedAt.Format("2006-01-02 15:04 MST"), humanBytes(bundle.Size))
			msg, err := r.upload(ctx, bundle.Filename, caption, z)
			if err != nil {
				return fmt.Errorf("bundle: %w", err)
			}
			m.Bundle.FileID, m.Bundle.MessageID = documentID(msg), msg.MessageID
			return nil
		}
		m.Bundle = nil // the zip's overhead tipped it over: fall back to files
		if err := r.spill(ctx); err != nil {
			return err
		}
	}
	for ai := range m.Artifacts {
		for pi := range m.Artifacts[ai].Parts {
			p := &m.Artifacts[ai].Parts[pi]
			msg := r.sent[p.Filename]
			p.FileID, p.MessageID = documentID(msg), msg.MessageID
		}
	}
	mb, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	caption := fmt.Sprintf("Stockpot backup %s · %s · %d parts · %s", short(r.id), m.CreatedAt.Format("2006-01-02 15:04 MST"), m.PartCount(), humanBytes(m.Size()))
	if _, err := r.upload(ctx, ManifestFilename(r.id), caption, mb); err != nil {
		return fmt.Errorf("manifest: %w", err)
	}
	return nil
}

// zip packs the held parts and the manifest (stored, not deflated: the
// parts are ciphertext).
func (r *runState) zip(m Manifest) ([]byte, error) {
	mb, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	files := append([]heldPart{{filename: ManifestFilename(r.id), data: mb}}, r.held...)
	for _, f := range files {
		w, err := zw.CreateHeader(&zip.FileHeader{Name: f.filename, Method: zip.Store, Modified: m.CreatedAt})
		if err != nil {
			return nil, err
		}
		if _, err := w.Write(f.data); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func documentID(msg telegram.Message) string {
	if msg.Document == nil {
		return ""
	}
	return msg.Document.FileID
}

// artifact streams produce → zstd → age → parts → Telegram.
func (r *runState) artifact(ctx context.Context, name string, produce func(context.Context, io.Writer) error) (Artifact, error) {
	a := Artifact{Name: name}
	sw := newSplitWriter(r.s.d.PartSize, func(part []byte) error {
		p, err := r.part(ctx, name, len(a.Parts)+1, part)
		if err != nil {
			return err
		}
		a.Parts = append(a.Parts, p)
		return nil
	})
	enc, err := age.Encrypt(sw, r.tg.recipient)
	if err != nil {
		return a, err
	}
	zw, err := zstd.NewWriter(enc, zstd.WithEncoderConcurrency(1))
	if err != nil {
		return a, err
	}
	defer func() { _ = zw.Close() }() // releases the encoder on failure; a second Close is a no-op
	if err := produce(ctx, zw); err != nil {
		return a, err
	}
	for _, c := range []io.Closer{zw, enc, sw} { // flush each layer, innermost first
		if err := c.Close(); err != nil {
			return a, err
		}
	}
	return a, nil
}

// upload sends one file with retries, recording the message for retention.
func (r *runState) upload(ctx context.Context, filename, caption string, data []byte) (telegram.Message, error) {
	var lastErr error
	for attempt := 1; attempt <= uploadAttempts; attempt++ {
		actx, cancel := context.WithTimeout(ctx, uploadTimeout)
		msg, err := r.s.d.Telegram.SendDocument(actx, r.tg.chat, filename, caption, bytes.NewReader(data))
		cancel()
		if err == nil {
			r.ids = append(r.ids, msg.MessageID)
			if err := addMessage(ctx, r.s.d.Pool, r.id, msg.MessageID); err != nil {
				return msg, err
			}
			return msg, nil
		}
		lastErr = err
		if !telegram.IsTemporary(err) || attempt == uploadAttempts {
			break
		}
		wait := time.Duration(1<<attempt) * time.Second
		if ra, ok := telegram.RetryAfter(err); ok && ra > 0 {
			wait = ra + time.Second
		}
		slog.WarnContext(ctx, "backup upload retry", "file", filename, "attempt", attempt, "wait", wait, "err", err)
		if err := r.s.d.Sleep(ctx, wait); err != nil {
			return telegram.Message{}, err
		}
	}
	return telegram.Message{}, fmt.Errorf("upload %s: %w", filename, lastErr)
}

// deleteMessages removes what a failed run already uploaded, best effort.
func (r *runState) deleteMessages(ctx context.Context) {
	for _, id := range r.ids {
		if err := r.s.d.Telegram.DeleteMessage(ctx, r.tg.chat, id); err != nil {
			slog.WarnContext(ctx, "backup: delete partial upload", "message", id, "err", err)
		}
	}
	_ = markPruned(ctx, r.s.d.Pool, r.id, "", r.s.d.Now())
}

// dumpDatabase streams pg_dump's custom format into w.
func (s *Service) dumpDatabase(ctx context.Context, w io.Writer) error {
	args := []string{"--format=custom", "--no-owner", "--compress=0"}
	if s.d.DatabaseURL != "" {
		args = append(args, "--dbname="+s.d.DatabaseURL)
	}
	cmd := exec.CommandContext(ctx, s.d.PGDump, args...) //nolint:gosec // binary from our own config, no shell
	var stderr limitedBuffer
	cmd.Stdout, cmd.Stderr = w, &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("pg_dump: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

// tarBlobs streams the blob directory as a tar archive (paths relative to
// the directory). A missing directory is an empty archive. Blobs are
// content-addressed and immutable, so a file vanishing mid-walk (deleted
// by the app) is skipped, not an error.
func (s *Service) tarBlobs(ctx context.Context, w io.Writer) error {
	tw := tar.NewWriter(w)
	root := s.d.BlobDir
	if root != "" {
		err := filepath.WalkDir(root, func(path string, e fs.DirEntry, err error) error {
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return nil
				}
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			if !e.Type().IsRegular() {
				return nil
			}
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			// Only well-formed blobs (<ab>/<cd>/<sha256>): skips in-flight
			// .upload-* temp files and anything else restore would not accept.
			if !blobName.MatchString(filepath.ToSlash(rel)) {
				return nil
			}
			return addFile(tw, path, filepath.ToSlash(rel))
		})
		if err != nil {
			return fmt.Errorf("tar blobs: %w", err)
		}
	}
	return tw.Close()
}

func addFile(tw *tar.Writer, path, name string) error {
	f, err := os.Open(path) //nolint:gosec // walked from our own blob directory
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	st, err := f.Stat()
	if err != nil {
		return err
	}
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: st.Size(), ModTime: st.ModTime(), Typeflag: tar.TypeReg}); err != nil {
		return err
	}
	_, err = io.Copy(tw, f)
	return err
}

// Prune applies retention: runs beyond backup.keep lose their Telegram
// messages where the API allows. Failures are recorded, not retried (the
// Bot API refuses to delete messages older than 48 h in most chats).
func (s *Service) Prune(ctx context.Context) error {
	tg, err := s.target()
	if err != nil {
		return nil // nothing to prune with
	}
	runs, err := unprunedOlder(ctx, s.d.Pool, SettingKeep.Get(s.d.Settings))
	if err != nil {
		return err
	}
	for _, r := range runs {
		var left int
		for _, id := range r.MessageIDs {
			if err := s.d.Telegram.DeleteMessage(ctx, tg.chat, id); err != nil {
				left++
			}
		}
		note := ""
		if left > 0 {
			note = fmt.Sprintf("%d of %d messages could not be deleted (Telegram only lets bots delete messages younger than 48 h); delete them by hand", left, len(r.MessageIDs))
		}
		if err := markPruned(ctx, s.d.Pool, r.ID, note, s.d.Now()); err != nil {
			return err
		}
	}
	return nil
}

func short(id uuid.UUID) string { return id.String()[:8] }

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for m := n / unit; m >= unit; m /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(n)/float64(div), "KMGT"[exp])
}

// limitedBuffer keeps the first 4 KiB written (pg_dump's stderr).
type limitedBuffer struct{ bytes.Buffer }

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := 4096 - b.Len(); room > 0 {
		b.Buffer.Write(p[:min(room, len(p))])
	}
	return len(p), nil
}
