package settingscatalogue

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Sources are the four Bambu Studio files the catalogue is read from, at one release tag:
// src/libslic3r/PrintConfig.cpp, src/libslic3r/PrintConfig.hpp, src/slic3r/GUI/Tab.cpp and
// src/libslic3r/Preset.cpp.
type Sources struct {
	Version     string
	PrintConfig string
	PrintHeader string
	Tab         string
	Preset      string
}

// SourceFiles are the paths in Bambu Studio's tree of Sources' files, in field order.
var SourceFiles = []string{
	"src/libslic3r/PrintConfig.cpp",
	"src/libslic3r/PrintConfig.hpp",
	"src/slic3r/GUI/Tab.cpp",
	"src/libslic3r/Preset.cpp",
}

// Generate reads the catalogue from the sources. It refuses (an error) any form it cannot
// read in the parts it reads, so a release that changes them stops the regeneration rather
// than drop a field.
func Generate(src Sources) (Catalogue, error) {
	cfg := stripComments(src.PrintConfig)
	defs := &definitions{byKey: map[string]*Setting{}, aliases: map[string]string{}, consts: map[string]float64{}}
	for _, fn := range []string{"init_common_params", "init_fff_params"} {
		body, err := functionBody(cfg, "void PrintConfigDef::"+fn+"()")
		if err != nil {
			return Catalogue{}, err
		}
		if body, err = preprocess(body); err != nil {
			return Catalogue{}, fmt.Errorf("PrintConfigDef::%s: %w", fn, err)
		}
		if err := defs.read(body, cfg); err != nil {
			return Catalogue{}, fmt.Errorf("PrintConfigDef::%s: %w", fn, err)
		}
	}
	if err := readTab(stripComments(src.Tab), defs.byKey); err != nil {
		return Catalogue{}, fmt.Errorf("TabPrint::build: %w", err)
	}
	if err := readScopes(stripComments(src.Preset), stripComments(src.PrintHeader), cfg, defs.byKey); err != nil {
		return Catalogue{}, err
	}
	out := Catalogue{Version: src.Version, Source: SourceURL(src.Version)}
	for _, s := range defs.byKey {
		if s.Label == "" {
			s.Label = s.fullLabel
		}
		out.Settings = append(out.Settings, *s)
	}
	slices.SortFunc(out.Settings, func(a, b Setting) int { return strings.Compare(a.Key, b.Key) })
	return out, nil
}

// SourceURL is Bambu Studio's tree at the release tag of version.
func SourceURL(version string) string {
	return "https://github.com/bambulab/BambuStudio/tree/v" + version
}

// modes are ConfigOptionMode's values (src/libslic3r/Config.hpp). An option that sets none is
// comSimple, ConfigOptionDef's default there:
// https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/Config.hpp#L2400
var modes = map[string]string{"comSimple": "simple", "comAdvanced": "advanced", "comDevelop": "develop"}

// typeName is an option type's name: coFloatOrPercent is float_or_percent.
func typeName(co string) string {
	var b strings.Builder
	for i, r := range strings.TrimPrefix(co, "co") {
		if unicode.IsUpper(r) {
			if i > 0 {
				b.WriteByte('_')
			}
			r = unicode.ToLower(r)
		}
		b.WriteRune(r)
	}
	return b.String()
}

// stripComments blanks every // and /* */ comment, keeping newlines, and leaves string,
// character and raw string literals as they are.
func stripComments(src string) string {
	b := []byte(src)
	for i := 0; i < len(b); {
		switch {
		case b[i] == '/' && i+1 < len(b) && b[i+1] == '/':
			for i < len(b) && b[i] != '\n' {
				b[i] = ' '
				i++
			}
		case b[i] == '/' && i+1 < len(b) && b[i+1] == '*':
			for i < len(b) && !(b[i] == '*' && i+1 < len(b) && b[i+1] == '/') {
				if b[i] != '\n' {
					b[i] = ' '
				}
				i++
			}
			if i < len(b) {
				b[i], b[i+1] = ' ', ' '
				i += 2
			}
		case b[i] == '"' || b[i] == '\'':
			i = skipLiteral(b, i)
		default:
			i++
		}
	}
	return string(b)
}

// skipLiteral is the index after the literal that opens at i: a quoted one, or a raw string
// R"delim(…)delim" when an R precedes the quote.
func skipLiteral(b []byte, i int) int {
	if b[i] == '"' && i > 0 && b[i-1] == 'R' {
		open := i + 1
		for open < len(b) && b[open] != '(' {
			open++
		}
		end := ")" + string(b[i+1:open]) + `"`
		if j := strings.Index(string(b[open:]), end); j >= 0 {
			return open + j + len(end)
		}
		return len(b)
	}
	quote := b[i]
	for i++; i < len(b); i++ {
		switch b[i] {
		case '\\':
			i++
		case quote:
			return i + 1
		case '\n':
			return i
		}
	}
	return i
}

