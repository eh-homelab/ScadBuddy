package pluginpkg

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
)

// Frontmatter as vet.ts `frontmatter` reads it. The block is cut exactly where Claude
// Code cuts it (FM_CLI), and it must be one block mapping of plain keys at column 0,
// with no anchors, aliases, tags or repeated keys. The TypeScript code parses the block
// with the `yaml` package; this file reads the YAML forms a frontmatter block uses
// (plain, quoted and block scalars, block and flow sequences, nested mappings) without
// a YAML library. A form it does not read is a FrontmatterError, so the reader fails
// closed: it refuses what it cannot read, as vet.ts refuses what `yaml` rejects.

// FrontmatterError is a frontmatter block a plugin package may not have. Its message is
// vet.ts's; for invalid YAML the part after "frontmatter is not valid YAML: " is the
// `yaml` package's wording where this reader knows it.
type FrontmatterError struct{ Msg string }

func (e *FrontmatterError) Error() string { return e.Msg }

func refuseForm(reason string) *FrontmatterError {
	return &FrontmatterError{fmt.Sprintf(`frontmatter uses a YAML form a plugin package may not use (%s); write plain "key: value" lines`, reason)}
}

func notYAML(msg string) *FrontmatterError {
	return &FrontmatterError{"frontmatter is not valid YAML: " + msg}
}

var (
	fmCLI        = regexp.MustCompile(`^---` + jsSpace + `*\n((?s:.)*?)---` + jsSpace + `*\n?`)
	fmOpen       = regexp.MustCompile(`^---` + jsSpace + `*\n`)
	fmLines      = regexp.MustCompile(`^---[ \t]*\r?\n((?s:.)*?)\r?\n---[ \t]*(?:\r?\n|$)`)
	topLevelLine = regexp.MustCompile(`^(?:$|#|-(?:[ \t]|$)|[A-Za-z0-9_][A-Za-z0-9_.-]*:(?:[ \t]|$))`)
	keyLine      = regexp.MustCompile(`^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:[ \t]+(.*))?$`)
	lineBreak    = regexp.MustCompile(`\r?\n`)
)

// Frontmatter is a Markdown file's frontmatter: each top-level key's value as a list of
// strings, as vet.ts `frontmatter` gives it. A scalar is one item, a sequence one item
// per element, null none; an element that is not a string is its JSON.
type Frontmatter struct {
	Keys   []string
	Values map[string][]string
	// Lines holds each key's 1-based line in the file.
	Lines map[string]int
}

// Has reports whether the frontmatter sets key.
func (f *Frontmatter) Has(key string) bool {
	_, ok := f.Values[key]
	return ok
}

// Value is vet.ts `frontmatterValue`: the key's one string, when it has exactly one.
func (f *Frontmatter) Value(key string) (string, bool) {
	v := f.Values[key]
	if len(v) != 1 {
		return "", false
	}
	return v[0], true
}

// ParseFrontmatter is vet.ts `frontmatter`. It returns nil, nil when Claude Code would
// see no frontmatter, and a *FrontmatterError for a block a plugin package may not have.
func ParseFrontmatter(text string) (*Frontmatter, error) {
	body := strings.TrimPrefix(text, "\ufeff")
	m := fmCLI.FindStringSubmatchIndex(body)
	if m == nil {
		if fmOpen.MatchString(body) {
			return nil, refuseForm(`an opening "---" with no closing "---"`)
		}
		return nil, nil
	}
	block := body[m[2]:m[3]]
	firstLine := strings.Count(body[:m[2]], "\n") + 1
	lm := fmLines.FindStringSubmatch(body)
	if jsTrim(block) != "" || (lm != nil && jsTrim(lm[1]) != "") {
		if lm == nil || jsTrim(lm[1]) != jsTrim(block) {
			return nil, refuseForm(`a "---" that is not on a line of its own`)
		}
	}
	lines := lineBreak.Split(block, -1)
	for _, line := range lines {
		if strings.HasPrefix(line, " ") {
			continue
		}
		if !topLevelLine.MatchString(line) {
			return nil, refuseForm("the line " + jsJSONSlice(line, 40))
		}
	}
	p := &yamlReader{}
	doc := p.mapping(lines, firstLine, true)
	if p.err != nil {
		return nil, p.err
	}
	if p.form != nil {
		return nil, p.form
	}
	out := &Frontmatter{Values: map[string][]string{}, Lines: map[string]int{}}
	if doc == nil {
		return out, nil
	}
	for _, k := range doc.obj.keys {
		v := doc.obj.values[k]
		var items []string
		switch t := v.(type) {
		case nil:
			items = []string{}
		case []any:
			items = make([]string, len(t))
			for i, e := range t {
				items[i] = yamlItem(e)
			}
		default:
			items = []string{yamlItem(v)}
		}
		out.Keys = append(out.Keys, k)
		out.Values[k] = items
		out.Lines[k] = doc.lines[k]
	}
	return out, nil
}

