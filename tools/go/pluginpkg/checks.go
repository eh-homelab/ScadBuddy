package pluginpkg

import "slices"

// CheckID names one safety check of Vet. The ids are this package's: the TypeScript
// code has messages but no ids, and each Finding keeps that message word for word.
type CheckID string

// The checks of agent/src/harness/plugins.ts `pluginProblems` (any local plugin).
const (
	// A declared JSON file (a manifest path entry) resolves outside the package.
	CheckOutsidePlugin CheckID = "outside-plugin"
	// A declared JSON file is missing.
	CheckDeclaredMissing CheckID = "declared-missing"
	// plugin.json, hooks/hooks.json, .mcp.json or a declared file is not valid JSON.
	CheckInvalidJSON CheckID = "invalid-json"
	// A hooks config names `modules`, JavaScript that Claude Code runs itself.
	CheckHooksModule CheckID = "hooks-module"
	// A hooks file sets a key other than `$schema`, `description`, `hooks`, `modules`.
	CheckHooksFileKey CheckID = "hooks-file-key"
	// A hooks config's hooks are not an object.
	CheckHooksNotObject CheckID = "hooks-not-object"
	// A hook event Claude Code does not know (KnownHookEvents).
	CheckUnknownHookEvent CheckID = "unknown-hook-event"
	// A command hook, or a hook with a missing or unknown type.
	CheckCommandHook CheckID = "command-hook"
	// A map of MCP servers that is not an object.
	CheckMCPNotObject CheckID = "mcp-not-object"
	// A local (stdio) MCP server: one with a command, or not http/sse with a url.
	CheckStdioMCPServer CheckID = "stdio-mcp-server"
	// A manifest hooks or mcpServers entry that is a bundle (.mcpb, .dxt or a URL).
	CheckBundle CheckID = "bundle"
	// LSP servers (.lsp.json or plugin.json lspServers).
	CheckLSPServers CheckID = "lsp-servers"
	// Monitors (monitors/monitors.json, experimental.monitors or monitors).
	CheckMonitors CheckID = "monitors"
)

// The checks agent/src/plugins/packages/vet.ts `vetPackage` adds for a plugin package.
const (
	// No plugin.json name and no fallback name.
	CheckNoName CheckID = "no-name"
	// A name that is not a safe path segment (SafeNameRE).
	CheckUnsafeName CheckID = "unsafe-name"
	// A name that is not 2-32 lower-case letters, digits and single hyphens (PluginNameRE).
	CheckNameForm CheckID = "name-form"
	// A name ScadBuddy reserves (ReservedPluginNames).
	CheckReservedName CheckID = "reserved-name"
	// plugin.json sets dependencies, userConfig, channels, settings or workflows.
	CheckUnsupportedManifestKey CheckID = "unsupported-manifest-key"
	// A root settings.json.
	CheckSettingsJSON CheckID = "settings-json"
	// A workflows/ path.
	CheckWorkflows CheckID = "workflows"
	// A symbolic link in the package. hash.ts refuses it when ScadBuddy installs the
	// package (same message); Vet reports it so that no file behind a link escapes the
	// Markdown checks.
	CheckSymlink CheckID = "symlink"
	// A device, FIFO, socket or other entry that is not a regular file or a directory;
	// hash.ts refuses it at install, with the same message.
	CheckSpecialFile CheckID = "special-file"
	// A file over MaxFileBytes; hash.ts refuses it at install, with the same message.
	// Vet and ReadPackage do not read it.
	CheckFileTooLarge CheckID = "file-too-large"
	// Dynamic context injection in Markdown: a "!`cmd`" or a "```!" block.
	CheckShellInjection CheckID = "shell-injection"
	// Frontmatter in a YAML form a package may not use, or not valid YAML.
	CheckFrontmatterForm CheckID = "frontmatter-form"
	// Frontmatter `hooks`, `mcpServers` or `permissionMode`.
	CheckFrontmatterKey CheckID = "frontmatter-key"
	// `allowed-tools` or `tools` names a tool that is not an MCP tool (a built-in).
	CheckBuiltinTools CheckID = "builtin-tools"
	// A skill's or subagent's frontmatter name longer than the listing's name cap.
	CheckLongFrontmatterName CheckID = "long-frontmatter-name"
	// A skill or subagent name longer than AliasKeyCap.
	CheckListingNameTooLong CheckID = "listing-name-too-long"
	// The skill and subagent names take more than ListingItemsBudget bytes.
	CheckListingTooLarge CheckID = "listing-too-large"
	// A hook event not in PackageHookEvents.
	CheckHookEventNotAllowed CheckID = "hook-event-not-allowed"
	// An mcp_tool hook.
	CheckMCPToolHook CheckID = "mcp-tool-hook"
	// An http hook with a `$` in any field.
	CheckHTTPHookVariable CheckID = "http-hook-variable"
	// An http hook that sets allowedEnvVars.
	CheckHTTPHookEnvVars CheckID = "http-hook-env-vars"
	// An http hook url longer than HookURLCap.
	CheckHTTPHookLongURL CheckID = "http-hook-long-url"
	// An http hook with no url.
	CheckHTTPHookNoURL CheckID = "http-hook-no-url"
	// An MCP server with a `$` in any field (`${...}` in its url or headers).
	CheckMCPVariable CheckID = "mcp-variable"
	// An MCP server with a headersHelper command.
	CheckMCPHeadersHelper CheckID = "mcp-headers-helper"
	// An MCP server with no command whose type is not "http".
	CheckMCPNotHTTP CheckID = "mcp-not-http"
)