// matching is the index of the bracket that closes the one at open, skipping literals.
func matching(s string, open int) (int, error) {
	b := []byte(s)
	closer := map[byte]byte{'{': '}', '(': ')', '[': ']'}[b[open]]
	depth := 0
	for i := open; i < len(b); {
		switch b[i] {
		case '"', '\'':
			i = skipLiteral(b, i)
			continue
		case b[open]:
			depth++
		case closer:
			depth--
			if depth == 0 {
				return i, nil
			}
		}
		i++
	}
	return -1, fmt.Errorf("no %q closes the %q at offset %d", closer, b[open], open)
}

// functionBody is the text between the braces of the function whose definition starts with
// head.
func functionBody(src, head string) (string, error) {
	at := strings.Index(src, head)
	if at < 0 {
		return "", fmt.Errorf("no %q", head)
	}
	open := strings.IndexByte(src[at:], '{')
	if open < 0 {
		return "", fmt.Errorf("%q has no body", head)
	}
	open += at
	end, err := matching(src, open)
	if err != nil {
		return "", fmt.Errorf("%s: %w", head, err)
	}
	return src[open+1 : end], nil
}

// initializer is the text between the braces of `name … = {…}` or `name {…}`.
func initializer(src string, pattern *regexp.Regexp) (string, error) {
	at := pattern.FindStringIndex(src)
	if at == nil {
		return "", fmt.Errorf("no %s", pattern)
	}
	open := at[1] - 1
	end, err := matching(src, open)
	if err != nil {
		return "", err
	}
	return src[open+1 : end], nil
}

// preprocess drops the lines a false #if, #ifdef or #else branch holds. No macro is defined:
// #ifdef is false and #ifndef true; #if takes only 0 and 1. Any other directive is an error.
func preprocess(text string) (string, error) {
	lines := strings.Split(text, "\n")
	var live []bool // one per open #if: whether its current branch is kept
	on := func() bool { return !slices.Contains(live, false) }
	for i, line := range lines {
		directive := strings.TrimSpace(line)
		if !strings.HasPrefix(directive, "#") {
			if !on() {
				lines[i] = ""
			}
			continue
		}
		lines[i] = ""
		fields := strings.Fields(strings.TrimPrefix(directive, "#"))
		if len(fields) == 0 {
			continue
		}
		switch fields[0] {
		case "ifdef":
			live = append(live, false)
		case "ifndef":
			live = append(live, true)
		case "if":
			if len(fields) != 2 || (fields[1] != "0" && fields[1] != "1") {
				return "", fmt.Errorf("a directive the generator cannot read: %q", directive)
			}
			live = append(live, fields[1] == "1")
		case "else":
			if len(live) == 0 {
				return "", errors.New("#else with no #if")
			}
			live[len(live)-1] = !live[len(live)-1]
		case "endif":
			if len(live) == 0 {
				return "", errors.New("#endif with no #if")
			}
			live = live[:len(live)-1]
		default:
			return "", fmt.Errorf("a directive the generator cannot read: %q", directive)
		}
	}
	if len(live) > 0 {
		return "", errors.New("an #if with no #endif")
	}
	return strings.Join(lines, "\n"), nil
}

// literal reads the C++ string literal at the start of s (its prefix, u8 or L, already
// passed) and answers its text and the rest of s.
func literal(s string) (string, string, error) {
	if s == "" || s[0] != '"' {
		return "", s, errors.New("not a string literal")
	}
	var b strings.Builder
	for i := 1; i < len(s); i++ {
		c := s[i]
		switch c {
		case '"':
			return b.String(), s[i+1:], nil
		case '\n':
			return "", s, errors.New("a string literal with no end")
		case '\\':
			i++
			if i >= len(s) {
				return "", s, errors.New("a string literal with no end")
			}
			switch e := s[i]; e {
			case 'n':
				b.WriteByte('\n')
			case 't':
				b.WriteByte('\t')
			case 'r':
				b.WriteByte('\r')
			case '"', '\'', '\\', '?':
				b.WriteByte(e)
			case 'x':
				j := i + 1
				for j < len(s) && strings.IndexByte("0123456789abcdefABCDEF", s[j]) >= 0 {
					j++
				}
				v, err := strconv.ParseUint(s[i+1:j], 16, 8)
				if err != nil {
					return "", s, fmt.Errorf("escape \\x%s: %w", s[i+1:j], err)
				}
				b.WriteByte(byte(v))
				i = j - 1
			case 'u', 'U':
				n := map[byte]int{'u': 4, 'U': 8}[e]
				if i+n >= len(s) {
					return "", s, errors.New("a short \\u escape")
				}
				v, err := strconv.ParseUint(s[i+1:i+1+n], 16, 32)
				if err != nil {
					return "", s, fmt.Errorf("escape \\%c%s: %w", e, s[i+1:i+1+n], err)
				}
				b.WriteRune(rune(v))
				i += n
			default:
				return "", s, fmt.Errorf("escape \\%c", e)
			}
		default:
			b.WriteByte(c)
		}
	}
	return "", s, errors.New("a string literal with no end")
}