// jsJSONSlice is JSON.stringify(s.slice(0, n)).
func jsJSONSlice(s string, n int) string {
	units := utf16.Encode([]rune(s))
	if len(units) <= n {
		return jsJSONString(s)
	}
	cut := units[:n]
	lone := ""
	if utf16.IsSurrogate(rune(cut[n-1])) && cut[n-1] < 0xdc00 {
		lone = fmt.Sprintf(`\u%04x`, cut[n-1])
		cut = cut[:n-1]
	}
	q := jsJSONString(string(utf16.Decode(cut)))
	return q[:len(q)-1] + lone + `"`
}

// yamlItem is vet.ts's `item`: a string as it is, anything else as its JSON.
func yamlItem(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return jsJSON(v)
}

// jsJSON is JSON.stringify of a value the reader built.
func jsJSON(v any) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case string:
		return jsJSONString(t)
	case bool:
		if t {
			return "true"
		}
		return "false"
	case float64:
		if math.IsInf(t, 0) || math.IsNaN(t) {
			return "null"
		}
		return jsNumber(t)
	case []any:
		parts := make([]string, len(t))
		for i, e := range t {
			parts[i] = jsJSON(e)
		}
		return "[" + strings.Join(parts, ",") + "]"
	case *object:
		parts := make([]string, 0, len(t.keys))
		for _, k := range t.keys {
			parts = append(parts, jsJSONString(k)+":"+jsJSON(t.values[k]))
		}
		return "{" + strings.Join(parts, ",") + "}"
	}
	return "null"
}

type yamlReader struct {
	err  *FrontmatterError // the first YAML error: it wins, as `doc.errors` is read first
	form *FrontmatterError // the first anchor, alias or tag
}

func (p *yamlReader) fail(msg string) {
	if p.err == nil {
		p.err = notYAML(msg)
	}
}

func (p *yamlReader) refuse(reason string) {
	if p.form == nil {
		p.form = refuseForm(reason)
	}
}

type yamlMap struct {
	obj   *object
	lines map[string]int
}

func indentOf(line string) int { return len(line) - len(strings.TrimLeft(line, " ")) }

func blankOrComment(line string) bool {
	t := strings.TrimLeft(line, " \t")
	return t == "" || strings.HasPrefix(t, "#")
}

// stripComment drops a YAML comment: a `#` at the start or after white space.
func stripComment(s string) string {
	for i := 0; i < len(s); i++ {
		if s[i] == '#' && (i == 0 || s[i-1] == ' ' || s[i-1] == '\t') {
			s = s[:i]
			break
		}
	}
	return strings.TrimRight(s, " \t")
}

