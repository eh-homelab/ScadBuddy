package pluginpkg

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// The caps of agent/src/access/listings.ts `LISTING_CAPS` and agent/src/access/items.ts
// that vet.ts holds a package's names to.
const (
	// NameCap is LISTING_CAPS.name: a frontmatter name or hook event a review stores, in
	// UTF-16 code units.
	NameCap = 128
	// AliasKeyCap is items.ts `ALIAS_KEY_CAP`: the longest skill or subagent name.
	AliasKeyCap = 1024
	// ListingItemsBudget is vet.ts `LISTING_ITEMS_BUDGET`: the most bytes one package's
	// skill and subagent names may take in a turn's listing.
	ListingItemsBudget = 256 * 1024
	// HookURLCap is vet.ts `HOOK_URL_CAP`.
	HookURLCap = 2048
)

// absIn is path.resolve(root, rel) for a root that is already absolute and clean.
func absIn(root, rel string) string {
	if filepath.IsAbs(rel) {
		return filepath.Clean(rel)
	}
	return filepath.Join(root, filepath.FromSlash(rel))
}

// isInside is plugins.ts `isInside`: target is root or under it.
func isInside(root, target string) bool {
	return target == root || strings.HasPrefix(target, strings.TrimSuffix(root, string(filepath.Separator))+string(filepath.Separator))
}

// resolveIn is absIn with symbolic links resolved: the real path of rel under root
// (itself resolved), and whether that is inside root. A path that does not exist is
// taken as written, so a caller finds it missing.
func resolveIn(root, rel string) (string, bool) {
	p := absIn(root, rel)
	if !isInside(root, p) {
		return p, false
	}
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r, isInside(root, r)
	}
	return p, true
}

// realRoot is root made absolute, its symbolic links resolved.
func realRoot(root string) (string, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(abs)
}

