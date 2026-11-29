package importer

import (
	"strings"
)

// isEmoji reports whether r is an emoji or an emoji modifier: pictographs,
// dingbats, variation selectors, the zero-width joiner and keycaps. The
// zero-width non-joiner (U+200C), which Persian spelling uses, is kept.
func isEmoji(r rune) bool {
	switch {
	case r >= 0x1F000 && r <= 0x1FAFF, // pictographs, emoticons, transport, flags, skin tones
		r >= 0x2600 && r <= 0x27BF,   // misc symbols, dingbats
		r >= 0x2B00 && r <= 0x2BFF,   // arrows and stars (⭐)
		r >= 0x2300 && r <= 0x23FF,   // ⌚ ⏰ and friends
		r >= 0xE0020 && r <= 0xE007F, // tag characters
		r == 0xFE0F, r == 0xFE0E, r == 0x200D, r == 0x20E3, r == 0x3030, r == 0x303D:
		return true
	}
	return false
}

// stripEmoji removes emojis and tidies the spaces they leave, keeping
// line breaks.
func stripEmoji(s string) string {
	if !strings.ContainsFunc(s, isEmoji) {
		return s
	}
	s = strings.Map(func(r rune) rune {
		if isEmoji(r) {
			return ' '
		}
		return r
	}, s)
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		l = strings.Join(strings.Fields(l), " ")
		lines[i] = strings.ReplaceAll(strings.ReplaceAll(l, " ,", ","), " .", ".")
	}
	return strings.TrimSpace(strings.Join(lines, "\n"))
}

// cleanField is one LLM field, trimmed and without emojis.
func cleanField(s string) string {
	return strings.TrimSpace(stripEmoji(strings.TrimSpace(s)))
}

// scrub removes emojis from everything the draft will save.
func (d *Draft) scrub() {
	d.Title, d.Subtitle, d.Notes = cleanField(d.Title), cleanField(d.Subtitle), cleanField(d.Notes)
	for i, l := range d.Ingredients {
		d.Ingredients[i] = cleanField(l)
	}
	d.Ingredients = dropEmpty(d.Ingredients)
	steps := d.Steps[:0]
	for _, st := range d.Steps {
		if st.Text = cleanField(st.Text); st.Text != "" {
			steps = append(steps, st)
		}
	}
	d.Steps = steps
	d.Tags = cleanTags(d.Tags)
}

func dropEmpty(ls []string) []string {
	out := ls[:0]
	for _, l := range ls {
		if l != "" {
			out = append(out, l)
		}
	}
	return out
}
