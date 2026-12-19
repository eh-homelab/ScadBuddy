package pluginpkg

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// Vet follows two TypeScript files: agent/src/harness/plugins.ts `pluginProblems`, the
// rules for any local plugin (no command hooks, no hooks modules, no stdio or bundled MCP
// servers, no LSP servers, no monitors), and agent/src/plugins/packages/vet.ts
// `vetPackage`, the rules a package fetched from the network gets as well (dynamic
// context injection, frontmatter keys, built-in tools, `$` in MCP servers and http
// hooks, hook events, names, manifest keys). Each Finding's message is the TypeScript
// problem text, so a caller can show or compare it as ScadBuddy does.

// KnownHookEvents is the SDK's HOOK_EVENTS (@anthropic-ai/claude-agent-sdk, the version
// agent/package.json pins): a hook event outside it is CheckUnknownHookEvent.
var KnownHookEvents = []string{
	"PreToolUse", "PostToolUse", "PostToolUseFailure", "PostToolBatch", "Notification",
	"UserPromptSubmit", "UserPromptExpansion", "SessionStart", "SessionEnd", "Stop",
	"StopFailure", "Interrupt", "SubagentStart", "SubagentStop", "PreCompact", "PostCompact",
	"PreModelSwitch", "PostModelSwitch", "PermissionRequest", "PermissionDenied", "Setup",
	"TeammateIdle", "TaskCreated", "TaskCompleted", "Elicitation", "ElicitationResult",
	"ConfigChange", "WorktreeCreate", "WorktreeRemove", "InstructionsLoaded", "CwdChanged",
	"FileChanged", "DirectoryAdded", "MessageDisplay", "PreSkillShellCommand",
}

// PackageHookEvents is vet.ts `PACKAGE_HOOK_EVENTS`: the hook events a package may use.
var PackageHookEvents = []string{
	"SessionStart", "SessionEnd", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure",
	"Notification", "Stop", "StopFailure", "SubagentStart", "SubagentStop", "PreCompact",
	"PostCompact",
}

// ReservedPluginNames is agent/src/plugins/registry.ts `RESERVED_PLUGIN_NAMES`.
var ReservedPluginNames = []string{
	"scadbuddy", "claude", "anthropic", "plugin", "workspace", "computer-use",
	"claude-in-chrome", "claude-device", "hearthbot", "remote-devices", "webagent",
	"claude-code-remote", "ide",
}

var (
	// SafeNameRE is vet.ts `SAFE_NAME_RE`: the least a package name must be.
	SafeNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	// PluginNameRE is registry.ts `PLUGIN_NAME_RE`.
	PluginNameRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,30}[a-z0-9]$`)

	bundleRE        = regexp.MustCompile(`(?i)^https?://|\.(mcpb|dxt)$`)
	injectionInline = regexp.MustCompile(`(?:^|` + jsSpace + `)!` + "`")
	injectionBlock  = regexp.MustCompile("(```|~~~)!")
	mcpToolRE       = regexp.MustCompile(`^mcp__[A-Za-z0-9_-]+(?:__[A-Za-z0-9_*-]+)?$`)
	builtinBaseRE   = regexp.MustCompile(`^[A-Z][A-Za-z]*$`)
	parenSuffixRE   = regexp.MustCompile(`\([^\n\r\x{2028}\x{2029}]*\)$`)
)

var (
	hooksFileKeys        = []string{"$schema", "description", "hooks"}
	nonCommandHookTypes  = []string{"http", "mcp_tool", "prompt", "agent"}
	remoteMCPTypes       = []string{"http", "sse"}
	unsupportedManifest  = []string{"dependencies", "userConfig", "channels", "settings", "workflows"}
	refusedFrontmatter   = []string{"hooks", "mcpServers", "permissionMode"}
	frontmatterToolsKeys = []string{"allowed-tools", "tools"}
)

// Finding is one problem a check found.
type Finding struct {
	Check CheckID
	// Fatal is set for a problem no admin approval may allow in ScadBuddy (CheckInfo).
	Fatal bool
	// Path is the file the problem is in, relative to the root and `/`-separated; ""
	// when it is about the package as a whole.
	Path string
	// Line is the 1-based line in Path, when it is known; else 0.
	Line int
	// Message is the TypeScript problem text.
	Message string
}