// wrappers are the translation markers a label is wrapped in; they return their argument.
var wrappers = map[string]bool{"L": true, "_L": true, "_u8L": true, "_": true}

// stringExpr reads an expression of string literals: adjacent or joined by +, each optionally
// in a translation marker (L("…")) and with a u8 or L prefix. ok is false for any other form.
func stringExpr(expr string) (string, bool) {
	var b strings.Builder
	s := strings.TrimSpace(expr)
	seen := false
	for s != "" {
		switch {
		case s[0] == '"':
			text, rest, err := literal(s)
			if err != nil {
				return "", false
			}
			b.WriteString(text)
			s, seen = rest, true
		case s[0] == '+' || s[0] == '(' || s[0] == ')' || unicode.IsSpace(rune(s[0])):
			s = s[1:]
		default:
			word := identifier(s)
			rest := s[len(word):]
			switch {
			case (word == "u8" || word == "L") && strings.HasPrefix(rest, `"`):
				s = rest
			case wrappers[word] && strings.HasPrefix(strings.TrimSpace(rest), "("):
				s = rest
			default:
				return "", false
			}
		}
	}
	return b.String(), seen
}

func identifier(s string) string {
	end := 0
	for end < len(s) {
		r, size := utf8.DecodeRuneInString(s[end:])
		if r != '_' && !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			break
		}
		end += size
	}
	return s[:end]
}

// stringList reads `{ "a", L("b") }`.
func stringList(expr string) ([]string, bool) {
	s := strings.TrimSpace(expr)
	if !strings.HasPrefix(s, "{") || !strings.HasSuffix(s, "}") {
		return nil, false
	}
	out := []string{}
	for _, item := range splitTop(s[1:len(s)-1], ',') {
		if strings.TrimSpace(item) == "" {
			continue
		}
		text, ok := stringExpr(item)
		if !ok {
			return nil, false
		}
		out = append(out, text)
	}
	return out, true
}

// literals are the string literals of an initializer list, in order.
func literals(list string) ([]string, error) {
	out := []string{}
	for _, item := range splitTop(list, ',') {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		text, ok := stringExpr(item)
		if !ok {
			return nil, fmt.Errorf("a list item the generator cannot read: %q", item)
		}
		out = append(out, text)
	}
	return out, nil
}

// splitTop splits s at sep where no bracket is open and no literal is.
func splitTop(s string, sep byte) []string {
	b := []byte(s)
	var parts []string
	depth, start := 0, 0
	for i := 0; i < len(b); {
		switch b[i] {
		case '"', '\'':
			i = skipLiteral(b, i)
			continue
		case '(', '{', '[':
			depth++
		case ')', '}', ']':
			depth--
		case sep:
			if depth == 0 {
				parts = append(parts, s[start:i])
				start = i + 1
			}
		}
		i++
	}
	return append(parts, s[start:])
}

var number = regexp.MustCompile(`^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?[fF]?$`)

// stmt is one C++ statement of a definition: a plain one (text, without its ;) or an if.
type stmt struct {
	text        string
	cond        string
	then, else_ []stmt
	isIf        bool
}

// statements reads the statements of s. Unmatched braces (a loop that a definition sits in)
// are skipped, as are the headers of for and while loops and whole switch statements.
func statements(s string) ([]stmt, error) {
	var out []stmt
	for {
		s = strings.TrimLeftFunc(s, unicode.IsSpace)
		if s == "" {
			return out, nil
		}
		one, rest, err := statement(s)
		if err != nil {
			return nil, err
		}
		out, s = append(out, one...), rest
	}
}

