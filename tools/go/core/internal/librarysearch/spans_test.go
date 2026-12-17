package librarysearch

import (
	"net/http/httptest"
	"reflect"
	"testing"
	"time"
)

func TestWordsSplitAtTheSeparatorsPythonsSearchUses(t *testing.T) {
	got := splitWords("  Dragon_key-chain.v2 (big)[x] ")
	want := []string{"Dragon", "key", "chain", "v2", "big", "x"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%q", got)
	}
}

// pg_trgm documents similarity('word', 'two words') as 0.363636 (4 shared of 11).
func TestSimilarityIsPgTrgms(t *testing.T) {
	if got := Similarity("word", "two words"); got < 0.3636 || got > 0.3637 {
		t.Fatalf("%v", got)
	}
	if Similarity("", "x") != 0 {
		t.Fatal("an empty text is like nothing")
	}
}

func TestAPrefixMarksEachTokenThatStartsWithTheWord(t *testing.T) {
	got := Spans([]string{"key"}, [][2]string{{"name", KindPrefix}},
		Fields{Name: []Text{{"Key_Keychain key", "key_keychain key"}}})
	want := []Match{
		{"key", "name", 0, 0, 3, KindPrefix},
		{"key", "name", 0, 4, 7, KindPrefix},
		{"key", "name", 0, 13, 16, KindPrefix},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v", got)
	}
}

func TestASubstringMarksEachPlaceInsideATokenAndPathsGiveTheFolderIndex(t *testing.T) {
	got := Spans([]string{"ift"}, [][2]string{{"path", KindSubstring}},
		Fields{Path: []Text{{"Keychains", "keychains"}, {"Gifts gift", "gifts gift"}}})
	want := []Match{
		{"ift", "path", 1, 1, 4, KindSubstring},
		{"ift", "path", 1, 7, 10, KindSubstring},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v", got)
	}
}

func TestAFuzzyMatchMarksTheTokenMostLikeTheWord(t *testing.T) {
	got := Spans([]string{"dragn"}, [][2]string{{"name", KindFuzzy}},
		Fields{Name: []Text{{"Big Dragon.3mf", "big dragon.3mf"}}})
	want := []Match{{"dragn", "name", 0, 4, 10, KindFuzzy}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v", got)
	}
}

// Spans count code points of the shown text, and a lowered form of another length falls
// back to lowering here.
func TestSpansCountCodePoints(t *testing.T) {
	got := Spans([]string{"öl"}, [][2]string{{"tags", KindPrefix}},
		Fields{Tags: []Text{{"x", "x"}, {"Größe Öl", "größe öl extra"}}})
	want := []Match{{"öl", "tags", 1, 6, 8, KindPrefix}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v", got)
	}
}

func TestACursorNamesItsSearch(t *testing.T) {
	r := httptest.NewRequest("GET", "/api/v1/library/search?q=dragon&type=stl&type=3mf&type=stl", nil)
	q, err := parse(r)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(q.Types, []string{"3mf", "stl"}) || q.Limit != LimitDefault {
		t.Fatalf("%+v", q)
	}
	q.Words = []string{"dragon"}
	c := Cursor{Key: q.key(), Score: "1.250000", UpdatedAt: time.Date(2026, 12, 1, 0, 0, 0, 123000, time.UTC), PrintCount: 2, ID: 7}
	back, ok := decodeCursor(encodeCursor(c))
	if !ok || !back.UpdatedAt.Equal(c.UpdatedAt) || back.Score != c.Score || back.ID != 7 {
		t.Fatalf("%+v %v", back, ok)
	}
	other := q
	other.IncludeTrash = true
	if other.key() == q.key() {
		t.Fatal("a filter is part of the key")
	}
	for _, bad := range []string{"x", "e30", encodeCursor(Cursor{Key: "k", Score: "1e9", ID: 1}), encodeCursor(Cursor{Key: "k", Score: "1.", ID: 1})} {
		if _, ok := decodeCursor(bad); ok {
			t.Errorf("%q was taken", bad)
		}
	}
}

func TestTheParametersAreChecked(t *testing.T) {
	for _, query := range []string{
		"", "q=", "q=a+b+c+d+e+f+g+h+i", "q=a&type=gcode", "q=a&limit=0", "q=a&limit=101",
		"q=a&folder_id=x", "q=a&printed=maybe", "q=a&cursor=!!",
	} {
		if _, err := parse(httptest.NewRequest("GET", "/api/v1/library/search?"+query, nil)); err == nil {
			t.Errorf("%q was taken", query)
		}
	}
}