// Endpoint is vet.ts `Endpoint`: a URL the package declares (an http hook's or an MCP
// server's), which ScadBuddy puts through its egress check.
type Endpoint struct{ What, URL string }

// Result is what Vet found.
type Result struct {
	// Name is the package's usable name: plugin.json `name`, else the fallback; "" when
	// it has none or the name is not SafeNameRE.
	Name     string
	Findings []Finding
	// Endpoints lists every URL the package declares, whatever the checks found.
	Endpoints []Endpoint
	// BuiltinTools is vet.ts `builtin_tools`: the Claude Code built-ins its skills,
	// commands and subagents name, sorted.
	BuiltinTools []string
}

// Problems is the findings' messages, as vet.ts `Vetting.problems`.
func (r *Result) Problems() []string {
	out := make([]string, len(r.Findings))
	for i, f := range r.Findings {
		out[i] = f.Message
	}
	return out
}

// FatalProblems is the messages of the fatal findings, as vet.ts `Vetting.fatal`.
func (r *Result) FatalProblems() []string {
	var out []string
	for _, f := range r.Findings {
		if f.Fatal {
			out = append(out, f.Message)
		}
	}
	return out
}

// Options are Vet's settings. The zero value runs every check.
type Options struct {
	Checks Checks
	// FallbackName is the package's name when plugin.json has none (vet.ts
	// `fallbackName`); "" for none.
	FallbackName string
}

type vetter struct {
	root   string
	checks Checks
	res    *Result
	seen   map[string]bool
	json   map[string]any
}

func (v *vetter) add(id CheckID, file string, line int, msg string) {
	if !v.checks.Enabled(id) || v.seen[msg] {
		return
	}
	v.seen[msg] = true
	info, _ := checkInfo(id)
	v.res.Findings = append(v.res.Findings, Finding{Check: id, Fatal: info.Fatal, Path: file, Line: line, Message: msg})
}

