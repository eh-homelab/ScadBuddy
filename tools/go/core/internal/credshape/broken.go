package credshape

import (
	"regexp"
	"slices"
	"strings"
)

// breakWindow is how much of the text after a break an anchored shape is tried on first.
const breakWindow = 4 << 10

// awsKey is the AWS shape without the word's end, which a break can be.
var awsKey = regexp.MustCompile(`\b(?:AKIA|ASIA)[A-Z0-9]{16}`)

// atBreak are the shapes tried from a break on, which starts a word. The first, a key block, needs no
// word's start, so it is tried only with what a break took. So is the last, a key and its value: a key
// takes in all letters before its name, whatever a break joined. There it starts with the name and has a
// bounded end, so that each break costs little.
var atBreak = func() []shape {
	var out []shape
	for _, s := range shapes[:len(shapes)-1] {
		out = append(out, shape{pattern: regexp.MustCompile(`\A(?:` + s.pattern.String() + `)`), keep: s.keep})
	}
	return append(out, shape{pattern: regexp.MustCompile(`\A(?:` + awsKey.String() + `)`)},
		shape{pattern: regexp.MustCompile(`(?i)\A(` + secretName + `[A-Za-z0-9_.-]{0,64}` + secretValue), keep: 1})
}()

// Break is a place that something was taken out of a text.
type Break struct {
	// At is its offset in the text that is left.
	At int
	// Took are the ends of what was taken out that may have been the text's own: a terminal reads the
	// letter after a lone or an unfinished escape as the escape's end.
	Took []string
}

// startsNone are the usual ends of a terminal's sequences, which no shape starts with.
const startsNone = "mKHJhl"

// RedactBroken is Redact for a text that something was taken out of, such as a terminal's escape
// sequences: breaks are the places, ascending and each once, where it stood. A credential may go on
// across a break, or start or end at one, so each shape is looked for in the text as it is, in the text
// with a mark at each break, and from each break on, also with what the break took. Every one is found in the same original text and
// all of their spans are redacted, so that no redaction hides the rest of a credential from another.
func RedactBroken(text string, breaks []Break) string {
	var spans [][2]int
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
		marked.WriteString(text[last:b.At])
		marks[i] = marked.Len()
		marked.WriteByte(1)
		last = b.At
	}
	marked.WriteString(text[last:])
	for _, s := range shapes {
		add(s, text, func(i int) int { return i })
		add(s, marked.String(), func(i int) int {
			n, _ := slices.BinarySearch(marks, i)
			return i - n
		})
	}
	for _, loc := range awsKey.FindAllStringIndex(text, -1) {
		if _, ends := slices.BinarySearchFunc(breaks, loc[1], func(b Break, at int) int { return b.At - at }); ends {
			spans = append(spans, [2]int{loc[0], loc[1]})
		}
	}
	// until is where each shape's last find ends: from a break inside it the shape ends there too, so
	// a long one is read once, not again from each of its breaks.
	until := make([]int, len(atBreak))
	try := func(took string, at int) {
		for i, s := range atBreak {
			if at < until[i] || took == "" && (i == 0 || i == len(atBreak)-1) {
				continue
			}
			in := took + text[at:min(len(text), at+breakWindow)]
			loc := s.pattern.FindStringIndex(in)
			if loc != nil && loc[1] == len(in) {
				in = took + text[at:]
				loc = s.pattern.FindStringIndex(in)
			}
			if loc != nil {
				until[i] = at + loc[1] - len(took)
				add(s, in, func(i int) int { return at + max(0, i-len(took)) })
			}
		}
	}
	for _, b := range breaks {
		try("", b.At)
		for _, took := range b.Took {
			if !strings.Contains(startsNone, took) {
				try(took, b.At)
			}
		}
	}
	slices.SortFunc(spans, func(a, b [2]int) int { return a[0] - b[0] })
	var out strings.Builder
	last = 0
	for i := 0; i < len(spans); {
		from, to := spans[i][0], spans[i][1]
		for i++; i < len(spans) && spans[i][0] <= to; i++ {
			to = max(to, spans[i][1])
		}
		out.WriteString(text[last:from])
		out.WriteString(Redacted)
		last = to
	}
	out.WriteString(text[last:])
	return out.String()
}
