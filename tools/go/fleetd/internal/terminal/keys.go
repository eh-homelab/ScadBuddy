package terminal

import (
	"regexp"
	"slices"
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// This file gives a viewer session tmux keys and a mouse. The viewer does not use tmux's own
// "root" and "prefix" tables: those also switch windows and sessions, open the command prompt and
// the menus, and a browser terminal is of one window. It has two tables of its own instead, which
// hold only what acts on that window: panes, zoom, layouts, copy mode and paste. Key tables belong
// to the tmux server, so every viewer of a server with the same prefix shares them, binding them
// again changes nothing, and the person's own tables stay as they are.

// defaultPrefix is tmux's own, used when the work session has none or one bindKeys cannot name.
const defaultPrefix = "C-b"

// prefixPattern is a key as tmux prints it, without a "-" first (an option) or a ";" last (tmux's
// command separator).
var prefixPattern = regexp.MustCompile(`^[^-\s][!-~]{0,19}$`)

// otherKey answers a key after the prefix that the viewer does not have.
const otherKey = "One tmux window here: panes, z and [ work, windows and sessions do not"

// inApp is true while the pane is in copy mode or its program reads the mouse: such a mouse event
// goes to the pane.
const inApp = "#{||:#{pane_in_mode},#{mouse_any_flag}}"

// here makes a new pane start in the folder of the one it splits, not in fleetd's.
const here = "#{pane_current_path}"

// viewerMouse are the mouse bindings of the viewer's first table: tmux's own root bindings (3.4)
// without the menus and the status line's.
var viewerMouse = [][]string{
	{"MouseDown1Pane", "select-pane", "-t", "=", `;`, "send-keys", "-M"},
	{"MouseDrag1Pane", "if-shell", "-F", inApp, "send-keys -M", "copy-mode -M"},
	{"MouseDrag1Border", "resize-pane", "-M"},
	{"WheelUpPane", "if-shell", "-F", inApp, "send-keys -M", "copy-mode -e"},
	{"DoubleClick1Pane", "select-pane", "-t", "=", `;`, "if-shell", "-F", inApp, "send-keys -M",
		"copy-mode -H ; send-keys -X select-word ; run-shell -d 0.3 ; send-keys -X copy-pipe-and-cancel"},
	{"TripleClick1Pane", "select-pane", "-t", "=", `;`, "if-shell", "-F", inApp, "send-keys -M",
		"copy-mode -H ; send-keys -X select-line ; run-shell -d 0.3 ; send-keys -X copy-pipe-and-cancel"},
}

// otherShellKey is otherKey for a recorded shell.
const otherShellKey = "One recorded pane here: z and [ work, a split, windows and sessions do not"

// shellKeys are viewerKeys without the ones that start a pane or end it: a recorded shell's window has
// only the pane that is recorded, and that a stop ends (#11495). Each of those keys is bound to say so,
// not left out: a tmux server keeps its key tables, so one that an older fleetd bound keeps what is not
// bound again (#11529).
var shellKeys = func() [][]string {
	keys := slices.Clone(viewerKeys)
	for i, k := range keys {
		if slices.Contains(k, "split-window") || slices.Contains(k, "kill-pane") || k[0] == "Any" {
			keys[i] = []string{k[0], "display-message", otherShellKey}
		}
	}
	return keys
}()

// viewerKeys are the bindings after the prefix, tmux's own (3.4) for the same keys. A key that
// repeats has "-r" first.
var viewerKeys = [][]string{
	{`"`, "split-window", "-v", "-c", here},
	{"%", "split-window", "-h", "-c", here},
	{"x", "confirm-before", "-p", "kill-pane #P? (y/n)", "kill-pane"},
	{"o", "select-pane", "-t", ":.+"},
	{`\;`, "last-pane"},
	{"q", "display-panes"},
	{"z", "resize-pane", "-Z"},
	{"{", "swap-pane", "-U"},
	{"}", "swap-pane", "-D"},
	{"C-o", "rotate-window"},
	{"M-o", "rotate-window", "-D"},
	{"Space", "next-layout"},
	{"E", "select-layout", "-E"},
	{"M-1", "select-layout", "even-horizontal"},
	{"M-2", "select-layout", "even-vertical"},
	{"M-3", "select-layout", "main-horizontal"},
	{"M-4", "select-layout", "main-vertical"},
	{"M-5", "select-layout", "tiled"},
	{"[", "copy-mode"},
	{"PPage", "copy-mode", "-u"},
	{"]", "paste-buffer", "-p"},
	{"r", "refresh-client"},
	{"-r", "Up", "select-pane", "-U"},
	{"-r", "Down", "select-pane", "-D"},
	{"-r", "Left", "select-pane", "-L"},
	{"-r", "Right", "select-pane", "-R"},
	{"-r", "M-Up", "resize-pane", "-U", "5"},
	{"-r", "M-Down", "resize-pane", "-D", "5"},
	{"-r", "M-Left", "resize-pane", "-L", "5"},
	{"-r", "M-Right", "resize-pane", "-R", "5"},
	{"-r", "C-Up", "resize-pane", "-U"},
	{"-r", "C-Down", "resize-pane", "-D"},
	{"-r", "C-Left", "resize-pane", "-L"},
	{"-r", "C-Right", "resize-pane", "-R"},
	{"Any", "display-message", otherKey},
}

// bindKeys binds the viewer's two key tables on the server run calls, with keys after the prefix
// that pane p's session has, and answers the name of the first one, the viewer's key-table option. The prefix
// pressed twice goes to the pane, as tmux's does. kind is in the tables' names: other keys are
// other tables.
func bindKeys(run func(args ...string) ([]byte, error), p tmux.Pane, kind string, keys [][]string) (table string, err error) {
	prefix := defaultPrefix
	if out, err := run("show-options", "-A", "-v", "-t", p.ID, "prefix"); err != nil {
		return "", err
	} else if key := strings.TrimSpace(string(out)); key != "None" && prefixPattern.MatchString(key) && !strings.HasSuffix(key, ";") {
		prefix = key
	}
	table = viewerPrefix + kind + "-" + prefix
	after := table + "-prefix"
	args := []string{"bind-key", "-T", table, prefix, "switch-client", "-T", after}
	bind := func(to string, words []string) {
		args = append(args, ";", "bind-key", "-T", to)
		for _, w := range words {
			// A ";" of its own ends tmux's command: inside a binding it is written "\;".
			if w == ";" {
				w = `\;`
			}
			args = append(args, w)
		}
	}
	for _, m := range viewerMouse {
		bind(table, m)
	}
	for _, k := range keys {
		bind(after, k)
	}
	bind(after, []string{prefix, "send-keys", prefix})
	_, err = run(args...)
	return table, err
}