func statement(s string) ([]stmt, string, error) {
	s = strings.TrimLeftFunc(s, unicode.IsSpace)
	switch word := identifier(s); {
	case s == "":
		return nil, s, nil
	case s[0] == '}' || s[0] == ';':
		return nil, s[1:], nil
	case s[0] == '{':
		end, err := matching(s, 0)
		if err != nil {
			return nil, s[1:], nil // the block ends past this definition
		}
		inner, err := statements(s[1:end])
		return inner, s[end+1:], err
	case word == "if":
		cond, rest, err := parens(s[len(word):])
		if err != nil {
			return nil, s, err
		}
		st := stmt{isIf: true, cond: cond}
		if st.then, rest, err = branch(rest); err != nil {
			return nil, s, err
		}
		if trimmed := strings.TrimLeftFunc(rest, unicode.IsSpace); identifier(trimmed) == "else" {
			if st.else_, rest, err = branch(trimmed[len("else"):]); err != nil {
				return nil, s, err
			}
		}
		return []stmt{st}, rest, nil
	case word == "for" || word == "while":
		_, rest, err := parens(s[len(word):])
		return nil, rest, err
	case word == "switch":
		_, rest, err := parens(s[len(word):])
		if err != nil {
			return nil, s, err
		}
		rest = strings.TrimLeftFunc(rest, unicode.IsSpace)
		if !strings.HasPrefix(rest, "{") {
			return nil, s, errors.New("a switch with no block")
		}
		end, err := matching(rest, 0)
		if err != nil {
			return nil, "", nil
		}
		return nil, rest[end+1:], nil
	default:
		parts := splitTop(s, ';')
		if len(parts) == 1 {
			return []stmt{{text: strings.TrimSpace(s)}}, "", nil
		}
		return []stmt{{text: strings.TrimSpace(parts[0])}}, s[len(parts[0])+1:], nil
	}
}

// branch is an if's or an else's statement: a block or one statement.
func branch(s string) ([]stmt, string, error) {
	s = strings.TrimLeftFunc(s, unicode.IsSpace)
	if strings.HasPrefix(s, "{") {
		end, err := matching(s, 0)
		if err != nil {
			return nil, s, err
		}
		inner, err := statements(s[1:end])
		return inner, s[end+1:], err
	}
	return statement(s)
}

// parens is the text inside the parentheses that open s, and what follows them.
func parens(s string) (string, string, error) {
	s = strings.TrimLeftFunc(s, unicode.IsSpace)
	if !strings.HasPrefix(s, "(") {
		return "", s, errors.New("no ( where one was expected")
	}
	end, err := matching(s, 0)
	if err != nil {
		return "", s, err
	}
	return s[1:end], s[end+1:], nil
}

// definitions are the options read so far, with what the source names them by.
type definitions struct {
	byKey   map[string]*Setting
	aliases map[string]string // a variable that holds a definition (auto x = def = …), to its key
	consts  map[string]float64
}

var (
	addCall    = regexp.MustCompile(`(?:auto\s+(\w+)\s*=\s*)?\bdef\s*=\s*this->add(?:_nullable)?\(`)
	constDecl  = regexp.MustCompile(`(?:const|constexpr)\s+(?:int|float|double)\s+(\w+)\s*=\s*(-?[0-9.]+)[fF]?\s*;`)
	loopOver   = regexp.MustCompile(`for\s*\(\s*(?:const\s+)?auto\s*&\s*(\w+)\s*:\s*(\w+)\s*\)`)
	axisLoop   = regexp.MustCompile(`for\s*\(\s*const\s+AxisDefault\s*&\s*(\w+)\s*:\s*(\w+)\s*\)`)
	assign     = regexp.MustCompile(`(?s)^def->(\w+)\s*=\s*(.+)$`)
	pushBack   = regexp.MustCompile(`(?s)^def->(\w+)\.(?:push|emplace)_back\((.+)\)$`)
	keptField  = regexp.MustCompile(`^def->(?:label|full_label|tooltip|sidetext|enum_values|enum_labels|min|max|mode)\b`)
	appendFrom = regexp.MustCompile(`^append\(\s*def->(\w+)\s*,\s*(\w+)->(\w+)\s*\)$`)
	copyFrom   = regexp.MustCompile(`^(\w+)->(\w+)$`)
	rawCopy    = regexp.MustCompile(`^it_opt->second\.(\w+)$`)
	axisFormat = regexp.MustCompile(`(?s)^\(boost::format\((.+)\)\s*%\s*(\w+)\)\.str\(\)$`)
	keyEquals  = regexp.MustCompile(`^(\w+)\s*==\s*"(\w+)"$`)
	prefixOf   = regexp.MustCompile(`(\w+)\s*=\s*"(\w+)"\s*;`)
)

// instance is one option a definition makes: its key, and what the loop it sits in binds.
type instance struct {
	key   string
	vars  map[string]string // a loop variable's value (opt_key)
	axis  string            // the axis name of an axis loop
	upper string            // the axis loop's upper-case name variable (axis_upper)
	raw   *Setting          // it_opt->second: the option a filament override copies
}

