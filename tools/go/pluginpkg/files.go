package pluginpkg

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// The caps of agent/src/plugins/packages/hash.ts: a package larger than these is not
// skills and Markdown, and is refused.
const (
	MaxFiles      = 2000
	MaxTotalBytes = 20 * 1024 * 1024
	MaxFileBytes  = 5 * 1024 * 1024
)

// File is one regular file of a package, as hash.ts `FileEntry` records it.
type File struct {
	// Path is relative to the package root and `/`-separated.
	Path   string
	Size   int64
	SHA256 string // lowercase hex of the bytes
	// Executable is set when any execute bit of the file's mode is set (mode & 0o111).
	Executable bool
}

// ContentError is hash.ts `PackageContentError`: the package holds something other than
// regular files and directories, or it passes a cap. Its messages are hash.ts's, but for
// a path that is not UTF-8, a refusal hash.ts does not make.
type ContentError struct{ Msg string }

func (e *ContentError) Error() string { return e.Msg }

func contentErr(format string, args ...any) error {
	return &ContentError{Msg: fmt.Sprintf(format, args...)}
}

type found struct{ rel, abs string }

func walk(root, rel string, out *[]found) error {
	dir := root
	if rel != "" {
		dir = filepath.Join(root, filepath.FromSlash(rel))
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		relPath := e.Name()
		if rel != "" {
			relPath = rel + "/" + e.Name()
		}
		if !utf8.ValidString(e.Name()) {
			return contentErr("%s: a path that is not UTF-8; a package path is text", jsJSONString(relPath))
		}
		switch t := e.Type(); {
		case t.IsDir():
			if err := walk(root, relPath, out); err != nil {
				return err
			}
		case t.IsRegular():
			*out = append(*out, found{relPath, filepath.Join(dir, e.Name())})
			if len(*out) > MaxFiles {
				return contentErr("the package has more than %d files", MaxFiles)
			}
		case t&fs.ModeSymlink != 0:
			return contentErr("%s is a symbolic link; a package holds regular files only", relPath)
		default:
			return contentErr("%s is not a regular file; a package holds regular files only", relPath)
		}
	}
	return nil
}

// ReadFiles is hash.ts `hashTree`'s walk: every regular file under root, sorted by path
// in JavaScript's order (UTF-16 code units). It returns a *ContentError for a symbolic
// link, a device or other special file, more than MaxFiles files, a file over
// MaxFileBytes, or more than MaxTotalBytes in all.
func ReadFiles(root string) ([]File, error) {
	var list []found
	if err := walk(root, "", &list); err != nil {
		return nil, err
	}
	slices.SortFunc(list, func(a, b found) int {
		switch {
		case jsLess(a.rel, b.rel):
			return -1
		case jsLess(b.rel, a.rel):
			return 1
		}
		return 0
	})
	files := make([]File, 0, len(list))
	var total int64
	for _, f := range list {
		info, err := os.Lstat(f.abs)
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			return nil, contentErr("%s changed while it was read", f.rel)
		}
		if info.Size() > MaxFileBytes {
			return nil, contentErr("%s is larger than %d bytes", f.rel, MaxFileBytes)
		}
		total += info.Size()
		if total > MaxTotalBytes {
			return nil, contentErr("the package is larger than %d bytes", MaxTotalBytes)
		}
		// The checks above are of the name; readRegularMode checks the open handle, so a
		// file swapped since then is refused, not read, and the mode recorded is the
		// handle's, the same file's as the bytes.
		data, mode, kind, err := readRegularMode(f.abs)
		switch kind {
		case readNotRegular:
			return nil, contentErr("%s changed while it was read", f.rel)
		case readTooLarge:
			return nil, contentErr("%s is larger than %d bytes", f.rel, MaxFileBytes)
		case readFailed:
			return nil, err
		}
		sum := sha256.Sum256(data)
		files = append(files, File{
			Path:       f.rel,
			Size:       int64(len(data)),
			SHA256:     hex.EncodeToString(sum[:]),
			Executable: mode.Perm()&0o111 != 0,
		})
	}
	return files, nil
}

