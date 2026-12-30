package receipt

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	_ "image/jpeg" // photo formats
	"image/png"
	"math"
	"slices"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp" // photo formats
)

// Tesseract expects a flat scan. A receipt photo has a background, shadows,
// creases and curved lines, and any of them can turn legible print into
// noise. cleanPhoto undoes them: it crops to the paper, evens out the light
// and straightens the lines.

const (
	// paperWidth is the width the paper is enlarged to: small print reads
	// better with more pixels per letter.
	paperWidth = 1600
	maxHeight  = 6000
	// maxPixels bounds a photo decoded for OCR (uploads allow 4096×4096).
	maxPixels = 4096 * 4096
)

// cleanPhoto returns the receipt in the photo as a flat black on white PNG.
func cleanPhoto(data []byte) ([]byte, error) {
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width*cfg.Height > maxPixels {
		return nil, fmt.Errorf("photo is %d×%d", cfg.Width, cfg.Height)
	}
	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, flatReceipt(grayOf(src))); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func grayOf(src image.Image) *image.Gray {
	b := src.Bounds()
	if y, ok := src.(*image.YCbCr); ok { // JPEG: brightness is already there
		return &image.Gray{Pix: y.Y[y.YOffset(b.Min.X, b.Min.Y):], Stride: y.YStride, Rect: image.Rect(0, 0, b.Dx(), b.Dy())}
	}
	g := whiteGray(b.Dx(), b.Dy())
	draw.Draw(g, g.Rect, src, b.Min, draw.Over)
	return g
}

func whiteGray(w, h int) *image.Gray {
	g := image.NewGray(image.Rect(0, 0, w, h))
	draw.Draw(g, g.Rect, image.White, image.Point{}, draw.Src)
	return g
}

func flatReceipt(g *image.Gray) *image.Gray {
	p := findPaper(g)
	scale := min(max(float64(paperWidth)/float64(p.box.Dx()), 1), 3)
	scale = max(min(scale, maxHeight/float64(p.box.Dy())), 1)
	big := image.NewGray(image.Rect(0, 0, int(float64(p.box.Dx())*scale), int(float64(p.box.Dy())*scale)))
	draw.CatmullRom.Scale(big, big.Rect, g, p.box, draw.Src, nil)

	ink := inkOf(big, max(big.Rect.Dx()/40, 8))
	p.eraseOutside(ink, scale)
	// The first pass follows the paper's curve, the second its creases.
	w := big.Rect.Dx()
	ink = straighten(ink, max(w/32, 8), 2, 5)
	ink = straighten(ink, max(w/50, 8), 1.5, 2)

	const pad = 24
	out := whiteGray(ink.Rect.Dx()+2*pad, ink.Rect.Dy()+2*pad)
	for y := range ink.Rect.Dy() {
		row := out.Pix[(y+pad)*out.Stride+pad:]
		for x, v := range ink.Pix[y*ink.Stride:][:ink.Rect.Dx()] {
			row[x] = 255 - v
		}
	}
	return out
}

const (
	cell   = 8 // px per side of the blocks the paper is looked for in
	margin = 5 // cells cut off all around, so that thin bright bridges to the background break
)

// paper is where the receipt is: its bounding box, and per row of cells the
// span of columns it covers (nil: the whole photo).
type paper struct {
	box   image.Rectangle
	spans [][2]int
	cols  int // cells per row
}