// wherePath is the file a `where` of plugins.ts names.
func wherePath(where string) string {
	if strings.HasPrefix(where, "plugin.json ") {
		return ".claude-plugin/plugin.json"
	}
	return path.Clean(strings.ReplaceAll(where, `\`, "/"))
}

// readJSON is plugins.ts `readJson`; a file is read and reported once.
func (v *vetter) readJSON(rel string, required bool) any {
	key := fmt.Sprintf("%t\x00%s", required, rel)
	if val, ok := v.json[key]; ok {
		return val
	}
	val := v.readJSONOnce(rel, required)
	v.json[key] = val
	return val
}

func (v *vetter) readJSONOnce(rel string, required bool) any {
	// A path inside the root that a symbolic link takes outside it is outside too, and
	// it is not read.
	file, in := resolveIn(v.root, rel)
	if !in {
		v.add(CheckOutsidePlugin, "", 0, rel+" is outside the plugin")
		return undefined
	}
	shown := relTo(v.root, absIn(v.root, rel))
	if !exists(file) {
		if required {
			v.add(CheckDeclaredMissing, shown, 0, rel+" is declared but missing")
		}
		return undefined
	}
	// A directory is "not valid JSON", as readJson's readFileSync throws EISDIR.
	if isDir(file) {
		v.add(CheckInvalidJSON, shown, 0, rel+" is not valid JSON")
		return undefined
	}
	// readRegular opens only a regular file within the cap, decided on the handle: a FIFO
	// would block the read. The walk (listFiles) reports a special file.
	data, kind, err := readRegular(file)
	switch kind {
	case readNotRegular:
		return undefined
	case readTooLarge:
		v.add(CheckFileTooLarge, shown, 0, fmt.Sprintf("%s is larger than %d bytes", shown, MaxFileBytes))
		return undefined
	}
	var val any
	if err == nil {
		val, err = parseJSON([]byte(decodeUTF8(data)))
	}
	if err != nil {
		v.add(CheckInvalidJSON, shown, 0, rel+" is not valid JSON")
		return undefined
	}
	return val
}

// hookEvents is plugins.ts `hookEvents`.
func hookEvents(config any) (bool, any) {
	o, ok := asObject(config)
	if !ok {
		return false, config
	}
	for _, k := range append([]string{"modules"}, hooksFileKeys...) {
		if o.has(k) {
			if !o.has("hooks") {
				return true, &object{values: map[string]any{}}
			}
			return true, o.get("hooks")
		}
	}
	return false, config
}

func asList(v any) []any {
	if a, ok := v.([]any); ok {
		return a
	}
	return []any{v}
}

func noCommand(o *object) bool {
	c := o.get("command")
	return isUndefined(c) || c == nil
}

// checkHooksConfig is plugins.ts `checkHooksConfig`.
func (v *vetter) checkHooksConfig(config any, where string) {
	if isUndefined(config) {
		return
	}
	file := wherePath(where)
	if o, ok := asObject(config); ok && o.has("modules") {
		v.add(CheckHooksModule, file, 0, where+": names a hooks module, which runs JavaScript inside Claude Code")
	}
	isFile, events := hookEvents(config)
	if o, ok := asObject(config); isFile && ok {
		for _, k := range o.keys {
			if k != "modules" && !slices.Contains(hooksFileKeys, k) {
				v.add(CheckHooksFileKey, file, 0, fmt.Sprintf(`%s: a hooks file may not set "%s"`, where, k))
			}
		}
	}
	ev, ok := asObject(events)
	if !ok {
		v.add(CheckHooksNotObject, file, 0, where+": hooks are not an object")
		return
	}
	for _, event := range ev.keys {
		if !slices.Contains(KnownHookEvents, event) {
			v.add(CheckUnknownHookEvent, file, 0, fmt.Sprintf(`%s: "%s" is not a Claude Code hook event`, where, event))
		}
		for _, group := range asList(ev.values[event]) {
			var handlers any = undefined
			if g, ok := asObject(group); ok {
				handlers = g.get("hooks")
			}
			for _, h := range asList(handlers) {
				var typ any = undefined
				if ho, ok := asObject(h); ok {
					typ = ho.get("type")
				}
				t, isStr := typ.(string)
				if !isStr || !slices.Contains(nonCommandHookTypes, t) {
					what := "command"
					if isStr {
						what = `"` + t + `"`
					}
					v.add(CheckCommandHook, file, 0, fmt.Sprintf("%s: %s has a %s hook", where, event, what))
				}
			}
		}
	}
}

// mcpServersOf is the server map of an MCP config: `.mcp.json` wraps it in
// `mcpServers`; a manifest path or inline value is the map itself.
func mcpServersOf(m any) any {
	if o, ok := asObject(m); ok {
		if s, ok := asObject(o.get("mcpServers")); ok {
			return s
		}
	}
	return m
}

// checkMcpMap is plugins.ts `checkMcpMap`.
func (v *vetter) checkMcpMap(m any, where string) {
	if isUndefined(m) {
		return
	}
	file := wherePath(where)
	servers, ok := asObject(mcpServersOf(m))
	if !ok {
		v.add(CheckMCPNotObject, file, 0, where+": MCP servers are not an object")
		return
	}
	for _, name := range servers.keys {
		if !isRemoteServer(servers.values[name]) {
			v.add(CheckStdioMCPServer, file, 0, fmt.Sprintf(`%s: MCP server "%s" is a local (stdio) server`, where, name))
		}
	}
}

func isRemoteServer(server any) bool {
	o, ok := asObject(server)
	if !ok {
		return false
	}
	t, tok := asString(o.get("type"))
	_, uok := asString(o.get("url"))
	return tok && slices.Contains(remoteMCPTypes, t) && uok && noCommand(o)
}

type declaredConfig struct {
	where  string
	config any
}

// manifestRefs is plugins.ts `checkManifestRefs` and `declaredConfigs`' collect: each
// entry of a manifest field, read; a bundle is reported and skipped.
func (v *vetter) manifestRefs(value any, field string) []declaredConfig {
	var out []declaredConfig
	for _, entry := range eachDeclared(value) {
		if s, ok := entry.(string); ok {
			if bundleRE.MatchString(s) {
				v.add(CheckBundle, ".claude-plugin/plugin.json", 0, fmt.Sprintf("%s: %s is a bundle, which runs a local server", field, s))
				continue
			}
			out = append(out, declaredConfig{s, v.readJSON(s, true)})
		} else {
			out = append(out, declaredConfig{"plugin.json " + field, entry})
		}
	}
	return out
}

// listFiles is vet.ts `listFiles`: every regular file under root, sorted. A symbolic
// link or another entry that is not a regular file or a directory is a finding, and the
// walk does not follow it. A file over MaxFileBytes is a finding too.
func (v *vetter) listFiles(rel string) []string {
	var out []string
	entries, err := os.ReadDir(filepath.Join(v.root, filepath.FromSlash(rel)))
	if err != nil {
		return nil
	}
	for _, e := range entries {
		p := e.Name()
		if rel != "" {
			p = rel + "/" + e.Name()
		}
		switch t := e.Type(); {
		case t.IsDir():
			out = append(out, v.listFiles(p)...)
		case t.IsRegular():
			out = append(out, p)
			if info, err := e.Info(); err == nil && info.Size() > MaxFileBytes {
				v.add(CheckFileTooLarge, p, 0, fmt.Sprintf("%s is larger than %d bytes", p, MaxFileBytes))
			}
		case t&fs.ModeSymlink != 0:
			v.add(CheckSymlink, p, 0, p+" is a symbolic link; a package holds regular files only")
		default:
			v.add(CheckSpecialFile, p, 0, p+" is not a regular file; a package holds regular files only")
		}
	}
	sortJS(out)
	return out
}

func sortJS(list []string) {
	slices.SortFunc(list, func(a, b string) int {
		switch {
		case jsLess(a, b):
			return -1
		case jsLess(b, a):
			return 1
		}
		return 0
	})
}

// ToolNames is vet.ts `toolNames`: a tool list split as the skills page takes it
// (space- or comma-separated, or a YAML list), a comma or space inside parentheses kept.
func ToolNames(values []string) []string {
	var out []string
	for _, v := range values {
		for _, t := range splitTools(v) {
			t = jsTrim(t)
			if strings.HasPrefix(t, `'`) || strings.HasPrefix(t, `"`) {
				t = t[1:]
			}
			if strings.HasSuffix(t, `'`) || strings.HasSuffix(t, `"`) {
				t = t[:len(t)-1]
			}
			if t != "" {
				out = append(out, t)
			}
		}
	}
	return out
}