// read takes each definition of a PrintConfigDef function body, in order. file is the whole
// PrintConfig.cpp, where a loop's key list is defined.
func (d *definitions) read(body, file string) error {
	for _, m := range constDecl.FindAllStringSubmatch(body, -1) {
		v, err := strconv.ParseFloat(m[2], 64)
		if err != nil {
			return fmt.Errorf("constant %s: %w", m[1], err)
		}
		d.consts[m[1]] = v
	}
	calls := addCall.FindAllStringSubmatchIndex(body, -1)
	for i, at := range calls {
		args, rest, err := parens(body[at[1]-1:])
		if err != nil {
			return err
		}
		end := len(body)
		if i+1 < len(calls) {
			end = calls[i+1][0]
		}
		segment := rest[:len(rest)-(len(body)-end)]
		parts := splitTop(args, ',')
		if len(parts) != 2 {
			return fmt.Errorf("an add the generator cannot read: %q", args)
		}
		instances, err := d.instances(strings.TrimSpace(parts[0]), body[:at[0]], file)
		if err != nil {
			return err
		}
		stmts, err := statements(segment)
		if err != nil {
			return fmt.Errorf("after %s: %w", strings.TrimSpace(parts[0]), err)
		}
		for _, in := range instances {
			// ConfigDef::add takes options[key], so a second add of a key goes on with the
			// first one's definition:
			// https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/libslic3r/Config.cpp#L333-L342
			s := d.byKey[in.key]
			if s == nil {
				s = &Setting{Key: in.key, Mode: "simple", EnumValues: []string{}, EnumLabels: []string{}}
			}
			switch co := strings.TrimSpace(parts[1]); {
			case strings.HasPrefix(co, "co") && identifier(co) == co:
				s.Type = typeName(co)
			case co == "it_opt->second.type" && in.raw != nil:
				s.Type = in.raw.Type
			default:
				return fmt.Errorf("option %s: a type the generator cannot read: %q", in.key, co)
			}
			if err := d.apply(s, stmts, in); err != nil {
				return fmt.Errorf("option %s: %w", in.key, err)
			}
			d.byKey[in.key] = s
		}
		if alias := match(body, at, 2); alias != "" {
			if len(instances) != 1 {
				return fmt.Errorf("variable %s holds a definition made in a loop", alias)
			}
			d.aliases[alias] = instances[0].key
		}
	}
	return nil
}

// match is submatch n of a FindAllStringSubmatchIndex match, or "".
func match(s string, at []int, n int) string {
	if at[n] < 0 {
		return ""
	}
	return s[at[n]:at[n+1]]
}

// instances are the options one add makes: one for a literal key, one per list item for a
// loop variable, and one per axis for "prefix" + axis.name. before is the body up to the add.
func (d *definitions) instances(key, before, file string) ([]instance, error) {
	if text, ok := stringExpr(key); ok {
		return []instance{{key: text}}, nil
	}
	if prefix, axisVar, found := strings.Cut(key, "+"); found {
		name, ok := stringExpr(prefix)
		loops := axisLoop.FindAllStringSubmatchIndex(before, -1)
		if !ok || len(loops) == 0 {
			return nil, fmt.Errorf("a key the generator cannot read: %q", key)
		}
		last := loops[len(loops)-1]
		variable, list := match(before, last, 2), match(before, last, 4)
		if strings.TrimSpace(axisVar) != variable+".name" {
			return nil, fmt.Errorf("a key the generator cannot read: %q", key)
		}
		axes, err := axisNames(before, list)
		if err != nil {
			return nil, err
		}
		upper := regexp.MustCompile(`std::string\s+(\w+)\s*=\s*boost::to_upper_copy<std::string>\(\s*` + variable + `\.name\s*\)`).
			FindStringSubmatch(before[last[1]:])
		if upper == nil {
			return nil, fmt.Errorf("the axis loop over %s names no upper-case axis", list)
		}
		out := []instance{}
		for _, a := range axes {
			out = append(out, instance{key: name + a, axis: a, upper: upper[1]})
		}
		return out, nil
	}
	loops := loopOver.FindAllStringSubmatchIndex(before, -1)
	if len(loops) == 0 || match(before, loops[len(loops)-1], 2) != key {
		return nil, fmt.Errorf("a key the generator cannot read: %q", key)
	}
	last := loops[len(loops)-1]
	list, header := match(before, last, 4), before[last[1]:]
	// The loop copies the option its key names without a prefix: extruder_raw_key is
	// opt_key.substr(opt_key.find(filament_prefix) + filament_prefix.length()).
	if !strings.Contains(header, key+".substr("+key+".find(filament_prefix) + filament_prefix.length())") ||
		!strings.Contains(header, "options.find(extruder_raw_key)") {
		return nil, fmt.Errorf("the loop over %s copies an option the generator cannot find", list)
	}
	prefix := ""
	for _, m := range prefixOf.FindAllStringSubmatch(header, -1) {
		if m[1] == "filament_prefix" {
			prefix = m[2]
		}
	}
	if prefix == "" {
		return nil, fmt.Errorf("the loop over %s names no filament_prefix", list)
	}
	text, err := initializer(file, regexp.MustCompile(`\b`+list+`\s*=\s*\{`))
	if err != nil {
		return nil, err
	}
	keys, err := literals(text)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", list, err)
	}
	out := []instance{}
	for _, k := range keys {
		_, after, found := strings.Cut(k, prefix)
		raw := d.byKey[after]
		if !found || raw == nil {
			return nil, fmt.Errorf("%s copies %q, which is not defined before it", k, after)
		}
		out = append(out, instance{key: k, vars: map[string]string{key: k}, raw: raw})
	}
	return out, nil
}