// findPaper finds the largest bright area of the photo.
func findPaper(g *image.Gray) paper {
	whole := paper{box: g.Rect}
	w, h := g.Rect.Dx()/cell, g.Rect.Dy()/cell
	if w < 4*margin || h < 4*margin {
		return whole
	}
	light := make([]uint8, w*h)
	buf := make([]uint8, 0, cell*cell)
	for y := range h {
		for x := range w {
			buf = buf[:0]
			for j := range cell {
				buf = append(buf, g.Pix[(y*cell+j)*g.Stride+x*cell:][:cell]...)
			}
			slices.Sort(buf)
			light[y*w+x] = buf[len(buf)*3/4] // the paper between the letters
		}
	}
	t := otsu(light)
	best := largestArea(erode(light, w, h, t), w, h)
	if more := shadedArea(light, w, h, t); len(more) > len(best)*23/20 {
		best = more
	}
	if len(best) < w*h/25 {
		return whole
	}

	p := paper{spans: make([][2]int, h)}
	for i := range p.spans {
		p.spans[i] = [2]int{w, 0}
	}
	for _, i := range best {
		x, y := i%w, i/w
		lo, hi := max(0, x-margin), min(w, x+margin+1)
		p.box = p.box.Union(image.Rect(lo, max(0, y-margin), hi, min(h, y+margin+1)))
		// Twice the margin up and down keeps a black bar with white print.
		for j := max(0, y-2*margin); j < min(h, y+2*margin+1); j++ {
			p.spans[j][0], p.spans[j][1] = min(p.spans[j][0], lo), max(p.spans[j][1], hi)
		}
	}
	p.cols = w
	edge := func(c, cells, px int) int { // the last cell also has the pixels left over
		if c == cells {
			return px
		}
		return c * cell
	}
	p.box = image.Rect(p.box.Min.X*cell, p.box.Min.Y*cell, edge(p.box.Max.X, w, g.Rect.Dx()), edge(p.box.Max.Y, h, g.Rect.Dy()))
	return p
}

// shadedArea is the largest area when a hard shadow on the paper counts as
// paper too; nil when what is darker than t doesn't look like one.
func shadedArea(light []uint8, w, h int, t uint8) []int {
	var dim []uint8
	var sum, lit float64
	for _, v := range light {
		if v <= t {
			dim = append(dim, v)
		} else {
			sum, lit = sum+float64(v), lit+1
		}
	}
	if len(dim) == 0 || lit == 0 {
		return nil
	}
	low := otsu(dim)
	var shade, dark, ns, nd float64
	for _, v := range dim {
		if v > low {
			shade, ns = shade+float64(v), ns+1
		} else {
			dark, nd = dark+float64(v), nd+1
		}
	}
	// Shaded paper is dimmer than lit paper but clearly brighter than the
	// background.
	if ns == 0 || nd == 0 || shade/ns < 0.35*sum/lit || shade/ns < 1.5*dark/nd {
		return nil
	}
	area := largestArea(erode(light, w, h, low), w, h)
	x0, x1, y0, y1 := w, 0, h, 0
	for _, i := range area {
		x0, x1, y0, y1 = min(x0, i%w), max(x1, i%w+1), min(y0, i/w), max(y1, i/w+1)
	}
	if len(area)*10 < (x1-x0)*(y1-y0)*7 { // not a sheet of paper
		return nil
	}
	return area
}

// largestArea is the largest connected area of set cells.
func largestArea(set []bool, w, h int) []int {
	var best []int
	seen := make([]bool, w*h)
	for i := range set {
		if seen[i] || !set[i] {
			continue
		}
		seen[i] = true
		area := []int{i}
		visit := func(j int) {
			if set[j] && !seen[j] {
				seen[j] = true
				area = append(area, j)
			}
		}
		for k := 0; k < len(area); k++ {
			j := area[k]
			if j%w > 0 {
				visit(j - 1)
			}
			if j%w < w-1 {
				visit(j + 1)
			}
			if j >= w {
				visit(j - w)
			}
			if j < w*(h-1) {
				visit(j + w)
			}
		}
		if len(area) > len(best) {
			best = area
		}
	}
	return best
}

// erode keeps the cells brighter than t whose neighbours within margin all are.
func erode(light []uint8, w, h int, t uint8) []bool {
	pass := func(in []bool, n, stride, m, other int) []bool {
		out := make([]bool, len(in))
		for o := range m {
			dark := -1 - margin // the last dark cell seen
			at := func(i int) int { return o*other + i*stride }
			for i := range n + margin {
				if i < n && !in[at(i)] {
					dark = i
				}
				if c := i - margin; c >= 0 {
					out[at(c)] = dark < c-margin
				}
			}
		}
		return out
	}
	in := make([]bool, len(light))
	for i, v := range light {
		in[i] = v > t
	}
	return pass(pass(in, w, 1, h, w), h, w, w, 1)
}