// mapping reads lines (all at one indentation, already cut to it) as a block mapping.
// top is the frontmatter block itself, whose keys vet.ts holds to column 0.
func (p *yamlReader) mapping(lines []string, firstLine int, top bool) *yamlMap {
	type entry struct {
		key    string
		inline string
		more   []string
		line   int
	}
	var entries []*entry
	var cur *entry
	sawSeq := false
	for i, line := range lines {
		switch {
		case strings.HasPrefix(line, " ") || strings.HasPrefix(line, "\t"):
			if cur != nil {
				cur.more = append(cur.more, line)
			} else if !blankOrComment(line) {
				if k := keyLine.FindStringSubmatch(strings.TrimLeft(line, " ")); k != nil && top {
					p.refuse(`the key "` + k[1] + `" is not at column 0`)
				} else {
					p.fail("an indented line with no key above it")
				}
			}
		case line == "" || strings.HasPrefix(line, "#"):
			if cur != nil {
				cur.more = append(cur.more, "")
			}
		case line == "-" || strings.HasPrefix(line, "- ") || strings.HasPrefix(line, "-\t"):
			if cur != nil {
				cur.more = append(cur.more, line)
			} else {
				sawSeq = true
			}
		default:
			k := keyLine.FindStringSubmatch(line)
			if k == nil {
				p.fail("a line that is not a key")
				continue
			}
			if sawSeq {
				p.fail("a key after a sequence")
			}
			for _, e := range entries {
				if e.key == k[1] {
					p.fail("Map keys must be unique")
				}
			}
			cur = &entry{key: k[1], inline: k[2], line: firstLine + i}
			entries = append(entries, cur)
		}
	}
	if sawSeq && len(entries) == 0 {
		if p.err == nil {
			p.err = &FrontmatterError{"frontmatter is not a YAML mapping"}
		}
		return nil
	}
	if len(entries) == 0 {
		return nil
	}
	out := &yamlMap{obj: &object{values: map[string]any{}}, lines: map[string]int{}}
	for _, e := range entries {
		v := p.value(e.inline, e.more, e.line+1)
		out.obj.keys = append(out.obj.keys, e.key)
		out.obj.values[e.key] = v
		out.lines[e.key] = e.line
	}
	if !top {
		sortJSKeys(out.obj.keys)
	}
	return out
}

// value reads a mapping value: the text after `key:` on its line, and the lines below it
// (more indented, blank, or a sequence at the key's own indentation).
func (p *yamlReader) value(inline string, more []string, nextLine int) any {
	inline = strings.TrimLeft(inline, " \t")
	for len(more) > 0 && blankOrComment(more[len(more)-1]) {
		more = more[:len(more)-1]
	}
	if inline == "" || strings.HasPrefix(inline, "#") {
		return p.blockValue(more, nextLine)
	}
	switch inline[0] {
	case '&':
		p.refuse("an anchor")
		return p.value(afterProperty(inline), more, nextLine)
	case '*':
		p.refuse("an alias")
		return nil
	case '!':
		p.refuse("a tag")
		return p.value(afterProperty(inline), more, nextLine)
	case '|', '>':
		return p.blockScalar(inline, more)
	case '"', '\'':
		return p.quoted(inline, more)
	case '[', '{':
		text := inline
		for _, l := range more {
			text += "\n" + l
		}
		v, rest, ok := p.flow(text)
		if !ok {
			return nil
		}
		if stripComment(strings.TrimSpace(rest)) != "" {
			p.fail("Unexpected content after a flow collection")
		}
		return v
	case '@', '`':
		p.fail("Plain value cannot start with reserved character " + inline[:1])
		return nil
	case '%':
		p.fail("Plain value cannot start with directive indicator character %")
		return nil
	}
	if inline == "-" || strings.HasPrefix(inline, "- ") {
		p.fail("Unexpected block-seq-ind on same line with key")
		return nil
	}
	if inline == "?" || strings.HasPrefix(inline, "? ") {
		p.fail("Nested mappings are not allowed in compact mappings")
		return nil
	}
	return p.plain(stripComment(inline), more)
}

// afterProperty drops an anchor or tag (`&a`, `!t`) and the white space after it.
func afterProperty(s string) string {
	i := strings.IndexAny(s, " \t")
	if i < 0 {
		return ""
	}
	return strings.TrimLeft(s[i:], " \t")
}

