package receipt

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"math"
	"os/exec"
	"strings"
	"testing"

	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/gomono"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
)

// A made-up receipt.
var printed = []string{
	"EXAMPLE FOODS", "100 Main Street", "",
	"123456 OLIVE OIL       21.99",
	"234567 PEANUT BUTTER    9.49",
	"345678 GREEN APPLES     6.99",
	"345678 GREEN APPLES     6.99",
	"456789 BROWN RICE      12.49",
	"567890 CHEDDAR         13.99",
	"678901 ROLLED OATS      8.29",
	"789012 SOUR CREAM       4.79",
	"890123 TOMATO SOUP     10.99", "",
	"       SUBTOTAL        96.01",
	"       TOTAL           96.01",
}

const (
	paperX, paperY = 260, 150 // where the paper is in the photo
	lineHeight     = 36
)

// snap photographs the receipt: curved paper on a dark, textured background
// under uneven light, dimmed further left of x = shadow.
func snap(t *testing.T, bend float64, shadow int) image.Image {
	t.Helper()
	parsed, err := opentype.Parse(gomono.TTF)
	if err != nil {
		t.Fatal(err)
	}
	face, err := opentype.NewFace(parsed, &opentype.FaceOptions{Size: 26, DPI: 72})
	if err != nil {
		t.Fatal(err)
	}
	sheet := whiteGray(600, 60+len(printed)*lineHeight+60)
	d := font.Drawer{Dst: sheet, Src: image.NewUniform(color.Gray{Y: 60}), Face: face}
	for i, l := range printed {
		d.Dot = fixed.P(70, 80+i*lineHeight)
		d.DrawString(l)
	}
	photo := image.NewGray(image.Rect(0, 0, 1200, 1000))
	for y := range photo.Rect.Dy() {
		for x := range photo.Rect.Dx() {
			v := 40 + 15*math.Sin(float64(x)/9)*math.Sin(float64(y)/7)
			u := x - paperX
			p := image.Pt(u, y-paperY-int(math.Round(bend*math.Sin(float64(u)/float64(sheet.Rect.Dx())*3))))
			if p.In(sheet.Rect) {
				v = float64(sheet.GrayAt(p.X, p.Y).Y) * 0.9
			}
			v *= 0.6 + 0.4*float64(x)/float64(photo.Rect.Dx())
			if x < shadow {
				v *= 0.55
			}
			photo.SetGray(x, y, color.Gray{Y: uint8(v)})
		}
	}
	return photo
}

func TestFindPaper(t *testing.T) {
	for name, shadow := range map[string]int{"even": 0, "hard shadow": 560} {
		t.Run(name, func(t *testing.T) {
			got := findPaper(grayOf(snap(t, 0, shadow))).box
			want := image.Rect(paperX, paperY, paperX+600, paperY+120+len(printed)*lineHeight)
			if !want.Inset(-2*cell).Eq(want.Inset(-2*cell).Union(got)) || !want.Inset(2*cell).In(got) {
				t.Errorf("paper = %v, want about %v", got, want)
			}
		})
	}
	flat := whiteGray(300, 300)
	if got := findPaper(flat); got.box != flat.Rect {
		t.Errorf("no paper edge: %v, want the whole photo", got.box)
	}
}

// Level lines leave rows without ink between them; curved ones don't.
func TestStraighten(t *testing.T) {
	emptyRows := func(g *image.Gray) int {
		n := 0
		for y := range g.Rect.Dy() {
			dark := 0
			for _, v := range g.Pix[y*g.Stride:][:g.Rect.Dx()] {
				if v < 100 {
					dark++
				}
			}
			if dark == 0 {
				n++
			}
		}
		return n * 100 / g.Rect.Dy()
	}
	flat, curved := emptyRows(flatReceipt(grayOf(snap(t, 0, 0)))), emptyRows(flatReceipt(grayOf(snap(t, 30, 0))))
	if flat < 30 || curved < flat*3/4 {
		t.Errorf("rows without ink: %d%% flat, %d%% curved", flat, curved)
	}
}

func TestCleanPhotoRefuses(t *testing.T) {
	if _, err := cleanPhoto([]byte("not a photo")); err == nil {
		t.Error("no error for bytes that aren't a photo")
	}
	small := whiteGray(3, 2)
	if got := flatReceipt(small); got.Rect.Empty() {
		t.Error("nothing left of a tiny photo")
	}
}

func TestTesseractReadsPhotos(t *testing.T) {
	if _, err := exec.LookPath("tesseract"); err != nil {
		t.Skip("tesseract is not installed")
	}
	for name, photo := range map[string]image.Image{
		"flat": snap(t, 0, 0), "curved": snap(t, 30, 0), "hard shadow": snap(t, 0, 560),
	} {
		t.Run(name, func(t *testing.T) {
			var buf bytes.Buffer
			if err := jpeg.Encode(&buf, photo, &jpeg.Options{Quality: 85}); err != nil {
				t.Fatal(err)
			}
			text, err := (&Tesseract{}).Text(t.Context(), buf.Bytes())
			if errors.Is(err, ErrNoOCR) {
				t.Skip(err)
			}
			if err != nil {
				t.Fatal(err)
			}
			missing := 0
			for _, l := range printed {
				f := strings.Fields(l)
				if len(f) < 3 || len(f[0]) != 6 {
					continue
				}
				found := false
				for got := range strings.Lines(text) {
					found = found || strings.Contains(got, f[1]) && strings.Contains(strings.ReplaceAll(got, ",", "."), f[len(f)-1])
				}
				if !found {
					missing++
				}
			}
			if missing > 1 { // OCR may slip once
				t.Errorf("%d items not read from:\n%s", missing, text)
			}
		})
	}
}

func TestReadable(t *testing.T) {
	for text, want := range map[string]bool{
		"OLIVE OIL 21.99":                       true,
		"0000111222 / 123456 5.00-":             true,
		"OLIVE OIL\nBROWN RICE\n21.99\n12.49 H": true,
		"":                                      false,
		"kq{ ¥e\n8a BR 4z 7.25\nw]: 6.5¢\n3.40\n~; pv\nPLEASE COME AGAIN": false,
	} {
		if got := readable(text); got != want {
			t.Errorf("readable(%q) = %v", text, got)
		}
	}
}