// otsu is the brightness that best splits p into dark and bright.
func otsu(p []uint8) uint8 {
	var hist [256]int
	var total float64
	for _, v := range p {
		hist[v]++
		total += float64(v)
	}
	var n, sum, best float64
	var at uint8
	for i, c := range hist {
		n += float64(c)
		sum += float64(i * c)
		rest := float64(len(p)) - n
		if n == 0 || rest == 0 {
			continue
		}
		d := sum/n - (total-sum)/rest
		if v := n * rest * d * d; v > best {
			best, at = v, uint8(i)
		}
	}
	return at
}

// eraseOutside clears the ink outside the paper; ink is p.box enlarged by scale.
func (p paper) eraseOutside(ink *image.Gray, scale float64) {
	if p.spans == nil {
		return
	}
	w := ink.Rect.Dx()
	for y := range ink.Rect.Dy() {
		span := p.spans[min((p.box.Min.Y+int(float64(y)/scale))/cell, len(p.spans)-1)]
		at := func(c int) int { return min(max(int(float64(c*cell-p.box.Min.X)*scale), 0), w) }
		row := ink.Pix[y*ink.Stride:][:w]
		// One cell in, since the paper's edge is a dark line; paper that goes
		// on past the photo has none.
		if span[0] > 0 {
			clear(row[:at(span[0]+1)])
		}
		if span[1] < p.cols {
			clear(row[at(span[1]-1):])
		}
	}
}

// inkOf is how much darker each pixel is than the paper around it (0 is
// paper, 255 is print), so shadows and creases disappear.
func inkOf(g *image.Gray, r int) *image.Gray {
	mean := boxMean(g, r)
	out := image.NewGray(g.Rect)
	for i, v := range g.Pix {
		d := (0.97 - float32(v)/max(mean[i], 1)) / 0.42
		out.Pix[i] = uint8(255 * min(max(d, 0), 1))
	}
	return out
}

// boxMean is the mean brightness within r pixels of each pixel.
func boxMean(g *image.Gray, r int) []float32 {
	w, h := g.Rect.Dx(), g.Rect.Dy()
	rows, out := make([]float32, w*h), make([]float32, w*h)
	for y := range h {
		row, sum, n := g.Pix[y*g.Stride:][:w], 0, 0
		for x := -r; x < w; x++ {
			if x+r < w {
				sum += int(row[x+r])
				n++
			}
			if x > r {
				sum -= int(row[x-r-1])
				n--
			}
			if x >= 0 {
				rows[y*w+x] = float32(sum) / float32(n)
			}
		}
	}
	sums, n := make([]float64, w), 0
	for y := -r; y < h; y++ {
		if y+r < h {
			for x, v := range rows[(y+r)*w:][:w] {
				sums[x] += float64(v)
			}
			n++
		}
		if y > r {
			for x, v := range rows[(y-r-1)*w:][:w] {
				sums[x] -= float64(v)
			}
			n--
		}
		if y >= 0 {
			for x, v := range sums {
				out[y*w+x] = float32(v / float64(n))
			}
		}
	}
	return out
}

const (
	stripGap = 2    // strips compared with each other
	rowStep  = 8    // px between the rows the slope is measured at
	maxSlope = 0.22 // steeper than this is another line, not a slope
)