// blockValue reads a value that starts on the line below its key: null, a block
// sequence, a nested mapping, or a plain scalar over several lines.
func (p *yamlReader) blockValue(more []string, nextLine int) any {
	first := -1
	for i, l := range more {
		if !blankOrComment(l) {
			first = i
			break
		}
	}
	if first < 0 {
		return nil
	}
	lead := strings.TrimLeft(more[first], " ")
	if lead == "-" || strings.HasPrefix(lead, "- ") || strings.HasPrefix(lead, "-\t") {
		return p.sequence(more[first:], indentOf(more[first]), nextLine+first)
	}
	if keyLine.MatchString(lead) {
		ind := indentOf(more[first])
		var cut []string
		for _, l := range more[first:] {
			if blankOrComment(l) {
				cut = append(cut, "")
				continue
			}
			if indentOf(l) < ind {
				p.fail("a line less indented than its mapping")
				return nil
			}
			cut = append(cut, l[ind:])
		}
		m := p.mapping(cut, nextLine+first, false)
		if m == nil {
			return nil
		}
		return m.obj
	}
	return p.plain("", more)
}

// sequence reads a block sequence whose `-` lines are at indentation ind.
func (p *yamlReader) sequence(lines []string, ind, firstLine int) any {
	out := []any{}
	var item []string
	itemLine := firstLine
	flush := func() {
		if item == nil {
			return
		}
		// An item is a value as a mapping value is: its first line after `- `, the
		// rest below it.
		head := strings.TrimLeft(item[0], " \t")
		if k := keyLine.FindStringSubmatch(head); k != nil {
			// `- key: value`: a mapping; its other keys are the lines below, aligned
			// with the first key.
			col := ind + 1 + (len(item[0]) - len(head))
			cut := []string{head}
			for _, l := range item[1:] {
				if blankOrComment(l) {
					cut = append(cut, "")
				} else if indentOf(l) < col {
					p.fail("a line less indented than its mapping")
					return
				} else {
					cut = append(cut, l[col:])
				}
			}
			if m := p.mapping(cut, itemLine, false); m != nil {
				out = append(out, m.obj)
			}
		} else {
			out = append(out, p.value(head, item[1:], itemLine+1))
		}
		item = nil
	}
	for i, l := range lines {
		if blankOrComment(l) {
			if item != nil {
				item = append(item, "")
			}
			continue
		}
		li := indentOf(l)
		rest := l[li:]
		switch {
		case li == ind && (rest == "-" || strings.HasPrefix(rest, "- ") || strings.HasPrefix(rest, "-\t")):
			flush()
			item = []string{strings.TrimPrefix(rest, "-")}
			itemLine = firstLine + i
		case li > ind && item != nil:
			item = append(item, l)
		default:
			p.fail("a sequence item that is not at the sequence's indentation")
			return nil
		}
	}
	flush()
	return out
}

// plain reads a plain scalar: first is its text on the key's line (comment dropped),
// more the lines below, folded with spaces.
func (p *yamlReader) plain(first string, more []string) any {
	if strings.Contains(first, ": ") || strings.Contains(first, ":\t") || strings.HasSuffix(first, ":") {
		p.fail("Nested mappings are not allowed in compact mappings")
		return nil
	}
	text := first
	multi := false
	blanks := 0
	for _, l := range more {
		t := strings.Trim(l, " \t")
		if t == "" {
			blanks++
			continue
		}
		if strings.HasPrefix(t, "#") {
			break
		}
		if indentOf(l) == 0 {
			p.fail("a plain scalar continued at column 0")
			return nil
		}
		t = stripComment(t)
		if strings.Contains(t, ": ") || strings.Contains(t, ":\t") || strings.HasSuffix(t, ":") {
			p.fail("Nested mappings are not allowed in compact mappings")
			return nil
		}
		switch {
		case text == "":
			text = t
		case blanks > 0:
			text += strings.Repeat("\n", blanks) + t
		default:
			text += " " + t
		}
		blanks = 0
		multi = true
	}
	if multi {
		return text
	}
	return resolvePlain(text)
}