// axisNames are the names of the AxisDefault list an axis loop runs over: the first string
// of each { "x", … } entry.
func axisNames(before, list string) ([]string, error) {
	text, err := initializer(before, regexp.MustCompile(`std::vector<AxisDefault>\s+`+list+`\s*\{`))
	if err != nil {
		return nil, err
	}
	var out []string
	for _, entry := range splitTop(text, ',') {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		if !strings.HasPrefix(entry, "{") {
			return nil, fmt.Errorf("an axis entry the generator cannot read: %q", entry)
		}
		first := splitTop(strings.TrimSuffix(strings.TrimPrefix(entry, "{"), "}"), ',')[0]
		name, ok := stringExpr(first)
		if !ok {
			return nil, fmt.Errorf("an axis entry the generator cannot read: %q", entry)
		}
		out = append(out, name)
	}
	return out, nil
}

// apply runs a definition's statements on s, in order: a later assignment replaces an
// earlier one, and an if runs the branch its condition takes for this instance.
func (d *definitions) apply(s *Setting, stmts []stmt, in instance) error {
	for _, st := range stmts {
		if st.isIf {
			take, err := condition(st.cond, in)
			if err != nil {
				return err
			}
			branch := st.else_
			if take {
				branch = st.then
			}
			if err := d.apply(s, branch, in); err != nil {
				return err
			}
			continue
		}
		if err := d.field(s, st.text, in); err != nil {
			return err
		}
	}
	return nil
}

// condition reads a disjunction of `opt_key == "…"` tests on a loop variable.
func condition(cond string, in instance) (bool, error) {
	for _, term := range strings.Split(cond, "||") {
		m := keyEquals.FindStringSubmatch(strings.TrimSpace(term))
		value, bound := "", false
		if m != nil {
			value, bound = in.vars[m[1]]
		}
		if !bound {
			return false, fmt.Errorf("a condition the generator cannot read: %q", cond)
		}
		if value == m[2] {
			return true, nil
		}
	}
	return false, nil
}