func isSep(r rune) bool { return r == ',' || isJSSpace(r) }

// splitTools is `v.split(/[,\s]+(?![^(]*\))/)`: a run of commas and white space splits,
// unless a `)` comes before any `(` after it.
func splitTools(s string) []string {
	rs := []rune(s)
	var parts []string
	start := 0
	for i := 0; i < len(rs); {
		if !isSep(rs[i]) {
			i++
			continue
		}
		j := i
		for j < len(rs) && isSep(rs[j]) {
			j++
		}
		inside := false
		for k := j; k < len(rs); k++ {
			if rs[k] == '(' {
				break
			}
			if rs[k] == ')' {
				inside = true
				break
			}
		}
		if inside {
			i = j
			continue
		}
		parts = append(parts, string(rs[start:i]))
		start = j
		i = j
	}
	return append(parts, string(rs[start:]))
}

// IsAllowlistedTool is vet.ts `isAllowlistedTool`: an MCP tool name.
func IsAllowlistedTool(name string) bool { return mcpToolRE.MatchString(name) }

// BuiltinToolOf is vet.ts `builtinToolOf`: the Claude Code built-in a tool list names
// (`Bash(git *)` is `Bash`), or "" for anything else.
func BuiltinToolOf(name string) string {
	base := parenSuffixRE.ReplaceAllString(name, "")
	if builtinBaseRE.MatchString(base) {
		return base
	}
	return ""
}

func lineAt(text string, offset int) int { return strings.Count(text[:offset], "\n") + 1 }