// straighten makes curved text lines level. The image is cut into vertical
// strips of step px; how far the print of one strip must move to meet the
// next gives the lines' slope there. The slopes are smoothed over sx strips
// and sy×rowStep px, and each line is followed from the middle outwards.
func straighten(ink *image.Gray, step int, sx, sy float64) *image.Gray {
	w, h := ink.Rect.Dx(), ink.Rect.Dy()
	n, rows := w/step, h/rowStep+1
	if n < 4 || h < 8*step {
		return ink
	}
	// Ink per row in each strip and its neighbours.
	profiles := make([][]float64, n)
	for i := range profiles {
		profiles[i] = make([]float64, h)
		a, b := max(0, (i-1)*step), min(w, (i+2)*step)
		for y := range h {
			sum := 0
			for _, v := range ink.Pix[y*ink.Stride+a : y*ink.Stride+b] {
				sum += int(v)
			}
			profiles[i][y] = float64(sum)
		}
	}
	slopes, weights := newField(n, rows), newField(n, rows)
	for i := range n - stripGap {
		for r := range rows {
			shift, score := bestShift(profiles[i], profiles[i+stripGap], r*rowStep, 2*step, max(int(float64(step*stripGap)*maxSlope), 1))
			weight := max(score-0.5, 0)
			weight *= weight
			slopes[i+stripGap/2][r] = weight * float64(shift) / stripGap
			weights[i+stripGap/2][r] = weight
		}
	}
	slopes, weights = slopes.smooth(sx, sy), weights.smooth(sx, sy)
	slope := func(i int, y float64) float64 {
		r := min(max(y/rowStep, 0), float64(rows-1))
		a := int(r)
		b, f := min(a+1, rows-1), r-float64(a)
		at := func(r int) float64 { return slopes[i][r] / (weights[i][r] + 0.02) } // little to go on: level
		return at(a)*(1-f) + at(b)*f
	}
	// from[i][y] is the source row of row y at the middle of strip i.
	from := newField(n, h)
	mid := n / 2
	for y := range h {
		from[mid][y] = float64(y)
		for i := mid + 1; i < n; i++ {
			from[i][y] = from[i-1][y] + slope(i-1, from[i-1][y])
		}
		for i := mid - 1; i >= 0; i-- {
			from[i][y] = from[i+1][y] - slope(i, from[i+1][y])
		}
	}

	out := image.NewGray(ink.Rect)
	for x := range w {
		p := (float64(x)+0.5)/float64(step) - 0.5
		a := min(max(int(math.Floor(p)), 0), n-1)
		b, f := min(a+1, n-1), min(max(p-float64(a), 0), 1)
		for y := range h {
			s := from[a][y]*(1-f) + from[b][y]*f
			top := int(math.Floor(s))
			if top < 0 || top+1 >= h {
				continue
			}
			t := s - float64(top)
			v := float64(ink.GrayAt(x, top).Y)*(1-t) + float64(ink.GrayAt(x, top+1).Y)*t
			out.SetGray(x, y, color.Gray{Y: uint8(v + 0.5)})
		}
	}
	return out
}

// bestShift is how far b must move up to match a within win of row at, and
// their correlation there (0 when there is no clear match).
func bestShift(a, b []float64, at, win, most int) (int, float64) {
	lo, hi := max(most, at-win), min(len(a)-most, at+win)
	if hi-lo < win {
		return 0, 0
	}
	a = a[lo:hi]
	shift, best := 0, 0.0
	for s := -most; s <= most; s++ {
		if c := correlation(a, b[lo+s:hi+s]); c > best {
			shift, best = s, c
		}
	}
	if shift == -most || shift == most {
		return 0, 0
	}
	return shift, best
}

func correlation(a, b []float64) float64 {
	var sa, sb, ab, aa, bb float64
	for i, u := range a {
		v := b[i]
		sa += u
		sb += v
		ab += u * v
		aa += u * u
		bb += v * v
	}
	n := float64(len(a))
	va, vb := aa-sa*sa/n, bb-sb*sb/n
	if va <= 0 || vb <= 0 {
		return 0
	}
	return (ab - sa*sb/n) / math.Sqrt(va*vb)
}

// field holds a value per strip and row.
type field [][]float64

func newField(n, rows int) field {
	f := make(field, n)
	for i := range f {
		f[i] = make([]float64, rows)
	}
	return f
}

// smooth is a Gaussian blur of sx strips and sy rows.
func (f field) smooth(sx, sy float64) field {
	kernel := func(s float64) []float64 {
		r := int(3*s) + 1
		k := make([]float64, 2*r+1)
		for i := range k {
			d := float64(i-r) / s
			k[i] = math.Exp(-d * d / 2)
		}
		return k
	}
	kx, ky := kernel(sx), kernel(sy)
	n, rows := len(f), len(f[0])
	down, out := newField(n, rows), newField(n, rows)
	for i := range n {
		for r := range rows {
			for j, k := range ky {
				if q := r + j - len(ky)/2; q >= 0 && q < rows {
					down[i][r] += k * f[i][q]
				}
			}
		}
	}
	for i := range n {
		for j, k := range kx {
			if q := i + j - len(kx)/2; q >= 0 && q < n {
				for r := range rows {
					out[i][r] += k * down[q][r]
				}
			}
		}
	}
	return out
}