// field applies one statement. A statement on a field the catalogue does not keep is passed
// over; one on a field it keeps, in a form this cannot read, is an error.
func (d *definitions) field(s *Setting, text string, in instance) error {
	if m := appendFrom.FindStringSubmatch(text); m != nil {
		from, err := d.copied(m[2], m[3])
		if err != nil {
			return err
		}
		switch m[1] {
		case "enum_values":
			s.EnumValues = append(s.EnumValues, from.EnumValues...)
		case "enum_labels":
			s.EnumLabels = append(s.EnumLabels, from.EnumLabels...)
		}
		return nil
	}
	if m := pushBack.FindStringSubmatch(text); m != nil {
		if m[1] != "enum_values" && m[1] != "enum_labels" {
			return nil
		}
		value, ok := stringExpr(m[2])
		if !ok {
			return fmt.Errorf("a %s item the generator cannot read: %q", m[1], m[2])
		}
		if m[1] == "enum_values" {
			s.EnumValues = append(s.EnumValues, value)
		} else {
			s.EnumLabels = append(s.EnumLabels, value)
		}
		return nil
	}
	m := assign.FindStringSubmatch(text)
	if m == nil {
		if keptField.MatchString(text) {
			return fmt.Errorf("a statement the generator cannot read: %q", text)
		}
		return nil
	}
	name, expr := m[1], strings.TrimSpace(m[2])
	var from *Setting
	if c := copyFrom.FindStringSubmatch(expr); c != nil && c[1] != "it_opt" {
		var err error
		if from, err = d.copied(c[1], c[2]); err != nil {
			return err
		}
	} else if c := rawCopy.FindStringSubmatch(expr); c != nil {
		if in.raw == nil {
			return fmt.Errorf("%s copies it_opt outside a loop", name)
		}
		from = in.raw
	}
	switch name {
	case "label", "full_label", "tooltip", "sidetext":
		var text string
		switch {
		case from != nil:
			text = map[string]string{"label": from.Label, "full_label": from.fullLabel, "tooltip": from.Tooltip, "sidetext": deref(from.Unit)}[name]
		case axisFormat.MatchString(expr) && in.axis != "":
			f := axisFormat.FindStringSubmatch(expr)
			format, ok := stringExpr(f[1])
			if !ok || f[2] != in.upper {
				return fmt.Errorf("a %s the generator cannot read: %q", name, expr)
			}
			text = strings.ReplaceAll(format, "%1%", strings.ToUpper(in.axis))
		default:
			var ok bool
			if text, ok = stringExpr(expr); !ok {
				return fmt.Errorf("a %s the generator cannot read: %q", name, expr)
			}
		}
		switch name {
		case "label":
			s.Label = text
		case "full_label":
			s.fullLabel = text
		case "tooltip":
			s.Tooltip = text
		case "sidetext":
			s.Unit = nil
			if text != "" {
				s.Unit = &text
			}
		}
	case "enum_values", "enum_labels":
		list, ok := []string(nil), false
		if from != nil {
			list, ok = from.EnumValues, true
			if name == "enum_labels" {
				list = from.EnumLabels
			}
		} else {
			list, ok = stringList(expr)
		}
		if !ok {
			return fmt.Errorf("an %s the generator cannot read: %q", name, expr)
		}
		list = slices.Clone(list)
		if name == "enum_values" {
			s.EnumValues = list
		} else {
			s.EnumLabels = list
		}
	case "min", "max":
		var v *float64
		if from != nil {
			v = from.Min
			if name == "max" {
				v = from.Max
			}
		} else {
			n, err := d.number(expr)
			if err != nil {
				return fmt.Errorf("%s: %w", name, err)
			}
			v = &n
		}
		if name == "min" {
			s.Min = v
		} else {
			s.Max = v
		}
	case "mode":
		if from != nil {
			s.Mode = from.Mode
			return nil
		}
		mode, ok := modes[expr]
		if !ok {
			return fmt.Errorf("a mode the generator cannot read: %q", expr)
		}
		s.Mode = mode
	}
	return nil
}

// copied is the definition a variable holds (x->field).
func (d *definitions) copied(variable, field string) (*Setting, error) {
	key, ok := d.aliases[variable]
	if !ok {
		return nil, fmt.Errorf("%s->%s names no definition the generator read", variable, field)
	}
	return d.byKey[key], nil
}