// CheckInfo describes one check.
type CheckInfo struct {
	ID CheckID
	// Fatal is set for what vet.ts never lets an admin allow: in ScadBuddy no approval
	// loads a package with such a finding.
	Fatal bool
}

var allChecks = []CheckInfo{
	{CheckOutsidePlugin, true},
	{CheckDeclaredMissing, false},
	{CheckInvalidJSON, false},
	{CheckHooksModule, false},
	{CheckHooksFileKey, false},
	{CheckHooksNotObject, false},
	{CheckUnknownHookEvent, false},
	{CheckCommandHook, false},
	{CheckMCPNotObject, false},
	{CheckStdioMCPServer, false},
	{CheckBundle, false},
	{CheckLSPServers, false},
	{CheckMonitors, false},
	{CheckNoName, true},
	{CheckUnsafeName, true},
	{CheckNameForm, false},
	{CheckReservedName, false},
	{CheckUnsupportedManifestKey, false},
	{CheckSettingsJSON, false},
	{CheckWorkflows, false},
	{CheckSymlink, true},
	{CheckSpecialFile, true},
	{CheckFileTooLarge, true},
	{CheckShellInjection, false},
	{CheckFrontmatterForm, false},
	{CheckFrontmatterKey, false},
	{CheckBuiltinTools, false},
	{CheckLongFrontmatterName, false},
	{CheckListingNameTooLong, true},
	{CheckListingTooLarge, true},
	{CheckHookEventNotAllowed, false},
	{CheckMCPToolHook, false},
	{CheckHTTPHookVariable, false},
	{CheckHTTPHookEnvVars, false},
	{CheckHTTPHookLongURL, false},
	{CheckHTTPHookNoURL, false},
	{CheckMCPVariable, false},
	{CheckMCPHeadersHelper, false},
	{CheckMCPNotHTTP, false},
}

// AllChecks lists every check Vet runs, in the order it runs them.
func AllChecks() []CheckInfo { return slices.Clone(allChecks) }

func checkInfo(id CheckID) (CheckInfo, bool) {
	for _, c := range allChecks {
		if c.ID == id {
			return c, true
		}
	}
	return CheckInfo{}, false
}

// Checks switches each safety check on or off. The zero value, and DefaultChecks, has
// every check on; a caller switches a check off explicitly with Off. A check that is
// off reports nothing.
type Checks struct {
	off map[CheckID]bool
}

// DefaultChecks has every check on.
func DefaultChecks() Checks { return Checks{} }

// Off returns a copy of c with the checks ids switched off. An id Vet does not know
// changes nothing: no check is off by a typo.
func (c Checks) Off(ids ...CheckID) Checks {
	out := Checks{off: map[CheckID]bool{}}
	for id := range c.off {
		out.off[id] = true
	}
	for _, id := range ids {
		if _, ok := checkInfo(id); ok {
			out.off[id] = true
		}
	}
	return out
}

// On returns a copy of c with the checks ids switched on again.
func (c Checks) On(ids ...CheckID) Checks {
	out := Checks{off: map[CheckID]bool{}}
	for id := range c.off {
		if !slices.Contains(ids, id) {
			out.off[id] = true
		}
	}
	return out
}

// Enabled reports whether check id is on.
func (c Checks) Enabled(id CheckID) bool { return !c.off[id] }
