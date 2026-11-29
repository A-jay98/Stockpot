package barcode

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestMediaImagesReencodes(t *testing.T) {
	src := image.NewNRGBA(image.Rect(0, 0, 20, 10))
	src.Set(1, 1, color.NRGBA{R: 255, A: 255}) // the rest is transparent
	var in bytes.Buffer
	if err := png.Encode(&in, src); err != nil {
		t.Fatal(err)
	}
	var gotType string
	var got []byte
	m := MediaImages{
		Fetch: func(context.Context, string) ([]byte, error) { return in.Bytes(), nil },
		Upload: func(_ context.Context, _ uuid.UUID, ct string, data []byte) (string, error) {
			gotType, got = ct, data
			return "ref", nil
		},
	}
	if _, err := m.Save(t.Context(), uuid.New(), "https://images.openfoodfacts.org/x.png"); err != nil {
		t.Fatal(err)
	}
	img, err := jpeg.Decode(bytes.NewReader(got))
	if err != nil || gotType != "image/jpeg" {
		t.Fatalf("not a JPEG (%s): %v", gotType, err)
	}
	if r, g, b, _ := img.At(15, 8).RGBA(); r < 0xf000 || g < 0xf000 || b < 0xf000 {
		t.Fatalf("transparent area is not white: %v %v %v", r, g, b)
	}
	m.Fetch = func(context.Context, string) ([]byte, error) { return []byte("<html>"), nil }
	if _, err := m.Save(t.Context(), uuid.New(), "u"); err == nil {
		t.Fatal("non-image accepted")
	}
}

func TestBucket(t *testing.T) {
	now := time.Unix(0, 0)
	b := newBucket(2, time.Minute, func() time.Time { return now })
	for i, want := range []bool{true, true, false} {
		if b.take() != want {
			t.Fatalf("take %d: want %v (capacity 2)", i, want)
		}
	}
	now = now.Add(30 * time.Second)
	if !b.take() || b.take() {
		t.Fatal("one token per 30 s")
	}
	now = now.Add(time.Hour)
	b.pause(time.Minute)
	if b.take() {
		t.Fatal("paused")
	}
	now = now.Add(61 * time.Second)
	if !b.take() {
		t.Fatal("pause over")
	}
}
