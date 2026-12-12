package storelogo

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	_ "image/jpeg" // decoder for fetched logos
	"image/png"

	xdraw "golang.org/x/image/draw"
	_ "golang.org/x/image/webp" // decoder for fetched logos
)

// Logo image limits.
const (
	maxSide = 512 // longest side stored
	minSide = 24  // smallest side left after trimming
	// inkLevel: a pixel with every channel above it counts as background.
	inkLevel = 0xF0
)

// errBadLogo means the image can't be a logo (blank, a thin line, unreadable).
var errBadLogo = errors.New("storelogo: unusable image")

// Prepared is a logo ready to store: a PNG on white, cropped to its ink.
type Prepared struct {
	PNG    []byte
	Aspect float64
}

// prepare flattens img onto white, crops it to its ink (plus a hair of
// margin), shrinks it to maxSide and encodes it as PNG.
func prepare(data []byte) (Prepared, error) {
	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return Prepared{}, fmt.Errorf("%w: %w", errBadLogo, err)
	}
	b := src.Bounds()
	if b.Dx() > 4096 || b.Dy() > 4096 {
		return Prepared{}, fmt.Errorf("%w: %d×%d is too big", errBadLogo, b.Dx(), b.Dy())
	}
	flat := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(flat, flat.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	draw.Draw(flat, flat.Bounds(), src, b.Min, draw.Over)

	ink, ok := inkBox(flat)
	if !ok {
		return Prepared{}, fmt.Errorf("%w: blank", errBadLogo)
	}
	pad := max(1, min(ink.Dx(), ink.Dy())/40)
	ink = image.Rect(ink.Min.X-pad, ink.Min.Y-pad, ink.Max.X+pad, ink.Max.Y+pad).Intersect(flat.Bounds())
	if ink.Dx() < minSide || ink.Dy() < minSide/2 {
		return Prepared{}, fmt.Errorf("%w: %d×%d after cropping", errBadLogo, ink.Dx(), ink.Dy())
	}
	aspect := float64(ink.Dx()) / float64(ink.Dy())
	if aspect > 12 || aspect < 1.0/4 {
		return Prepared{}, fmt.Errorf("%w: shape %.2f", errBadLogo, aspect)
	}
	w, h := ink.Dx(), ink.Dy()
	if s := max(w, h); s > maxSide {
		w, h = max(1, w*maxSide/s), max(1, h*maxSide/s)
	}
	out := image.NewRGBA(image.Rect(0, 0, w, h))
	xdraw.CatmullRom.Scale(out, out.Bounds(), flat, ink, xdraw.Src, nil)
	var buf bytes.Buffer
	if err := (&png.Encoder{CompressionLevel: png.BestCompression}).Encode(&buf, out); err != nil {
		return Prepared{}, err
	}
	return Prepared{PNG: buf.Bytes(), Aspect: float64(w) / float64(h)}, nil
}

// inkBox is the bounding box of the non-background pixels.
func inkBox(img *image.RGBA) (image.Rectangle, bool) {
	b := img.Bounds()
	minX, minY, maxX, maxY := b.Max.X, b.Max.Y, b.Min.X-1, b.Min.Y-1
	for y := b.Min.Y; y < b.Max.Y; y++ {
		row := img.Pix[(y-b.Min.Y)*img.Stride:]
		for x := b.Min.X; x < b.Max.X; x++ {
			p := row[(x-b.Min.X)*4:]
			if p[0] > inkLevel && p[1] > inkLevel && p[2] > inkLevel {
				continue
			}
			minX, maxX = min(minX, x), max(maxX, x)
			minY, maxY = min(minY, y), max(maxY, y)
		}
	}
	if maxX < minX {
		return image.Rectangle{}, false
	}
	return image.Rect(minX, minY, maxX+1, maxY+1), true
}
