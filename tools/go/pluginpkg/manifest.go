package pluginpkg

import (
	"fmt"
	"slices"
)

// Package is what a plugin package declares, as vet.ts builds its review: the manifest's
// name, version and description, and its skills, commands, subagents, hooks and MCP
// servers. ReadPackage only reads files; it installs and fetches nothing.
type Package struct {
	// Name is plugin.json `name`, else the fallback name; "" when neither is set.
	Name string
	// Version and Description are plugin.json's, when they are strings; else "".
	Version     string
	Description string
	// Skills, Commands and Agents are sorted by name. Claude Code calls each as
	// `<Name>:<item name>`.
	Skills   []Item
	Commands []Item
	Agents   []Item
	Hooks    []Hook
	// MCPServers holds every server the package declares, in declaration order.
	MCPServers []MCPServer
}

// Hook is one hook handler the package declares.
type Hook struct {
	Event string
	// Type is the handler's `type`; "command" when it has none, as vet.ts reads it.
	Type    string
	Matcher string // the group's matcher, when it is a string
	URL     string // an http hook's url
	// Where is the config that declares it: "hooks/hooks.json", a manifest path entry,
	// or "plugin.json hooks" for one inline in the manifest.
	Where string
}

// MCPServer is one MCP server the package declares.
type MCPServer struct {
	Name string
	// Where is the config that declares it: ".mcp.json", a manifest path entry, or
	// "plugin.json mcpServers".
	Where string
	Type  string // String(type) of its config; "" when it has none
	URL   string
	// Local is set for a server plugins.ts counts as local (stdio): a command, or not
	// type "http" or "sse" with a url.
	Local bool
}

// ReadPackage reads the plugin package at root. fallbackName is its name when
// plugin.json has none ("" for none). A manifest or config that is missing or not valid
// JSON reads as empty here, as vet.ts reads it; Vet reports it.
func ReadPackage(root, fallbackName string) (*Package, error) {
	abs, err := realRoot(root)
	if err != nil {
		return nil, err
	}
	if !isDir(abs) {
		return nil, fmt.Errorf("pluginpkg: %s is not a directory", root)
	}
	// Every check off: a vetter that only reads.
	all := make([]CheckID, 0, len(allChecks))
	for _, c := range allChecks {
		all = append(all, c.ID)
	}
	v := &vetter{root: abs, checks: DefaultChecks().Off(all...), res: &Result{}, seen: map[string]bool{}, json: map[string]any{}}
	d := v.harness()
	m := d.manifest
	p := &Package{Name: fallbackName}
	if s, ok := asString(m.get("name")); ok {
		p.Name = s
	}
	p.Version, _ = asString(m.get("version"))
	p.Description, _ = asString(m.get("description"))

	items := readItems(abs, m, fallbackName)
	byName := func(list []Item) []Item {
		out := slices.Clone(list)
		slices.SortStableFunc(out, func(a, b Item) int {
			switch {
			case jsLess(a.Name, b.Name):
				return -1
			case jsLess(b.Name, a.Name):
				return 1
			}
			return 0
		})
		return out
	}
	p.Skills, p.Commands, p.Agents = byName(items.skills), byName(items.commands), byName(items.agents)

	for _, c := range d.hooks {
		for _, h := range hookHandlers(c.config) {
			hook := Hook{Event: h.event, Type: "command", Where: c.where}
			if ho, ok := asObject(h.handler); ok {
				if t, ok := asString(ho.get("type")); ok {
					hook.Type = t
				}
				if hook.Type == "http" {
					hook.URL, _ = asString(ho.get("url"))
				}
			}
			hook.Matcher, _ = asString(h.matcher)
			p.Hooks = append(p.Hooks, hook)
		}
	}
	for _, c := range d.mcp {
		servers, ok := asObject(mcpServersOf(c.config))
		if !ok {
			continue
		}
		for _, name := range servers.keys {
			config := servers.values[name]
			s := MCPServer{Name: name, Where: c.where, Local: !isRemoteServer(config)}
			if o, ok := asObject(config); ok {
				if t := o.get("type"); !isUndefined(t) {
					s.Type = jsStringOf(t)
				}
				s.URL, _ = asString(o.get("url"))
			}
			p.MCPServers = append(p.MCPServers, s)
		}
	}
	return p, nil
}
