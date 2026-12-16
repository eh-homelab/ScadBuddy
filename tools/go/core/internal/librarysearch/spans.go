package librarysearch

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// The match kinds, as the search SQL names them.
const (
	KindPrefix    = "prefix"
	KindSubstring = "substring"
	KindFuzzy     = "fuzzy"
)

// Text is a field's text as shown, and as the database lowered it.
type Text struct {
	Shown string
	Lower string
}

// Fields are a hit's searched texts: its name, its model's name, its folders from the root
// down and its model's tags.
type Fields struct {
	Name, Model, Path, Tags []Text
}

func (f Fields) of(field string) []Text {
	switch field {
	case "name":
		return f.Name
	case "model":
		return f.Model
	case "path":
		return f.Path
	case "tags":
		return f.Tags
	}
	return nil
}

// isSeparator is the search's separator set, the SQL's `[[:space:]_.()\[\]-]`.
func isSeparator(r rune) bool {
	return unicode.IsSpace(r) || strings.ContainsRune("_.()[]-", r)
}

// splitWords is text cut at each run of separators.
func splitWords(text string) []string {
	return strings.FieldsFunc(text, isSeparator)
}

// token is a run of non-separators: its runes and where it starts, in runes.
type token struct {
	runes []rune
	start int
}

// tokens are the runs of non-separators of the text's lowered form. The database's lower()
// is used while it keeps the count of code points, so the spans index the shown text;
// otherwise each rune is lowered here.
func tokens(t Text) []token {
	low := []rune(t.Lower)
	if t.Lower == "" || len(low) != utf8.RuneCountInString(t.Shown) {
		low = []rune(strings.Map(unicode.ToLower, t.Shown))
		if len(low) != utf8.RuneCountInString(t.Shown) {
			return nil
		}
	}
	var out []token
	for i := 0; i < len(low); {
		if isSeparator(low[i]) {
			i++
			continue
		}
		j := i
		for j < len(low) && !isSeparator(low[j]) {
			j++
		}
		out = append(out, token{runes: low[i:j], start: i})
		i = j
	}
	return out
}

// Spans are where each word matched, from the field and kind the search scored it by
// (how, one pair per word). A prefix marks each token that starts with the word, a
// substring each place a token holds it, and a fuzzy match the token most like the word.
func Spans(words []string, how [][2]string, f Fields) []Match {
	out := []Match{}
	for i, word := range words {
		if i >= len(how) {
			break
		}
		field, kind := how[i][0], how[i][1]
		w := []rune(word)
		texts := f.of(field)
		best, bestSim := Match{}, -1.0
		for j, t := range texts {
			index := 0
			if field == "path" || field == "tags" {
				index = j
			}
			for _, tok := range tokens(t) {
				switch kind {
				case KindPrefix:
					if hasPrefix(tok.runes, w) {
						out = append(out, Match{word, field, index, tok.start, tok.start + len(w), kind})
					}
				case KindSubstring:
					for at := 0; at+len(w) <= len(tok.runes); {
						if hasPrefix(tok.runes[at:], w) {
							out = append(out, Match{word, field, index, tok.start + at, tok.start + at + len(w), kind})
							at += len(w)
							continue
						}
						at++
					}
				case KindFuzzy:
					if sim := Similarity(word, string(tok.runes)); sim > bestSim {
						best, bestSim = Match{word, field, index, tok.start, tok.start + len(tok.runes), kind}, sim
					}
				}
			}
		}
		if kind == KindFuzzy && bestSim > 0 {
			out = append(out, best)
		}
	}
	return out
}

func hasPrefix(s, prefix []rune) bool {
	if len(prefix) == 0 || len(prefix) > len(s) {
		return false
	}
	for i, r := range prefix {
		if s[i] != r {
			return false
		}
	}
	return true
}

// Similarity is pg_trgm's similarity(a, b): the trigrams both share over the trigrams of
// either, each word (a run of letters and digits, lowered) padded with two spaces before
// and one after (https://www.postgresql.org/docs/18/pgtrgm.html, "Trigram (or Trigraph)
// Concepts").
func Similarity(a, b string) float64 {
	ta, tb := trigrams(a), trigrams(b)
	if len(ta) == 0 || len(tb) == 0 {
		return 0
	}
	common := 0
	for g := range ta {
		if tb[g] {
			common++
		}
	}
	return float64(common) / float64(len(ta)+len(tb)-common)
}

func trigrams(s string) map[string]bool {
	out := map[string]bool{}
	words := strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	for _, w := range words {
		padded := []rune("  " + w + " ")
		for i := 0; i+3 <= len(padded); i++ {
			out[string(padded[i:i+3])] = true
		}
	}
	return out
}
