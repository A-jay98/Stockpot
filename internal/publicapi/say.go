package publicapi

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/a-jay98/stockpot/internal/capture/text"
)

// sayAdded is the answer to adding to the List, as something to speak.
func sayAdded(added, already []string) string {
	var out []string
	if len(added) > 0 {
		out = append(out, "Added "+speakList(added)+".")
	}
	if len(already) > 0 {
		verb := "were"
		if len(already) == 1 {
			verb = "was"
		}
		out = append(out, fmt.Sprintf("%s %s already on the list.", text.Capital(speakList(already)), verb))
	}
	return strings.Join(out, " ")
}

// speakList is "eggs, bread and rice", or "eggs, bread, rice and 5 more".
func speakList(names []string) string {
	words := make([]string, len(names))
	for i, n := range names {
		words[i] = inSentence(n)
	}
	if len(words) > 4 {
		return fmt.Sprintf("%s and %d more", strings.Join(words[:3], ", "), len(words)-3)
	}
	last := len(words) - 1
	if last == 0 {
		return words[0]
	}
	return strings.Join(words[:last], ", ") + " and " + words[last]
}

// inSentence lowers a name's first letter, unless it has another capital ("BBQ sauce").
func inSentence(name string) string {
	first, n := utf8.DecodeRuneInString(name)
	if n == 0 || strings.ContainsFunc(name[n:], unicode.IsUpper) {
		return name
	}
	return string(unicode.ToLower(first)) + name[n:]
}