// number reads a numeric literal, a constant of the function, or either negated.
func (d *definitions) number(expr string) (float64, error) {
	if number.MatchString(expr) {
		return strconv.ParseFloat(strings.TrimRight(expr, "fF"), 64)
	}
	sign := 1.0
	name := expr
	if rest, ok := strings.CutPrefix(expr, "-"); ok {
		sign, name = -1, strings.TrimSpace(rest)
	}
	if v, ok := d.consts[name]; ok {
		return sign * v, nil
	}
	return 0, fmt.Errorf("a number the generator cannot read: %q", expr)
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

var (
	tabPage   = regexp.MustCompile(`add_options_page\(\s*L\(`)
	tabGroup  = regexp.MustCompile(`new_optgroup\(\s*L\(`)
	tabLine   = regexp.MustCompile(`(?:append_single_option_line|append_nozzle_scaled_option|append_multi_nozzle_auto_line|get_option)\(`)
	labelPath = regexp.MustCompile(`\blabel_path\s*=\s*`)
	tabAny    = regexp.MustCompile(tabPage.String() + `|` + tabGroup.String() + `|` + tabLine.String() + `|` + labelPath.String() + `|\bappend_line\(`)
)

// readTab sets each process option's page, group, order and wiki path from TabPrint::build,
// in the order it adds them. A key it adds twice keeps its first place.
func readTab(tab string, byKey map[string]*Setting) error {
	body, err := functionBody(tab, "void TabPrint::build()")
	if err != nil {
		return err
	}
	if body, err = preprocess(body); err != nil {
		return err
	}
	var page, group, linePath *string
	order := 0
	for _, at := range tabAny.FindAllStringIndex(body, -1) {
		call := body[at[0]:at[1]]
		rest := body[at[1]:]
		switch {
		case labelPath.MatchString(call):
			text, _, err := literalAt(rest)
			if err != nil {
				return fmt.Errorf("label_path: %w", err)
			}
			linePath = &text
		case strings.HasPrefix(call, "append_line("):
			linePath = nil
		case tabPage.MatchString(call) || tabGroup.MatchString(call):
			text, _, err := literalAt(rest)
			if err != nil {
				return fmt.Errorf("%s: %w", call, err)
			}
			if tabPage.MatchString(call) {
				page, group = &text, nil
			} else {
				group = &text
			}
		default:
			args, _, err := parens(body[at[1]-1:])
			if err != nil {
				return err
			}
			parts := splitTop(args, ',')
			if !strings.HasPrefix(call, "append_single_option_line") && !strings.HasPrefix(call, "get_option") {
				parts = parts[1:] // the lambdas take the group first
			}
			key, ok := stringExpr(parts[0])
			if !ok {
				continue // a key held in a variable: the project's own copies, or an Option
			}
			s := byKey[key]
			if s == nil {
				return fmt.Errorf("the tab adds %s, which PrintConfig.cpp does not define", key)
			}
			wiki := linePath // get_option's key is on a Line, whose label_path is its wiki path
			if !strings.HasPrefix(call, "get_option") && len(parts) > 1 {
				text, ok := stringExpr(parts[1])
				if !ok {
					return fmt.Errorf("%s: a wiki path the generator cannot read: %q", key, parts[1])
				}
				wiki = &text
			} else if !strings.HasPrefix(call, "get_option") {
				wiki = nil
			}
			if s.Order != nil {
				continue
			}
			n := order
			order++
			s.Page, s.Group, s.Order = page, group, &n
			if wiki != nil && *wiki != "" {
				w := *wiki
				s.Wiki = &w
			}
		}
	}
	return nil
}

// literalAt reads the string literal at the start of s, after spaces.
func literalAt(s string) (string, string, error) {
	return literal(strings.TrimLeftFunc(s, unicode.IsSpace))
}

// readScopes sets each option's scope: a key of Preset.cpp's s_Preset_print_options is
// object or region when PrintConfig.hpp's PrintObjectConfig or PrintRegionConfig holds it,
// else print; else filament for s_Preset_filament_options; else machine for the printer's
// keys (s_Preset_printer_options, s_Preset_machine_limits_options and the extruder keys,
// as Preset::printer_options joins them).
func readScopes(preset, header, cfg string, byKey map[string]*Setting) error {
	list := func(name string) ([]string, error) {
		text, err := initializer(preset, regexp.MustCompile(`static\s+std::vector<std::string>\s+`+name+`\s*\{`))
		if err != nil {
			return nil, err
		}
		if text, err = preprocess(text); err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		keys, err := literals(text)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		return keys, nil
	}
	class := func(name string) (map[string]bool, error) {
		at := regexp.MustCompile(`PRINT_CONFIG_CLASS_(?:DERIVED_)?DEFINE\(\s*` + name + `\s*,`).FindStringIndex(header)
		if at == nil {
			return nil, fmt.Errorf("PrintConfig.hpp defines no class %s", name)
		}
		end, err := matching(header, strings.IndexByte(header[at[0]:], '(')+at[0])
		if err != nil {
			return nil, err
		}
		members := map[string]bool{}
		for _, m := range regexp.MustCompile(`\(\(\s*[^,()]+(?:<[^>]*>)?\s*,\s*(\w+)\s*\)\)`).FindAllStringSubmatch(header[at[0]:end], -1) {
			members[m[1]] = true
		}
		if len(members) == 0 {
			return nil, fmt.Errorf("class %s has no options the generator can read", name)
		}
		return members, nil
	}
	process, err := list("s_Preset_print_options")
	if err != nil {
		return err
	}
	filament, err := list("s_Preset_filament_options")
	if err != nil {
		return err
	}
	printer, err := list("s_Preset_printer_options")
	if err != nil {
		return err
	}
	limits, err := list("s_Preset_machine_limits_options")
	if err != nil {
		return err
	}
	extruder, err := initializer(cfg, regexp.MustCompile(`m_extruder_option_keys\s*=\s*\{`))
	if err != nil {
		return err
	}
	nozzle, err := literals(extruder)
	if err != nil {
		return fmt.Errorf("m_extruder_option_keys: %w", err)
	}
	object, err := class("PrintObjectConfig")
	if err != nil {
		return err
	}
	region, err := class("PrintRegionConfig")
	if err != nil {
		return err
	}
	set := func(keys []string, scope func(string) string) error {
		for _, k := range keys {
			s := byKey[k]
			if s == nil {
				return fmt.Errorf("Preset.cpp lists %s, which PrintConfig.cpp does not define", k)
			}
			if s.Scope == nil {
				v := scope(k)
				s.Scope = &v
			}
		}
		return nil
	}
	fixed := func(v string) func(string) string { return func(string) string { return v } }
	if err := set(process, func(k string) string {
		switch {
		case object[k]:
			return ScopeObject
		case region[k]:
			return ScopeRegion
		}
		return ScopePrint
	}); err != nil {
		return err
	}
	if err := set(filament, fixed(ScopeFilament)); err != nil {
		return err
	}
	return set(slices.Concat(printer, limits, nozzle), fixed(ScopeMachine))
}
