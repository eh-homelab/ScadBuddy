package printgroups

import (
	"errors"
	"strconv"
	"strings"
)

// Level is how copies are grouped: by the same file, or by template family.
type Level string

const (
	ByFile   Level = "file"
	ByFamily Level = "family"
)

// Kind is what a key's id names.
type Kind string

const (
	KindOutput  Kind = "output"
	KindLibrary Kind = "library"
	KindFamily  Kind = "family"
	// KindPrint is one archive that is no output's and no library file's print (an import
	// onto a model), which stands alone at file level.
	KindPrint Kind = "print"
)

// Key names a group: file:output:<id>, file:library:<n>, print:<archive id>,
// family:<root template id> or family:library:<n>.
type Key struct {
	Level Level
	Kind  Kind
	ID    string
}

var errNotAKey = errors.New("not a group key")

// ParseKey is the group raw names, or an error for anything else.
func ParseKey(raw string) (Key, error) {
	head, rest, _ := strings.Cut(raw, ":")
	switch head {
	case "print":
		if decimal(rest) {
			return Key{ByFile, KindPrint, rest}, nil
		}
	case "file":
		kind, id, _ := strings.Cut(rest, ":")
		switch {
		case kind == "output" && id != "":
			return Key{ByFile, KindOutput, id}, nil
		case kind == "library" && decimal(id):
			return Key{ByFile, KindLibrary, id}, nil
		}
	case "family":
		if id, ok := strings.CutPrefix(rest, "library:"); ok {
			if decimal(id) {
				return Key{ByFamily, KindLibrary, id}, nil
			}
		} else if rest != "" {
			return Key{ByFamily, KindFamily, rest}, nil
		}
	}
	return Key{}, errNotAKey
}

// String is the key as ParseKey reads it.
func (k Key) String() string {
	switch {
	case k.Kind == KindPrint:
		return "print:" + k.ID
	case k.Level == ByFamily && k.Kind == KindLibrary:
		return "family:library:" + k.ID
	case k.Level == ByFamily:
		return "family:" + k.ID
	default:
		return "file:" + string(k.Kind) + ":" + k.ID
	}
}

// decimal is whether s is a whole number from 0 written in ASCII digits that fits an int64.
func decimal(s string) bool {
	if s == "" || strings.TrimLeft(s, "0123456789") != "" {
		return false
	}
	_, err := strconv.ParseInt(s, 10, 64)
	return err == nil
}

// Subject is what a copy is a print of. A zero field is none.
type Subject struct {
	// OutputID is the output printed.
	OutputID string
	// Slug is the output's template, or the model an imported print is linked to.
	Slug string
	// LibraryFileID is the library file printed.
	LibraryFileID int64
}

// KeyOf is the group a copy of subject belongs to, as print_groups.py group_key: at family
// level a template's (its root's) or a library file's; at file level an output's or a
// library file's; any other copy with an archive stands alone as print:<archive>. A copy
// with none of these (no archive, and neither an output nor a library file at file level)
// is in no group: "".
func KeyOf(by Level, s Subject, archiveID int64, roots map[string]string) string {
	if by == ByFamily {
		if s.Slug != "" {
			return Key{ByFamily, KindFamily, RootOf(roots, s.Slug)}.String()
		}
		if s.LibraryFileID != 0 {
			return Key{ByFamily, KindLibrary, strconv.FormatInt(s.LibraryFileID, 10)}.String()
		}
	} else if s.OutputID != "" {
		return Key{ByFile, KindOutput, s.OutputID}.String()
	} else if s.LibraryFileID != 0 {
		return Key{ByFile, KindLibrary, strconv.FormatInt(s.LibraryFileID, 10)}.String()
	}
	if archiveID != 0 {
		return Key{ByFile, KindPrint, strconv.FormatInt(archiveID, 10)}.String()
	}
	return ""
}
