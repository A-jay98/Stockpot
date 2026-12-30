package receipt

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

// OCR turns a photo into text on the server.
type OCR interface {
	// Text reads one image. ErrNoOCR means the tool isn't installed.
	Text(ctx context.Context, image []byte) (string, error)
	Status(ctx context.Context) OCRStatus
}

// OCRStatus is what Admin → Capture shows about the OCR tool.
type OCRStatus struct {
	Available bool
	Version   string
	Langs     []string // the wanted languages that are installed
	Error     string
}

// ErrNoOCR means Tesseract (or its language data) isn't installed.
var ErrNoOCR = errors.New("tesseract is not installed")

// Tesseract runs the tesseract CLI from PATH: `tesseract stdin stdout --psm
// 4 -l eng+fra` on the cleaned photo (cleanPhoto), and again with --psm 6.
// psm 4 (one column of variable-size text) reads flat receipts best, psm 6 (one
// block) keeps the prices of crumpled ones. The text with more prices wins.
type Tesseract struct {
	// Bin defaults to "tesseract".
	Bin string
	// Langs default to eng and fra; the ones not installed are left out.
	Langs []string
	// Timeout bounds one image (default 90 s).
	Timeout time.Duration

	mu     sync.Mutex
	cached OCRStatus
	at     time.Time
}

func (t *Tesseract) bin() string {
	if t.Bin != "" {
		return t.Bin
	}
	return "tesseract"
}

const maxOCROutput = 1 << 20

// Status reports whether tesseract runs, its version and the languages it
// has (cached for a minute).
func (t *Tesseract) Status(ctx context.Context) OCRStatus {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.at.IsZero() && time.Since(t.at) < time.Minute {
		return t.cached
	}
	var st OCRStatus
	out, err := t.run(ctx, 10*time.Second, nil, "--version")
	if err != nil {
		st.Error = err.Error()
	} else {
		st.Version = strings.TrimSpace(strings.TrimPrefix(firstLine(string(out)), "tesseract "))
		langs, err := t.run(ctx, 10*time.Second, nil, "--list-langs")
		if err != nil {
			st.Error = err.Error()
		} else {
			have := strings.Fields(string(langs))
			for _, l := range t.langs() {
				if slices.Contains(have, l) {
					st.Langs = append(st.Langs, l)
				}
			}
			st.Available = len(st.Langs) > 0
			if !st.Available {
				st.Error = "no " + strings.Join(t.langs(), " or ") + " language data"
			}
		}
	}
	t.cached, t.at = st, time.Now()
	return st
}

func (t *Tesseract) langs() []string {
	if len(t.Langs) > 0 {
		return t.Langs
	}
	return []string{"eng", "fra"}
}

// Text implements OCR.
func (t *Tesseract) Text(ctx context.Context, image []byte) (string, error) {
	st := t.Status(ctx)
	if !st.Available {
		return "", fmt.Errorf("%w: %s", ErrNoOCR, st.Error)
	}
	timeout := t.Timeout
	if timeout <= 0 {
		timeout = 90 * time.Second
	}
	if clean, err := cleanPhoto(image); err == nil {
		image = clean
	} else {
		slog.WarnContext(ctx, "receipt: photo not cleaned for OCR", "err", err)
	}
	best, most := "", -1
	for _, psm := range []string{"4", "6"} {
		out, err := t.run(ctx, timeout, image, "stdin", "stdout", "--psm", psm, "-l", strings.Join(st.Langs, "+"))
		if err != nil {
			if most >= 0 && ctx.Err() == nil {
				break
			}
			return "", err
		}
		if n := pricedLines(string(out)); n > most {
			best, most = string(out), n
		}
	}
	return best, nil
}

var (
	pricedLine = regexp.MustCompile(`(?:\p{L}{3,}|\d{5,}).*\s-?\$?\d{1,4}[.,]\d{2}(?:\D|$)`)
	priceAlone = regexp.MustCompile(`^\W*\d{1,4}[.,]\d{2}\W*(?:[A-Z]{1,4})?$`)
	word       = regexp.MustCompile(`\p{L}{4,}`)
)

// pricedLines counts the lines with an item and its price.
func pricedLines(text string) int {
	n := 0
	for l := range strings.Lines(text) {
		if pricedLine.MatchString(l) {
			n++
		}
	}
	return n
}

// readable reports whether OCR text can hold a receipt's items: a line with
// an item and its price, or names and prices on lines of their own.
func readable(text string) bool {
	if pricedLines(text) > 0 {
		return true
	}
	prices, words := 0, 0
	for l := range strings.Lines(text) {
		switch l = strings.TrimSpace(l); {
		case priceAlone.MatchString(l):
			prices++
		case word.MatchString(l):
			words++
		}
	}
	return prices > 1 && words > 1
}

func (t *Tesseract) run(ctx context.Context, timeout time.Duration, stdin []byte, args ...string) ([]byte, error) {
	if _, err := exec.LookPath(t.bin()); err != nil {
		return nil, ErrNoOCR
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, t.bin(), args...) //nolint:gosec // fixed tool and arguments; the image goes on stdin
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.TempDir(), "LANG=C.UTF-8", "OMP_THREAD_LIMIT=1"}
	if p, ok := os.LookupEnv("TESSDATA_PREFIX"); ok {
		cmd.Env = append(cmd.Env, "TESSDATA_PREFIX="+p)
	}
	cmd.WaitDelay = 5 * time.Second
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &capped{w: &stdout, n: maxOCROutput}, &capped{w: &stderr, n: 4096}
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, fmt.Errorf("tesseract timed out after %s: %w", timeout, ctx.Err())
		}
		msg := strings.TrimSpace(stderr.String())
		if msg != "" {
			return nil, fmt.Errorf("tesseract: %w: %s", err, firstLine(msg))
		}
		return nil, fmt.Errorf("tesseract: %w", err)
	}
	// Tesseract writes --list-langs and --version to stdout in new versions,
	// stderr in old ones.
	if stdout.Len() == 0 {
		return stderr.Bytes(), nil
	}
	return stdout.Bytes(), nil
}

func firstLine(s string) string {
	s, _, _ = strings.Cut(strings.TrimSpace(s), "\n")
	return strings.TrimSpace(s)
}

// capped keeps the first n bytes written and drops the rest.
type capped struct {
	w *bytes.Buffer
	n int
}

func (c *capped) Write(p []byte) (int, error) {
	if room := c.n - c.w.Len(); room > 0 {
		c.w.Write(p[:min(len(p), room)])
	}
	return len(p), nil
}