// relTo is path.relative(root, target) for a target inside root, `/`-separated.
func relTo(root, target string) string {
	r, err := filepath.Rel(root, target)
	if err != nil || r == "." {
		return ""
	}
	return filepath.ToSlash(r)
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func isDir(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

func isFile(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.Mode().IsRegular()
}

// tooLarge reports whether the file at p is over MaxFileBytes, which hash.ts refuses.
func tooLarge(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.Size() > MaxFileBytes
}

var nonNameChar = regexp.MustCompile(`[^a-zA-Z0-9_-]`)

// RootSkillName is vet.ts `rootSkillName`: the name Claude Code gives a package root
// that is itself a skill. Each character outside [A-Za-z0-9_-] is "-", one per UTF-16
// code unit.
func RootSkillName(packageName string) string {
	return nonNameChar.ReplaceAllStringFunc(packageName, func(s string) string {
		return strings.Repeat("-", jsLen(s))
	})
}

// named keeps the first path given for each name, in the order names were added.
type named struct {
	names []string
	paths map[string]string
}

func (n *named) add(name, p string) {
	if n.paths == nil {
		n.paths = map[string]string{}
	}
	if _, ok := n.paths[name]; ok {
		return
	}
	n.names = append(n.names, name)
	n.paths[name] = p
}

func trimEntry(s string) string {
	for strings.HasPrefix(s, "./") {
		s = strings.TrimLeft(s[1:], "/")
	}
	return strings.TrimRight(s, "/")
}

// skillDirs is vet.ts `skillDirs`: each skill's name to its directory relative to root
// ("." for a package that is one skill).
func skillDirs(root string, m *object, fallbackName string) *named {
	pkgName := fallbackName
	if s, ok := asString(m.get("name")); ok {
		pkgName = s
	} else if pkgName == "" {
		pkgName = filepath.Base(root)
	}
	rootName := RootSkillName(pkgName)
	dirs := []string{"skills"}
	declared := m.get("skills")
	list, isArr := declared.([]any)
	if !isArr {
		list = []any{declared}
	}
	for _, d := range list {
		if s, ok := d.(string); ok {
			dirs = append(dirs, s)
		}
	}
	out := &named{}
	add := func(name, dir string) {
		r := relTo(root, dir)
		if r == "" {
			r = "."
		}
		out.add(name, r)
	}
	for _, d := range dirs {
		dir := trimEntry(d)
		if dir == "" {
			dir = "."
		}
		abs := absIn(root, dir)
		if _, in := resolveIn(root, dir); !in || !isDir(abs) {
			continue
		}
		if dir != "skills" && isFile(filepath.Join(abs, "SKILL.md")) {
			if dir == "." {
				add(rootName, abs)
			} else {
				add(filepath.Base(abs), abs)
			}
			continue
		}
		entries, err := os.ReadDir(abs)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if _, in := resolveIn(root, filepath.Join(abs, e.Name(), "SKILL.md")); in && e.IsDir() && isFile(filepath.Join(abs, e.Name(), "SKILL.md")) {
				add(e.Name(), filepath.Join(abs, e.Name()))
			}
		}
	}
	if _, in := resolveIn(root, "SKILL.md"); in && !truthy(declared) && !exists(filepath.Join(root, "skills")) && isFile(filepath.Join(root, "SKILL.md")) {
		add(rootName, root)
	}
	return out
}

// markdownFiles is vet.ts `markdownFiles`: each Markdown item's name (a nested one
// `<dir>:<name>` when recursive) to its file relative to root.
func markdownFiles(root string, value any, fallback string, recursive bool) *named {
	entries := eachDeclared(value)
	if isUndefined(value) {
		entries = []any{fallback}
	}
	out := &named{}
	for _, entry := range entries {
		s, ok := entry.(string)
		if !ok {
			continue
		}
		rel := trimEntry(s)
		abs := absIn(root, rel)
		if _, in := resolveIn(root, rel); abs == root || !in || !exists(abs) {
			continue
		}
		if !isDir(abs) {
			if isFile(abs) && strings.HasSuffix(rel, ".md") {
				out.add(path.Base(strings.TrimSuffix(rel, ".md")), relTo(root, abs))
			}
			continue
		}
		var walkDir func(dir, prefix string)
		walkDir = func(dir, prefix string) {
			list, err := os.ReadDir(dir)
			if err != nil {
				return
			}
			for _, e := range list {
				if e.Type().IsRegular() && strings.HasSuffix(e.Name(), ".md") {
					out.add(prefix+strings.TrimSuffix(e.Name(), ".md"), relTo(root, filepath.Join(dir, e.Name())))
				} else if e.IsDir() && recursive {
					walkDir(filepath.Join(dir, e.Name()), prefix+e.Name()+":")
				}
			}
		}
		walkDir(abs, "")
	}
	return out
}

// InlineCommandAt is vet.ts `inlineCommandAt`: where a manifest's inline command lives.
func InlineCommandAt(name string) string { return ".claude-plugin/plugin.json#commands." + name }

// commandFiles is vet.ts `commandFiles`.
func commandFiles(root string, m *object) *named {
	inline, ok := asObject(m.get("commands"))
	if !ok {
		return markdownFiles(root, m.get("commands"), "commands", false)
	}
	out := &named{}
	for _, k := range inline.keys {
		out.add(k, InlineCommandAt(k))
	}
	return out
}

func readText(root, rel string) (string, bool) {
	// Only a regular file within the cap is opened: a FIFO would block the read.
	p, in := resolveIn(root, rel)
	if !in || !isFile(p) || tooLarge(p) {
		return "", false
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return "", false
	}
	return decodeUTF8(data), true
}

// frontmatterValue is vet.ts `frontmatterValue`.
func frontmatterValue(text string, ok bool, key string) (string, bool) {
	if !ok {
		return "", false
	}
	fm, err := ParseFrontmatter(text)
	if err != nil || fm == nil {
		return "", false
	}
	return fm.Value(key)
}

// Item is one skill, command or subagent of a package.
type Item struct {
	// Name is the name Claude Code gives it, without the `<plugin>:` prefix: a skill's
	// directory name, a command's file name, a nested subagent's `<dir>:<name>`.
	Name string
	// Path is where it lives, relative to the root: a skill's directory ("." when the
	// root is the skill), a command's or subagent's file, or InlineCommandAt(Name).
	Path string
	// DeclaredName is its frontmatter `name`, when that is one string. Claude Code also
	// calls a skill or subagent by it.
	DeclaredName string
	// Description is its frontmatter `description` (for an inline command, the
	// manifest's), when that is one string; "" when there is none.
	Description string
}

type itemsRead struct {
	skills   []Item
	commands []Item
	agents   []Item
	// declared is vet.ts `PackageItems.declared`: `<kind>:<frontmatter name>` to the ids
	// of the items that declare it.
	declared     *named
	declaredIDs  map[string][]string
	itemIDs      []string // `skill:<name>` (skills and commands as one) then `subagent:<name>`
	longNames    []problemAt
	skillNames   []string
	subagentKeys []string
}

type problemAt struct {
	file string
	msg  string
}

// readItems is vet.ts `itemsOf`.
func readItems(root string, m *object, fallbackName string) *itemsRead {
	out := &itemsRead{declared: &named{}, declaredIDs: map[string][]string{}}
	skillSeen := map[string]bool{}
	alias := func(file string, declared string, ok bool, id, kind string) {
		if !ok || kind+declared == id {
			return
		}
		if jsLen(declared) > NameCap {
			out.longNames = append(out.longNames, problemAt{file, fmt.Sprintf(`%s: frontmatter "name" is longer than %d characters`, file, NameCap)})
		}
		key := kind + declared
		out.declared.add(key, "")
		out.declaredIDs[key] = append(out.declaredIDs[key], id)
	}
	dirs := skillDirs(root, m, fallbackName)
	for _, name := range dirs.names {
		dir := dirs.paths[name]
		file := path.Join(dir, "SKILL.md")
		text, ok := readText(root, file)
		it := Item{Name: name, Path: dir}
		it.Description, _ = frontmatterValue(text, ok, "description")
		dn, dok := frontmatterValue(text, ok, "name")
		if dok {
			it.DeclaredName = dn
		}
		out.skills = append(out.skills, it)
		if !skillSeen[name] {
			skillSeen[name] = true
			out.skillNames = append(out.skillNames, name)
		}
		alias(file, dn, dok, "skill:"+name, "skill:")
	}
	inline, _ := asObject(m.get("commands"))
	cmds := commandFiles(root, m)
	for _, name := range cmds.names {
		at := cmds.paths[name]
		it := Item{Name: name, Path: at}
		var text string
		var ok bool
		var def any = undefined
		if inline != nil {
			def = inline.get(name)
		}
		if d, isObj := asObject(def); isObj {
			text, ok = asString(d.get("content"))
			if desc, isStr := asString(d.get("description")); isStr {
				it.Description = desc
			} else {
				it.Description, _ = frontmatterValue(text, ok, "description")
			}
		} else {
			text, ok = readText(root, at)
			it.Description, _ = frontmatterValue(text, ok, "description")
		}
		out.commands = append(out.commands, it)
		if !skillSeen[name] {
			skillSeen[name] = true
			out.skillNames = append(out.skillNames, name)
		}
	}
	agents := markdownFiles(root, m.get("agents"), "agents", true)
	for _, name := range agents.names {
		file := agents.paths[name]
		text, ok := readText(root, file)
		it := Item{Name: name, Path: file}
		it.Description, _ = frontmatterValue(text, ok, "description")
		dn, dok := frontmatterValue(text, ok, "name")
		if dok {
			it.DeclaredName = dn
		}
		out.agents = append(out.agents, it)
		out.subagentKeys = append(out.subagentKeys, name)
		alias(file, dn, dok, "subagent:"+name, "subagent:")
	}
	for _, n := range out.skillNames {
		out.itemIDs = append(out.itemIDs, "skill:"+n)
	}
	for _, n := range out.subagentKeys {
		out.itemIDs = append(out.itemIDs, "subagent:"+n)
	}
	return out
}

// listingProblems is vet.ts `listingProblems`.
func (r *itemsRead) listingProblems() (long string, large string) {
	n := 0
	names := slices.Concat(r.skillNames, r.subagentKeys)
	for _, k := range r.declared.names {
		names = append(names, k[strings.Index(k, ":")+1:])
	}
	for _, name := range names {
		if jsLen(name) > AliasKeyCap {
			n++
		}
	}
	if n == 1 {
		long = fmt.Sprintf("1 skill or subagent name is longer than %d characters", AliasKeyCap)
	} else if n > 1 {
		long = fmt.Sprintf("%d skill or subagent names are longer than %d characters", n, AliasKeyCap)
	}
	if size := r.listedSize(); size > ListingItemsBudget {
		large = fmt.Sprintf("its skill and subagent names take %d bytes of a turn's listing, more than %d", size, ListingItemsBudget)
	}
	return long, large
}

// listedSize is vet.ts `listedItemsSize`: the UTF-8 bytes of
// JSON.stringify({ items, aliases }).
func (r *itemsRead) listedSize() int {
	var b strings.Builder
	b.WriteString(`{"items":[`)
	for i, id := range r.itemIDs {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(jsJSONString(id))
	}
	b.WriteString(`],"aliases":{`)
	for i, k := range r.declared.names {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(jsJSONString(k) + ":[")
		for j, id := range r.declaredIDs[k] {
			if j > 0 {
				b.WriteByte(',')
			}
			b.WriteString(jsJSONString(id))
		}
		b.WriteByte(']')
	}
	b.WriteString("}}")
	return len(b.String())
}
