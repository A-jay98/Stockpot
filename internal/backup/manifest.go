package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
)

// ManifestVersion is bumped when the layout changes incompatibly.
const ManifestVersion = 1

// Artifact names.
const (
	ArtifactDB    = "db"    // pg_dump custom format
	ArtifactBlobs = "blobs" // tar of the blob directory
)

// Manifest describes one backup: everything restore needs to find, verify
// and reassemble its parts. It is stored in backup_run and sent to the
// channel as the last message of the run.
type Manifest struct {
	Version       int        `json:"version"`
	RunID         uuid.UUID  `json:"run_id"`
	CreatedAt     time.Time  `json:"created_at"`
	AppVersion    string     `json:"app_version"`
	SchemaVersion int64      `json:"schema_version"`
	AgeRecipient  string     `json:"age_recipient"`
	PartSize      int64      `json:"part_size"`
	Artifacts     []Artifact `json:"artifacts"`
	// Bundle, when set, is the one zip the run was sent as: it holds this
	// manifest and every part (under its Filename). Small backups are sent
	// this way; larger ones as separate files. The copy inside the zip has
	// only the bundle's filename, the run record also its size, hash and ids.
	Bundle *Part `json:"bundle,omitempty"`
}

// ManifestFilename is the manifest's name in the channel and in a bundle.
func ManifestFilename(run uuid.UUID) string { return "stockpot-" + short(run) + "-manifest.json" }

// Artifact is one stream (database or blobs): zstd-compressed, age-encrypted,
// split into parts; concatenating the parts in order gives the ciphertext.
type Artifact struct {
	Name  string `json:"name"`
	Parts []Part `json:"parts"`
}

// Part is one uploaded file.
type Part struct {
	Index     int    `json:"index"` // 1-based
	Filename  string `json:"filename"`
	Size      int64  `json:"size"`
	SHA256    string `json:"sha256"`
	FileID    string `json:"file_id"`
	MessageID int64  `json:"message_id"`
}

// Size is the total uploaded bytes (the zip's, for a bundle).
func (m Manifest) Size() (n int64) {
	if m.Bundle != nil && m.Bundle.Size > 0 {
		return m.Bundle.Size
	}
	for _, a := range m.Artifacts {
		for _, p := range a.Parts {
			n += p.Size
		}
	}
	return n
}

// PartCount is the number of uploaded files (1 for a bundle).
func (m Manifest) PartCount() (n int) {
	if m.Bundle != nil {
		return 1
	}
	for _, a := range m.Artifacts {
		n += len(a.Parts)
	}
	return n
}

// ParseManifest decodes and sanity-checks a manifest.
func ParseManifest(b []byte) (Manifest, error) {
	var m Manifest
	if err := json.Unmarshal(b, &m); err != nil {
		return m, fmt.Errorf("manifest: %w", err)
	}
	if m.Version != ManifestVersion {
		return m, fmt.Errorf("manifest: unsupported version %d", m.Version)
	}
	if m.Bundle != nil && m.Bundle.Filename == "" {
		return m, errors.New("manifest: bundle without a filename")
	}
	for _, a := range m.Artifacts {
		for i, p := range a.Parts {
			if p.Index != i+1 || p.SHA256 == "" || p.Filename == "" {
				return m, fmt.Errorf("manifest: bad part %d of %s", i+1, a.Name)
			}
		}
	}
	return m, nil
}

// Artifact returns the named artifact.
func (m Manifest) Artifact(name string) (Artifact, bool) {
	for _, a := range m.Artifacts {
		if a.Name == name {
			return a, true
		}
	}
	return Artifact{}, false
}
