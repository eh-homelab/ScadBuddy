package labeldraft

import (
	"sort"
	"strings"
	"unicode"
)

const (
	// matchAt is the score from which a name is a match.
	matchAt = 0.8
	// otherAt is the score from which a row is listed as another choice.
	otherAt = 0.5
	// othersMax is the most other choices a match lists.
	othersMax = 3
	// runWeight scales the score of a run of words that is not the whole text.
	runWeight = 0.95
	// runWords is the most words in a run.
	runWords = 4
	// prefixScore is a brand's score when one key starts the other ("Bambu", "Bambu Lab").
	prefixScore = 0.85
	// prefixLeast is the fewest characters of the shorter key for prefixScore.
	prefixLeast = 4
)

// Key is name as the catalog keys it (filament/catalog.py key_sql): `+` is PLUS, then only
// letters and digits, in upper case. "PLA+" is PLAPLUS, "Dual-Color" is DUALCOLOR.
func Key(name string) string {
	var b strings.Builder
	for _, r := range strings.ReplaceAll(name, "+", "PLUS") {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteString(strings.ToUpper(string(r)))
		}
	}
	return b.String()
}

// Name is one name or alias of a catalog row, by its key.
type Name struct {
	ID   string
	Name string // the row's own name
	Key  string // this name's or alias's key
	// Scope is a subtype's material id, or nilScope for a subtype of every material.
	Scope string
}

// Choice is a row and its score.
type Choice struct {
	ID    string  `json:"id"`
	Name  string  `json:"name"`
	Score float64 `json:"score"`
}

// Match is how a text of the label matched a catalog: the row (nil when none scored
// matchAt), and the other rows that scored otherAt or more, best first.
type Match struct {
	Text   string   `json:"text"`
	ID     *string  `json:"id"`
	Name   *string  `json:"name"`
	Score  float64  `json:"score"`
	Exact  bool     `json:"exact"`
	Others []Choice `json:"others"`
	// rest is the text's words outside the run that matched, "" when the whole text did.
	rest string
}

// similar is 1 for the same key, else 1 minus the edit distance over the longer key; with
// prefix, prefixScore when one key starts the other and the shorter has prefixLeast runes.
func similar(a, b string, prefix bool) float64 {
	if a == "" || b == "" {
		return 0
	}
	if a == b {
		return 1
	}
	ra, rb := []rune(a), []rune(b)
	longer := max(len(ra), len(rb))
	score := 1 - float64(distance(ra, rb))/float64(longer)
	if prefix && min(len(ra), len(rb)) >= prefixLeast && (strings.HasPrefix(a, b) || strings.HasPrefix(b, a)) {
		score = max(score, prefixScore)
	}
	return score
}

// distance is the Levenshtein distance of a and b.
func distance(a, b []rune) int {
	row := make([]int, len(b)+1)
	for j := range row {
		row[j] = j
	}
	for i := 1; i <= len(a); i++ {
		prev := row[0]
		row[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			prev, row[j] = row[j], min(row[j]+1, row[j-1]+1, prev+cost)
		}
	}
	return row[len(b)]
}

// words are text's words: split at spaces and at , ; / | ( ) [ ].
func words(text string) []string {
	return strings.FieldsFunc(text, func(r rune) bool {
		return unicode.IsSpace(r) || strings.ContainsRune(",;/|()[]", r)
	})
}

// run is some of a text's words and the words left out.
type run struct {
	key, rest string
	weight    float64
}

// runs are text whole (weight 1), then each run of up to runWords words (runWeight).
func runs(text string) []run {
	all := []run{{key: Key(text), weight: 1}}
	w := words(text)
	if len(w) < 2 {
		return all
	}
	for i := range w {
		for n := 1; n <= runWords && i+n <= len(w); n++ {
			if n == len(w) {
				continue
			}
			rest := strings.Join(append(append([]string{}, w[:i]...), w[i+n:]...), " ")
			all = append(all, run{key: Key(strings.Join(w[i:i+n], " ")), rest: rest, weight: runWeight})
		}
	}
	return all
}

// match is text matched against names: each row scores its best name over text's runs.
// prefix allows prefixScore (brands only: a material "PETG" must not find "PETG-CF").
func match(text string, names []Name, prefix bool) *Match {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil
	}
	type scored struct {
		Choice
		exact bool
		rest  string
	}
	best := map[string]*scored{}
	var order []string
	tried := runs(text)
	for _, n := range names {
		for _, r := range tried {
			s := similar(r.key, n.Key, prefix) * r.weight
			cur, seen := best[n.ID]
			if !seen {
				cur = &scored{Choice: Choice{ID: n.ID, Name: n.Name}}
				best[n.ID] = cur
				order = append(order, n.ID)
			}
			if s > cur.Score {
				cur.Score, cur.exact, cur.rest = s, r.weight == 1 && s == 1, r.rest
			}
		}
	}
	rows := make([]*scored, 0, len(order))
	for _, id := range order {
		rows = append(rows, best[id])
	}
	sort.SliceStable(rows, func(i, j int) bool {
		if rows[i].Score != rows[j].Score {
			return rows[i].Score > rows[j].Score
		}
		return rows[i].Name < rows[j].Name
	})
	m := &Match{Text: text, Others: []Choice{}}
	for i, row := range rows {
		row.Score = round(row.Score)
		if i == 0 && row.Score >= matchAt {
			m.ID, m.Name, m.Score, m.Exact, m.rest = &row.ID, &row.Name, row.Score, row.exact, row.rest
			continue
		}
		if row.Score >= otherAt && len(m.Others) < othersMax {
			m.Others = append(m.Others, row.Choice)
		}
	}
	return m
}

// round is v to 2 places.
func round(v float64) float64 { return float64(int(v*100+0.5)) / 100 }
