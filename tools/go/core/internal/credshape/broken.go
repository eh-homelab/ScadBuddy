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

// atBreak are the shapes tried from a break on, which starts a word. A key block needs no word's start.
var atBreak = func() []shape {
	out := []shape{{pattern: regexp.MustCompile(`\A(?:` + awsKey.String() + `)`)}}
	for _, s := range shapes[1:] {
		out = append(out, shape{pattern: regexp.MustCompile(`\A(?:` + s.pattern.String() + `)`), keep: s.keep})
	}
	return out
}()

// RedactBroken is Redact for a text that something was taken out of, such as a terminal's escape
// sequences: breaks are the offsets, ascending and each once, where it stood. A credential may go on
// across a break, or start or end at one, so each shape is looked for in the text as it is, in the text
// with a mark at each break, and from each break on. Every one is found in the same original text and
// all of their spans are redacted, so that no redaction hides the rest of a credential from another.
func RedactBroken(text string, breaks []int) string {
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
		marked.WriteString(text[last:b])
		marks[i] = marked.Len()
		marked.WriteByte(1)
		last = b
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
		if _, ends := slices.BinarySearch(breaks, loc[1]); ends {
			spans = append(spans, [2]int{loc[0], loc[1]})
		}
	}
	for _, b := range breaks {
		rest := text[b:]
		for _, s := range atBreak {
			in := rest[:min(len(rest), breakWindow)]
			if loc := s.pattern.FindStringIndex(in); loc != nil && loc[1] == len(in) {
				in = rest
			}
			add(s, in, func(i int) int { return b + i })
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