func sortedFiles(files []File) []File {
	out := slices.Clone(files)
	slices.SortStableFunc(out, func(a, b File) int {
		switch {
		case jsLess(a.Path, b.Path):
			return -1
		case jsLess(b.Path, a.Path):
			return 1
		}
		return 0
	})
	return out
}

// CanonicalFileList is hash.ts `canonicalFileList`: one line per file, sorted by path,
// `<path>\0<x|->\0<sha256>\n`.
func CanonicalFileList(files []File) string {
	var b strings.Builder
	for _, f := range sortedFiles(files) {
		x := "-"
		if f.Executable {
			x = "x"
		}
		b.WriteString(f.Path + "\x00" + x + "\x00" + f.SHA256 + "\n")
	}
	return b.String()
}

// HashFiles is hash.ts `hashOfFiles`: `sha256:<hex>` of CanonicalFileList.
func HashFiles(files []File) string {
	sum := sha256.Sum256([]byte(CanonicalFileList(files)))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// ContentHash is hash.ts `hashTree`: the content hash of the package at root and its
// file list. The hash is the one ScadBuddy pins (`ai_plugin_packages`) and that
// backend/scadbuddy/hosted_plugins/bundle.py `content_hash` computes.
func ContentHash(root string) (string, []File, error) {
	files, err := ReadFiles(root)
	if err != nil {
		return "", nil, err
	}
	return HashFiles(files), files, nil
}

// Diff is hash.ts `FileDiff`: what a re-pin adds, removes and changes.
type Diff struct{ Added, Removed, Changed []string }

// DiffFiles is hash.ts `diffFiles`: a file is changed when its content or its
// executable bit differs.
func DiffFiles(before, after []File) Diff {
	old := map[string]File{}
	for _, f := range before {
		old[f.Path] = f
	}
	now := map[string]File{}
	for _, f := range after {
		now[f.Path] = f
	}
	var d Diff
	for _, f := range sortedFiles(after) {
		o, ok := old[f.Path]
		if !ok {
			d.Added = append(d.Added, f.Path)
		} else if o.SHA256 != f.SHA256 || o.Executable != f.Executable {
			d.Changed = append(d.Changed, f.Path)
		}
	}
	for _, f := range sortedFiles(before) {
		if _, ok := now[f.Path]; !ok {
			d.Removed = append(d.Removed, f.Path)
		}
	}
	return d
}

// PathError is unpack.ts `UnpackError` for a path: one an archive entry may not have.
type PathError struct{ Msg string }

func (e *PathError) Error() string { return e.Msg }

var drivePath = regexp.MustCompile(`^[A-Za-z]:`)

// EntryPath is unpack.ts `entryPath`: raw as a relative `/`-separated path ("" for the
// root), with "" and "." segments dropped. A NUL, a backslash, an absolute path and a
// ".." segment are a *PathError.
func EntryPath(raw string) (string, error) {
	switch {
	case strings.Contains(raw, "\x00"):
		return "", &PathError{jsJSONString(raw) + ": a path holds a NUL"}
	case strings.Contains(raw, `\`):
		return "", &PathError{raw + ": a path holds a backslash"}
	case strings.HasPrefix(raw, "/") || drivePath.MatchString(raw):
		return "", &PathError{raw + ": an absolute path"}
	}
	var segments []string
	for _, s := range strings.Split(raw, "/") {
		if s == "" || s == "." {
			continue
		}
		if s == ".." {
			return "", &PathError{raw + `: a path that leaves the archive ("..")`}
		}
		segments = append(segments, s)
	}
	return strings.Join(segments, "/"), nil
}

// rootMarks is unpack.ts `ROOT_MARKS`: what a plugin's root holds.
var rootMarks = []string{".claude-plugin", "skills", "commands", "agents", "hooks", ".mcp.json", "SKILL.md"}

// PluginRoot is unpack.ts `pluginRoot`: the plugin's directory inside an unpacked
// archive, relative to dir. It is "" (dir itself) when dir holds a plugin mark, or the
// one entry of dir when that is a directory and dir holds nothing else.
func PluginRoot(dir string) (string, error) {
	for _, m := range rootMarks {
		if _, err := os.Stat(filepath.Join(dir, m)); err == nil {
			return "", nil
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", err
	}
	if len(entries) == 1 && entries[0].IsDir() {
		return entries[0].Name(), nil
	}
	return "", nil
}