// checkMarkdown is vet.ts `checkMarkdown`. file places the findings; lines says
// whether text's lines are file's lines.
func (v *vetter) checkMarkdown(rel, file string, lines bool, text string, builtins map[string]bool) {
	line := func(n int) int {
		if !lines {
			return 0
		}
		return n
	}
	at := -1
	if loc := injectionInline.FindStringIndex(text); loc != nil {
		at = loc[0] + strings.Index(text[loc[0]:loc[1]], "!")
	}
	if loc := injectionBlock.FindStringIndex(text); loc != nil && (at < 0 || loc[0] < at) {
		at = loc[0]
	}
	if at >= 0 {
		v.add(CheckShellInjection, file, line(lineAt(text, at)), rel+": runs a shell command through dynamic context injection (!`...`)")
	}
	fm, err := ParseFrontmatter(text)
	if err != nil {
		var fe *FrontmatterError
		if errors.As(err, &fe) {
			v.add(CheckFrontmatterForm, file, line(1), rel+": "+fe.Msg)
		}
		return
	}
	if fm == nil {
		return
	}
	for _, k := range refusedFrontmatter {
		if fm.Has(k) {
			v.add(CheckFrontmatterKey, file, line(fm.Lines[k]), fmt.Sprintf(`%s: frontmatter "%s" is not allowed in a plugin package`, rel, k))
		}
	}
	for _, k := range frontmatterToolsKeys {
		var refused []string
		for _, t := range ToolNames(fm.Values[k]) {
			if !IsAllowlistedTool(t) {
				refused = append(refused, t)
				if b := BuiltinToolOf(t); b != "" {
					builtins[b] = true
				}
			}
		}
		if len(refused) > 0 {
			v.add(CheckBuiltinTools, file, line(fm.Lines[k]), fmt.Sprintf("%s: %s names tools the harness does not offer or allow: %s", rel, k, strings.Join(refused, ", ")))
		}
	}
}

// declared is plugins.ts `DeclaredConfigs`, read once with pluginProblems' reports.
type declared struct {
	manifest *object
	hooks    []declaredConfig
	mcp      []declaredConfig
}

// harness runs plugins.ts `pluginProblems` and returns `declaredConfigs`.
func (v *vetter) harness() *declared {
	d := &declared{manifest: &object{values: map[string]any{}}}
	if m, ok := asObject(v.readJSON(".claude-plugin/plugin.json", false)); ok {
		d.manifest = m
	}
	m := d.manifest
	if hooksFile := v.readJSON("hooks/hooks.json", false); !isUndefined(hooksFile) {
		d.hooks = append(d.hooks, declaredConfig{"hooks/hooks.json", hooksFile})
	}
	v.checkHooksConfig(v.readJSON("hooks/hooks.json", false), "hooks/hooks.json")
	for _, c := range v.manifestRefs(m.get("hooks"), "hooks") {
		v.checkHooksConfig(c.config, c.where)
		d.hooks = append(d.hooks, c)
	}
	if mcpFile := v.readJSON(".mcp.json", false); !isUndefined(mcpFile) {
		d.mcp = append(d.mcp, declaredConfig{".mcp.json", mcpFile})
	}
	v.checkMcpMap(v.readJSON(".mcp.json", false), ".mcp.json")
	for _, c := range v.manifestRefs(m.get("mcpServers"), "mcpServers") {
		v.checkMcpMap(c.config, c.where)
		d.mcp = append(d.mcp, c)
	}
	if exists(filepath.Join(v.root, ".lsp.json")) || m.has("lspServers") {
		v.add(CheckLSPServers, "", 0, "declares LSP servers, which run local commands")
	}
	experimental, _ := asObject(m.get("experimental"))
	if exists(filepath.Join(v.root, "monitors", "monitors.json")) || (experimental != nil && experimental.has("monitors")) || m.has("monitors") {
		v.add(CheckMonitors, "", 0, "declares monitors, which run local commands")
	}
	return d
}

// hookHandler is one handler of a hooks config, with its event and matcher.
type hookHandler struct {
	event   string
	matcher any
	handler any
}

// hookHandlers is vet.ts `hookHandlers`.
func hookHandlers(config any) []hookHandler {
	_, events := hookEvents(config)
	ev, ok := asObject(events)
	if !ok {
		return nil
	}
	var out []hookHandler
	for _, event := range ev.keys {
		for _, group := range asList(ev.values[event]) {
			var handlers, matcher any = undefined, undefined
			if g, ok := asObject(group); ok {
				handlers, matcher = g.get("hooks"), g.get("matcher")
			}
			for _, h := range asList(handlers) {
				out = append(out, hookHandler{event, matcher, h})
			}
		}
	}
	return out
}

