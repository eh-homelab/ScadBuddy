package printgroups

import "testing"

func TestParseKeyReadsEachKind(t *testing.T) {
	for raw, want := range map[string]Key{
		"file:output:out-1":     {Level: ByFile, Kind: KindOutput, ID: "out-1"},
		"file:library:42":       {Level: ByFile, Kind: KindLibrary, ID: "42"},
		"print:7":               {Level: ByFile, Kind: KindPrint, ID: "7"},
		"family:keychain":       {Level: ByFamily, Kind: KindFamily, ID: "keychain"},
		"family:library:42":     {Level: ByFamily, Kind: KindLibrary, ID: "42"},
		"file:output:a:b":       {Level: ByFile, Kind: KindOutput, ID: "a:b"},
		"family:keychain-copy2": {Level: ByFamily, Kind: KindFamily, ID: "keychain-copy2"},
	} {
		got, err := ParseKey(raw)
		if err != nil {
			t.Errorf("ParseKey(%q): %v", raw, err)
			continue
		}
		if got != want {
			t.Errorf("ParseKey(%q) = %+v, want %+v", raw, got, want)
		}
		if got.String() != raw {
			t.Errorf("ParseKey(%q).String() = %q", raw, got.String())
		}
	}
}

func TestParseKeyRejectsWhatNamesNoGroup(t *testing.T) {
	for _, raw := range []string{
		"", "file:", "family:", "file:model:x", "print:abc", "file:library:x",
		"print:", "file:output:", "family:library:", "family:library:x", "nope:1", "print:-1",
		"file:library:+1", "print:1.0",
	} {
		if got, err := ParseKey(raw); err == nil {
			t.Errorf("ParseKey(%q) = %+v, want an error", raw, got)
		}
	}
}

func TestKeyOfACopy(t *testing.T) {
	roots := Roots(map[string]string{"copy": "root"})
	for name, c := range map[string]struct {
		by      Level
		subject Subject
		archive int64
		want    string
	}{
		"output, file":          {ByFile, Subject{OutputID: "o1", Slug: "copy"}, 3, "file:output:o1"},
		"output, family":        {ByFamily, Subject{OutputID: "o1", Slug: "copy"}, 3, "family:root"},
		"output of a root":      {ByFamily, Subject{OutputID: "o2", Slug: "root"}, 0, "family:root"},
		"output, no family":     {ByFamily, Subject{OutputID: "o3", Slug: "alone"}, 0, "family:alone"},
		"library, file":         {ByFile, Subject{LibraryFileID: 9}, 4, "file:library:9"},
		"library, family":       {ByFamily, Subject{LibraryFileID: 9}, 4, "family:library:9"},
		"model import, file":    {ByFile, Subject{Slug: "copy"}, 5, "print:5"},
		"model import, family":  {ByFamily, Subject{Slug: "copy"}, 5, "family:root"},
		"no archive, no file":   {ByFile, Subject{Slug: "copy"}, 0, ""},
		"nothing at all":        {ByFamily, Subject{}, 0, ""},
		"nothing but archive 6": {ByFamily, Subject{}, 6, "print:6"},
	} {
		if got := KeyOf(c.by, c.subject, c.archive, roots); got != c.want {
			t.Errorf("%s: KeyOf = %q, want %q", name, got, c.want)
		}
	}
}