var (
	yamlNull  = regexp.MustCompile(`^(?:~|[Nn]ull|NULL)?$`)
	yamlBool  = regexp.MustCompile(`^(?:[Tt]rue|TRUE|[Ff]alse|FALSE)$`)
	yamlInt   = regexp.MustCompile(`^[-+]?[0-9]+$`)
	yamlOct   = regexp.MustCompile(`^0o[0-7]+$`)
	yamlHex   = regexp.MustCompile(`^0x[0-9a-fA-F]+$`)
	yamlFloat = regexp.MustCompile(`^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$`)
	yamlInf   = regexp.MustCompile(`^[-+]?\.(?:inf|Inf|INF)$`)
	yamlNaN   = regexp.MustCompile(`^\.(?:nan|NaN|NAN)$`)
)

// resolvePlain is the YAML 1.2 core schema the `yaml` package applies to a plain scalar.
func resolvePlain(s string) any {
	switch {
	case yamlNull.MatchString(s):
		return nil
	case yamlBool.MatchString(s):
		return s[0] == 't' || s[0] == 'T'
	case yamlInt.MatchString(s), yamlFloat.MatchString(s):
		f, err := strconv.ParseFloat(s, 64)
		if err != nil && !math.IsInf(f, 0) {
			return s
		}
		return f
	case yamlOct.MatchString(s):
		n, err := strconv.ParseUint(s[2:], 8, 64)
		if err != nil {
			return s
		}
		return float64(n)
	case yamlHex.MatchString(s):
		n, err := strconv.ParseUint(s[2:], 16, 64)
		if err != nil {
			return s
		}
		return float64(n)
	case yamlInf.MatchString(s):
		if s[0] == '-' {
			return math.Inf(-1)
		}
		return math.Inf(1)
	case yamlNaN.MatchString(s):
		return math.NaN()
	}
	return s
}

var blockHeader = regexp.MustCompile(`^([|>])([1-9]?)([+-]?)([1-9]?)$`)

// blockScalar reads a literal (`|`) or folded (`>`) block scalar.
func (p *yamlReader) blockScalar(inline string, more []string) any {
	h := blockHeader.FindStringSubmatch(stripComment(inline))
	if h == nil {
		p.fail("Block scalar header includes extra characters")
		return nil
	}
	chomp := h[3]
	explicit := h[2] + h[4]
	ind := 0
	if explicit != "" {
		ind, _ = strconv.Atoi(explicit)
	}
	// more was cut of its trailing blank lines by value; a kept block needs them, so a
	// `+` block counts only what it has.
	var body []string
	for _, l := range more {
		if strings.Trim(l, " ") == "" {
			body = append(body, "")
			continue
		}
		if ind == 0 {
			ind = indentOf(l)
		}
		if indentOf(l) < ind {
			p.fail("a block scalar line less indented than its first")
			return nil
		}
		body = append(body, l[ind:])
	}
	var text string
	if h[1] == "|" {
		text = strings.Join(body, "\n")
	} else {
		var b strings.Builder
		prevText := false
		for i, l := range body {
			switch {
			case l == "":
				b.WriteString("\n")
				prevText = false
			case strings.HasPrefix(l, " ") || strings.HasPrefix(l, "\t"):
				if i > 0 {
					b.WriteString("\n")
				}
				b.WriteString(l)
				prevText = false
			default:
				if prevText {
					b.WriteString(" ")
				}
				b.WriteString(l)
				prevText = true
			}
		}
		text = b.String()
	}
	text = strings.TrimRight(text, "\n")
	switch {
	case text == "":
		return ""
	case chomp == "-":
		return text
	}
	return text + "\n"
}

// quoted reads a single- or double-quoted scalar that may run over several lines.
func (p *yamlReader) quoted(inline string, more []string) any {
	text := inline
	for _, l := range more {
		text += "\n" + l
	}
	s, rest, ok := p.quotedAt(text)
	if !ok {
		return nil
	}
	if stripComment(strings.TrimSpace(rest)) != "" {
		p.fail("Unexpected scalar at node end")
		return nil
	}
	return s
}

