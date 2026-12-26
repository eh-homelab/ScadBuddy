package credshape

import (
	"regexp"
	"slices"
	"sort"
	"strings"
)

// breakWindow is how much of the text after a break an anchored shape is tried on first.
const breakWindow = 4 << 10

// awsKey is the AWS shape without the word's end, which a break can be.
var awsKey = regexp.MustCompile(`\b(?:AKIA|ASIA)[A-Z0-9]{16}`)

// atBreak are the shapes tried from a break on, which starts a word. A key block needs no word's start,
// and a key with its value takes in all letters before the key's name: neither is among them.
var atBreak = func() []shape {
	out := []shape{{pattern: regexp.MustCompile(`\A(?:` + awsKey.String() + `)`)}}
	for _, s := range shapes[1 : len(shapes)-1] {
		out = append(out, shape{pattern: regexp.MustCompile(`\A(?:` + s.pattern.String() + `)`), keep: s.keep})
	}
	return out
}()

// Break is a place that something was taken out of a text.
type Break struct {
	// At is its offset in the text that is left.
	At int
	// Took is what was taken out that may be the text's own: a terminal reads the letters after a lone or
	// an unfinished escape as the escape's end.
	Took string
}

// RedactBroken is Redact for a text that something was taken out of, such as a terminal's escape
// sequences: breaks are the places, ascending and each once, where it stood. A credential may go on
// across a break, or start or end at one, and a break may have taken a part of it. So each shape is
// looked for (inBroken) in the text as it is and in the text with what the breaks took put back. All
// of the finds' spans are redacted, so that no redaction hides the rest of a credential from another.
func RedactBroken(text string, breaks []Break) string {
	at := make([]int, len(breaks))
	for i, b := range breaks {
		at[i] = b.At
	}
	spans := inBroken(text, at)
	if slices.ContainsFunc(breaks, func(b Break) bool { return b.Took != "" }) {
		var whole strings.Builder
		var places []int
		// ends are where what each break took ends in whole, and took how much was put back up to there.
		ends, took, last := make([]int, len(breaks)), make([]int, len(breaks)+1), 0
		for i, b := range breaks {
			whole.WriteString(text[last:b.At])
			places = append(places, whole.Len())
			whole.WriteString(b.Took)
			ends[i], took[i+1], last = whole.Len(), took[i]+len(b.Took), b.At
			if b.Took != "" {
				places = append(places, whole.Len())
			}
		}
		whole.WriteString(text[last:])
		shown := func(i int) int {
			n := sort.SearchInts(ends, i+1)
			if n < len(breaks) {
				return min(i-took[n], breaks[n].At)
			}
			return i - took[n]
		}
		for _, x := range inBroken(whole.String(), places) {
			spans = append(spans, [2]int{shown(x[0]), shown(x[1])})
		}
	}
	slices.SortFunc(spans, func(a, b [2]int) int { return a[0] - b[0] })
	var out strings.Builder
	last := 0
	for i := 0; i < len(spans); {
		from, to := spans[i][0], spans[i][1]
		for i++; i < len(spans) && spans[i][0] <= to; i++ {
			to = max(to, spans[i][1])
		}
		if from == to {
			continue
		}
		out.WriteString(text[last:from])
		out.WriteString(Redacted)
		last = to
	}
	out.WriteString(text[last:])
	return out.String()
}

// inBroken are the credentials' spans in text: each shape is looked for in it as it is, with a mark at
// each break, and from each break on.
func inBroken(text string, breaks []int) (spans [][2]int) {
	add := func(s shape, in string, at func(int) int) {
		for _, loc := range s.pattern.FindAllStringSubmatchIndex(in, -1) {
			from := loc[0]
			if s.keep > 0 {
				from = loc[2*s.keep+1]
			}
			spans = append(spans, [2]int{at(from), at(loc[1])})
		}
	}
	var marked strings.Builder
	last := 0
	// marks are the marks' offsets in the marked text.
	marks := make([]int, len(breaks))
	for i, b := range breaks {
		marked.WriteString(text[last:b])
		marks[i] = marked.Len()
		marked.WriteByte(1)
		last = b
	}
	marked.WriteString(text[last:])
	for _, s := range shapes {
		add(s, text, func(i int) int { return i })
		add(s, marked.String(), func(i int) int { return i - sort.SearchInts(marks, i) })
	}
	for _, loc := range awsKey.FindAllStringIndex(text, -1) {
		if _, ends := slices.BinarySearch(breaks, loc[1]); ends {
			spans = append(spans, [2]int{loc[0], loc[1]})
		}
	}
	// until is where each shape's last find ends: from a break inside it the shape ends there too, so
	// a long one is read once, not again from each of its breaks.
	until := make([]int, len(atBreak))
	for _, b := range breaks {
		for i, s := range atBreak {
			if b < until[i] {
				continue
			}
			in := text[b:min(len(text), b+breakWindow)]
			loc := s.pattern.FindStringIndex(in)
			if loc != nil && loc[1] == len(in) {
				in = text[b:]
				loc = s.pattern.FindStringIndex(in)
			}
			if loc != nil {
				until[i] = b + loc[1]
				add(s, in, func(i int) int { return b + i })
			}
		}
	}
	return spans
}
