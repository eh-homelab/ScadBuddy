package access

import (
	"encoding/json"
	"slices"
	"testing"
)

// apply says what a source's rows are after an edit, so that skip_unchanged drops an edit
// that changes nothing. The rows must be the ones runEdit leaves.

func theEdit(t *testing.T, raw string) edit {
	t.Helper()
	f := &form{}
	e := readEdit(f, []string{"body"}, json.RawMessage(raw))
	if err := f.err(); err != nil {
		t.Fatalf("%s: %v", raw, err)
	}
	return e
}

func TestApplyIsTheRowsAfterAnEdit(t *testing.T) {
	const files, mail = "remote:files", "remote:mail"
	before := []row{
		{files, "*", "on", "ann"},
		{files, "search", "read", "ann"},
		{files, "write", "off", "ann"},
		{mail, "*", "off", "ann"},
		{mail, "search", "read", "ann"},
	}
	others := before[3:]
	for _, tc := range []struct {
		name, edit string
		want       []row // of files; mail's never change
	}{
		{"an item set again", `{"source": "remote:files", "kind": "items", "items": {"search": "write"}}`,
			[]row{{files, "*", "on", "ann"}, {files, "write", "off", "ann"}, {files, "search", "write", "bob"}}},
		{"an item made and one deleted", `{"source": "remote:files", "kind": "items", "items": {"send": "outward", "write": null}}`,
			[]row{{files, "*", "on", "ann"}, {files, "search", "read", "ann"}, {files, "send", "outward", "bob"}}},
		{"an item deleted that has no row", `{"source": "remote:files", "kind": "items", "items": {"send": null}}`, before[:3]},
		{"no item", `{"source": "remote:files", "kind": "items", "items": {}}`, before[:3]},
		{"the source's switch", `{"source": "remote:files", "kind": "items", "items": {"*": "off"}}`,
			[]row{{files, "search", "read", "ann"}, {files, "write", "off", "ann"}, {files, "*", "off", "bob"}}},
		{"the tools replaced, the switch kept", `{"source": "remote:files", "kind": "replace", "tools": {"send": "read"}}`,
			[]row{{files, "*", "on", "ann"}, {files, "send", "read", "bob"}}},
		{"replaced by no tool", `{"source": "remote:files", "kind": "replace", "tools": {}}`, []row{{files, "*", "on", "ann"}}},
		{"forgotten", `{"source": "remote:files", "kind": "forget"}`, []row{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rows := slices.Clone(before)
			got := apply(rows, theEdit(t, tc.edit), "bob")
			ofFiles := func(r row) bool { return r.Source == files }
			if left := slices.DeleteFunc(slices.Clone(got), ofFiles); !slices.Equal(left, others) {
				t.Errorf("mail's rows %v, want %v", left, others)
			}
			if of := slices.DeleteFunc(slices.Clone(got), func(r row) bool { return !ofFiles(r) }); !slices.Equal(of, tc.want) {
				t.Errorf("files' rows %v, want %v", of, tc.want)
			}
			// Each edit of a write is compared with the same rows, so apply leaves them as they were.
			if !slices.Equal(rows, before) {
				t.Errorf("the rows given are %v now", rows)
			}
		})
	}
}

// Each kind of edit under skip_unchanged, over the route: it writes only what changes a row.
func TestSkipUnchangedComparesEachKindOfEdit(t *testing.T) {
	a := newAPI(t)
	write := func(skip bool, edit string) string {
		t.Helper()
		got := a.do("POST", "/access/write", map[string]any{"by": "system", "edits": []any{json.RawMessage(edit)}, "skip_unchanged": skip})
		expect(t, got.status, 200)
		return got.raw
	}
	const applied, skipped = `{"applied":[0]}`, `{"applied":[]}`
	write(false, `{"source": "remote:files", "kind": "items", "items": {"*": "on", "search": "read"}}`)

	expect(t, write(true, `{"source": "remote:files", "kind": "items", "items": {"search": "read"}}`), skipped)
	expect(t, write(true, `{"source": "remote:files", "kind": "items", "items": {"send": null}}`), skipped)
	expect(t, write(true, `{"source": "remote:files", "kind": "replace", "tools": {"search": "read"}}`), skipped)
	expect(t, write(true, `{"source": "remote:mail", "kind": "forget"}`), skipped)
	expect(t, a.count(`SELECT count(*) FROM ai_access`), 2)

	expect(t, write(true, `{"source": "remote:files", "kind": "items", "items": {"search": "off"}}`), applied)
	expect(t, a.count(`SELECT count(*) FROM ai_access WHERE item = 'search' AND access = 'off'`), 1)
	expect(t, write(true, `{"source": "remote:files", "kind": "items", "items": {"search": null}}`), applied)
	expect(t, a.count(`SELECT count(*) FROM ai_access`), 1)
	expect(t, write(true, `{"source": "remote:files", "kind": "forget"}`), applied)
	expect(t, a.count(`SELECT count(*) FROM ai_access`), 0)
}