// quotedAt reads the quoted scalar text starts with, and returns what follows it.
func (p *yamlReader) quotedAt(text string) (string, string, bool) {
	q := text[0]
	var raw strings.Builder
	i := 1
	closed := false
	for i < len(text) {
		c := text[i]
		if q == '\'' && c == '\'' {
			if i+1 < len(text) && text[i+1] == '\'' {
				raw.WriteString("''")
				i += 2
				continue
			}
			closed = true
			i++
			break
		}
		if q == '"' && c == '\\' && i+1 < len(text) {
			raw.WriteByte(c)
			raw.WriteByte(text[i+1])
			i += 2
			continue
		}
		if q == '"' && c == '"' {
			closed = true
			i++
			break
		}
		raw.WriteByte(c)
		i++
	}
	if !closed {
		p.fail("Missing closing " + string(q) + "quote")
		return "", "", false
	}
	folded := foldQuoted(raw.String())
	if q == '\'' {
		return strings.ReplaceAll(folded, "''", "'"), text[i:], true
	}
	s, err := unescapeDouble(folded)
	if err != "" {
		p.fail(err)
		return "", "", false
	}
	return s, text[i:], true
}

// foldQuoted folds a quoted scalar's line breaks: one break is a space, each blank line
// a newline, and the white space around a break is dropped.
func foldQuoted(s string) string {
	lines := strings.Split(s, "\n")
	if len(lines) == 1 {
		return s
	}
	var b strings.Builder
	for i, l := range lines {
		switch {
		case i == 0:
			b.WriteString(strings.TrimRight(l, " \t"))
		case strings.Trim(l, " \t") == "" && i < len(lines)-1:
			b.WriteString("\n")
		default:
			t := strings.TrimLeft(l, " \t")
			if i < len(lines)-1 {
				t = strings.TrimRight(t, " \t")
			}
			if prev := lines[i-1]; strings.Trim(prev, " \t") != "" || i == 1 {
				b.WriteString(" ")
			}
			b.WriteString(t)
		}
	}
	return b.String()
}

func unescapeDouble(s string) (string, string) {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c != '\\' {
			b.WriteByte(c)
			continue
		}
		if i+1 >= len(s) {
			return "", "Invalid escape sequence \\"
		}
		i++
		switch e := s[i]; e {
		case '0':
			b.WriteByte(0)
		case 'a':
			b.WriteByte('\a')
		case 'b':
			b.WriteByte('\b')
		case 't', '\t':
			b.WriteByte('\t')
		case 'n':
			b.WriteByte('\n')
		case 'v':
			b.WriteByte('\v')
		case 'f':
			b.WriteByte('\f')
		case 'r':
			b.WriteByte('\r')
		case 'e':
			b.WriteByte(0x1b)
		case ' ', '"', '/', '\\':
			b.WriteByte(e)
		case 'N':
			b.WriteRune(0x85)
		case '_':
			b.WriteRune(0xa0)
		case 'L':
			b.WriteRune(0x2028)
		case 'P':
			b.WriteRune(0x2029)
		case 'x', 'u', 'U':
			n := map[byte]int{'x': 2, 'u': 4, 'U': 8}[e]
			if i+1+n > len(s) {
				return "", "Invalid escape sequence \\" + s[i:]
			}
			code, err := strconv.ParseUint(s[i+1:i+1+n], 16, 32)
			if err != nil {
				return "", "Invalid escape sequence \\" + s[i:i+1+n]
			}
			b.WriteRune(rune(code))
			i += n
		default:
			return "", "Invalid escape sequence \\" + string(e)
		}
	}
	return b.String(), ""
}