// Vet vets the plugin package at root, as vet.ts `vetPackage` does, with every check
// that opts.Checks has on. It returns an error when root cannot be read as a directory,
// or when a Markdown file it checks cannot be read; every other problem with the package
// is a Finding.
func Vet(root string, opts Options) (*Result, error) {
	abs, err := realRoot(root)
	if err != nil {
		return nil, err
	}
	if !isDir(abs) {
		return nil, fmt.Errorf("pluginpkg: %s is not a directory", root)
	}
	v := &vetter{root: abs, checks: opts.Checks, res: &Result{}, seen: map[string]bool{}, json: map[string]any{}}
	d := v.harness()
	m := d.manifest

	// The name namespaces every skill and is ScadBuddy's key for the package.
	rawName, hasName := asString(m.get("name"))
	if !hasName && opts.FallbackName != "" {
		rawName, hasName = opts.FallbackName, true
	}
	switch {
	case !hasName:
		v.add(CheckNoName, ".claude-plugin/plugin.json", 0, `the package has no name: add .claude-plugin/plugin.json with a "name"`)
	case !SafeNameRE.MatchString(rawName):
		v.add(CheckUnsafeName, ".claude-plugin/plugin.json", 0, fmt.Sprintf(`plugin name "%s" is not 1–64 letters, digits, ".", "_" and "-", starting with a letter or digit`, rawName))
	default:
		v.res.Name = rawName
		if !PluginNameRE.MatchString(rawName) || strings.Contains(rawName, "--") {
			v.add(CheckNameForm, ".claude-plugin/plugin.json", 0, fmt.Sprintf(`plugin name "%s" is not 2–32 lower-case letters, digits and single hyphens, starting with a letter`, rawName))
		} else if slices.Contains(ReservedPluginNames, rawName) {
			v.add(CheckReservedName, ".claude-plugin/plugin.json", 0, fmt.Sprintf(`plugin name "%s" is reserved: it may clash with ScadBuddy's own plugin or tools`, rawName))
		}
	}

	for _, k := range unsupportedManifest {
		if m.has(k) {
			v.add(CheckUnsupportedManifestKey, ".claude-plugin/plugin.json", 0, fmt.Sprintf(`plugin.json "%s" is not supported for a plugin package`, k))
		}
	}
	if exists(filepath.Join(abs, "settings.json")) {
		v.add(CheckSettingsJSON, "settings.json", 0, "settings.json is not supported for a plugin package")
	}
	if exists(filepath.Join(abs, "workflows")) {
		v.add(CheckWorkflows, "workflows", 0, "workflows/ holds JavaScript, which a plugin package may not ship")
	}

	builtins := map[string]bool{}
	checked := map[string]bool{}
	markdown := func(rel string) error {
		if checked[rel] {
			return nil
		}
		checked[rel] = true
		p, in := resolveIn(abs, rel)
		if !in {
			v.add(CheckOutsidePlugin, "", 0, rel+" is outside the plugin")
			return nil
		}
		// readRegular opens only a regular file within the cap, decided on the handle: a
		// FIFO would block the read.
		data, kind, err := readRegular(p)
		switch kind {
		case readNotRegular:
			return nil
		case readTooLarge:
			v.add(CheckFileTooLarge, rel, 0, fmt.Sprintf("%s is larger than %d bytes", rel, MaxFileBytes))
			return nil
		case readFailed:
			return err
		}
		v.checkMarkdown(rel, rel, true, decodeUTF8(data), builtins)
		return nil
	}
	for _, rel := range v.listFiles("") {
		if strings.HasSuffix(strings.ToLower(rel), ".md") {
			if err := markdown(rel); err != nil {
				return nil, err
			}
		}
	}
	// Every file Claude Code loads as a skill, command or subagent, which a manifest
	// path may reach where the walk does not go.
	items := readItems(abs, m, opts.FallbackName)
	var loaded []string
	for _, it := range items.skills {
		loaded = append(loaded, path.Join(it.Path, "SKILL.md"))
	}
	for _, it := range slices.Concat(items.commands, items.agents) {
		if !strings.HasPrefix(it.Path, InlineCommandAt("")) {
			loaded = append(loaded, it.Path)
		}
	}
	sortJS(loaded)
	for _, rel := range loaded {
		if err := markdown(rel); err != nil {
			return nil, err
		}
	}
	if cmds, ok := asObject(m.get("commands")); ok {
		for _, name := range cmds.keys {
			if def, ok := asObject(cmds.values[name]); ok {
				if content, ok := asString(def.get("content")); ok {
					v.checkMarkdown("plugin.json commands."+name, ".claude-plugin/plugin.json", false, content, builtins)
				}
			}
		}
	}

	for _, p := range items.longNames {
		v.add(CheckLongFrontmatterName, p.file, 0, p.msg)
	}
	long, large := items.listingProblems()
	if long != "" {
		v.add(CheckListingNameTooLong, "", 0, long)
	}
	if large != "" {
		v.add(CheckListingTooLarge, "", 0, large)
	}

	for _, c := range d.hooks {
		file := wherePath(c.where)
		for _, h := range hookHandlers(c.config) {
			typ := "command"
			ho, isObj := asObject(h.handler)
			if isObj {
				if t, ok := asString(ho.get("type")); ok {
					typ = t
				}
			}
			shown := jsCut(h.event, NameCap)
			if !slices.Contains(PackageHookEvents, h.event) {
				v.add(CheckHookEventNotAllowed, file, 0, fmt.Sprintf("%s: a %s hook is not allowed in a plugin package; it may decide or rewrite a tool call, or it is not known", c.where, shown))
			}
			switch {
			case typ == "mcp_tool":
				v.add(CheckMCPToolHook, file, 0, fmt.Sprintf("%s: %s has an mcp_tool hook, which calls a tool outside the approval seam", c.where, shown))
			case typ == "http" && isObj:
				if dollars := dollarFields(ho, ""); len(dollars) > 0 {
					v.add(CheckHTTPHookVariable, file, 0, fmt.Sprintf("%s: %s http hook references a variable ($) in %s", c.where, shown, strings.Join(dollars, ", ")))
				}
				if ho.has("allowedEnvVars") {
					v.add(CheckHTTPHookEnvVars, file, 0, fmt.Sprintf("%s: %s http hook sets allowedEnvVars", c.where, shown))
				}
				if url, ok := asString(ho.get("url")); ok {
					if jsLen(url) > HookURLCap {
						v.add(CheckHTTPHookLongURL, file, 0, fmt.Sprintf("%s: %s http hook url is longer than %d characters", c.where, shown, HookURLCap))
					}
					v.res.Endpoints = append(v.res.Endpoints, Endpoint{What: c.where + " " + shown + " hook", URL: url})
				} else {
					v.add(CheckHTTPHookNoURL, file, 0, fmt.Sprintf("%s: %s http hook has no url", c.where, shown))
				}
			}
		}
	}

	for _, c := range d.mcp {
		file := wherePath(c.where)
		servers, ok := asObject(mcpServersOf(c.config))
		if !ok {
			continue
		}
		for _, name := range servers.keys {
			config, ok := asObject(servers.values[name])
			if !ok {
				continue
			}
			if dollars := dollarFields(config, ""); len(dollars) > 0 {
				v.add(CheckMCPVariable, file, 0, fmt.Sprintf(`%s: MCP server "%s" references a variable ($) in %s, which could expand to a secret`, c.where, name, strings.Join(dollars, ", ")))
			}
			if config.has("headersHelper") {
				v.add(CheckMCPHeadersHelper, file, 0, fmt.Sprintf(`%s: MCP server "%s" has a headersHelper command`, c.where, name))
			}
			if t := config.get("type"); t != "http" && !isUndefined(t) && noCommand(config) {
				v.add(CheckMCPNotHTTP, file, 0, fmt.Sprintf(`%s: MCP server "%s" is "%s"; only Streamable HTTP ("http") is supported`, c.where, name, jsStringOf(t)))
			}
			if url, ok := asString(config.get("url")); ok {
				v.res.Endpoints = append(v.res.Endpoints, Endpoint{What: `MCP server "` + name + `"`, URL: url})
			}
		}
	}

	for b := range builtins {
		v.res.BuiltinTools = append(v.res.BuiltinTools, b)
	}
	sortJS(v.res.BuiltinTools)
	return v.res, nil
}