// flow reads a flow sequence or mapping at the start of text, and returns what follows.
func (p *yamlReader) flow(text string) (any, string, bool) {
	open := text[0]
	closer := byte(']')
	if open == '{' {
		closer = '}'
	}
	var items []any
	obj := &object{values: map[string]any{}}
	i := 1
	for {
		for i < len(text) && strings.IndexByte(" \t\n", text[i]) >= 0 {
			i++
		}
		if i >= len(text) {
			if open == '[' {
				p.fail("Flow sequence in block collection must be sufficiently indented and end with a ]")
			} else {
				p.fail("Flow map in block collection must be sufficiently indented and end with a }")
			}
			return nil, "", false
		}
		if text[i] == closer {
			i++
			break
		}
		// One entry: a scalar, a quoted scalar or a nested collection; in a mapping, or
		// as `key: value` in a sequence, a pair.
		key, n, ok := p.flowNode(text[i:], closer)
		if !ok {
			return nil, "", false
		}
		i += n
		for i < len(text) && strings.IndexByte(" \t\n", text[i]) >= 0 {
			i++
		}
		var val any
		pair := false
		if i < len(text) && text[i] == ':' {
			pair = true
			i++
			for i < len(text) && strings.IndexByte(" \t\n", text[i]) >= 0 {
				i++
			}
			if i < len(text) && text[i] != ',' && text[i] != closer {
				v, n, ok := p.flowNode(text[i:], closer)
				if !ok {
					return nil, "", false
				}
				val = v
				i += n
			}
		}
		switch {
		case open == '{':
			k := yamlKeyString(key)
			if !obj.has(k) {
				obj.keys = append(obj.keys, k)
			}
			obj.values[k] = val
		case pair:
			o := &object{keys: []string{yamlKeyString(key)}, values: map[string]any{yamlKeyString(key): val}}
			items = append(items, o)
		default:
			items = append(items, key)
		}
		for i < len(text) && strings.IndexByte(" \t\n", text[i]) >= 0 {
			i++
		}
		if i < len(text) && text[i] == ',' {
			i++
			continue
		}
		if i < len(text) && text[i] == closer {
			i++
			break
		}
		if i >= len(text) {
			continue // the loop's top reports the missing closer
		}
		p.fail("Missing , or : between flow collection items")
		return nil, "", false
	}
	if open == '{' {
		sortJSKeys(obj.keys)
		return obj, text[i:], true
	}
	if items == nil {
		items = []any{}
	}
	return items, text[i:], true
}

func yamlKeyString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return jsStringOfYAML(v)
}

func jsStringOfYAML(v any) string {
	switch t := v.(type) {
	case nil:
		return "null"
	case bool:
		if t {
			return "true"
		}
		return "false"
	case float64:
		return jsNumber(t)
	}
	return jsJSON(v)
}

// flowNode reads one node inside a flow collection; n is the bytes it took.
func (p *yamlReader) flowNode(text string, closer byte) (any, int, bool) {
	switch text[0] {
	case '[', '{':
		v, rest, ok := p.flow(text)
		return v, len(text) - len(rest), ok
	case '"', '\'':
		s, rest, ok := p.quotedAt(text)
		return s, len(text) - len(rest), ok
	case '&':
		p.refuse("an anchor")
		a := afterProperty(text)
		v, n, ok := p.flowNode(a, closer)
		return v, len(text) - len(a) + n, ok
	case '!':
		p.refuse("a tag")
		a := afterProperty(text)
		v, n, ok := p.flowNode(a, closer)
		return v, len(text) - len(a) + n, ok
	case '*':
		p.refuse("an alias")
	case '@', '`':
		p.fail("Plain value cannot start with reserved character " + text[:1])
		return nil, 0, false
	}
	// A plain scalar ends at `,`, the closer, a `: `, or a newline's fold.
	end := len(text)
	for j := 0; j < len(text); j++ {
		c := text[j]
		if c == ',' || c == closer || c == '[' || c == '{' || c == ']' || c == '}' {
			end = j
			break
		}
		if c == ':' && (j+1 == len(text) || strings.IndexByte(" \t\n,]}", text[j+1]) >= 0) {
			end = j
			break
		}
		if c == '#' && j > 0 && strings.IndexByte(" \t\n", text[j-1]) >= 0 {
			p.fail("Comments are not allowed inside a flow collection")
			return nil, 0, false
		}
	}
	words := strings.Fields(text[:end])
	return resolvePlain(strings.Join(words, " ")), end, true
}
