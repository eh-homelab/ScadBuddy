package fleet

// The assistant's actions on the fleet (#9454, #11773): what the Fleet page lets a person do, for the
// agent service's tools. The agent service is no person, so it reaches none of the page's routes. It
// asks here, core holds the ask as a pending action (ai_approvals, as a device's nfc.write), and the
// action runs only once a person approved that very ask in the UI. It then runs through the page's own
// route handler with the approver as the caller, so the settings, the owner rule, the checks and the
// audit are the page's. assistantTable is the whole list.
//
// None of it works unless auth.PersonAlsoSetting names auth.AlsoDelegated, the owner's word that the
// assistant may do a person's fleet actions. An action whose page route takes only a person signed in
// themselves (it sets no auth.Route.PersonAlso) takes only such a person's approval.
//
// An approval binds to the tool and its exact input, and works once: the confirm uses it up before the
// action runs, a refusal by the page's handler, which started nothing, gives it back, and any other
// failure does not. The input's text is in the approval's summary only while the approval can still be
// used: the person must read all of it. An audit row keeps its length and SHA-256.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/approvals"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// AssistantCaller is the service that asks for an action.
	AssistantCaller = "agent"
	// actionTTL is how long a person has to approve an action.
	actionTTL = 10 * time.Minute
	// actionsWaitingMax bounds the actions that wait for a person, over every asker.
	actionsWaitingMax = 20
	// actionRunMax bounds an action's run. A row that runs for longer reads as unknown: core stopped
	// before it wrote how the action ended.
	actionRunMax = time.Minute
	// actionsKept is how long an action's row stays.
	actionsKept = 7 * 24 * time.Hour
	// machineOnlineFor is how lately a machine must have reported to take a command: fleetchat's
	// StaleAfter. A command waits only commandMaxAge for its fleetd.
	machineOnlineFor = 10 * time.Minute
	askerMax         = 1000
	// askerShown is how much of the asker's label a summary and an audit row show.
	askerShown = 200
	// actionsMigration adds fleet_assistant_actions.
	actionsMigration = "20261225T1915Z_fleet_assistant_actions"
)

var (
	machineOnlineAge = seconds(machineOnlineFor)
	actionsReady     atomic.Bool
)

// AssistantActions serves the assistant's actions. Continues may be nil (core has no Temporal).
type AssistantActions struct {
	Pool      *pgxpool.Pool
	Keys      *seal.Keys
	Shells    *Shells
	Terminals *Terminals
	Continues ContinueStarter
	// Desktops are the remote desktops its person has open (desktop_actions.go).
	Desktops *Desktops
}

// Routes are the assistant's routes, under /api/v1/internal/crud/agent:
//
//	GET  /fleet/machines
//	GET  /fleet/sessions?machine_id=&limit=
//	GET  /fleet/shells?asked_by_kind=&asked_by_id=&machine_id=&limit=
//	POST /fleet/actions               {tool, asked_by: {kind, id, label}, …the tool's fields}
//	GET  /fleet/actions/{id}?asked_by_kind=&asked_by_id=&approval=&no_output=
//	POST /fleet/actions/{id}/confirm  the ask's body again
//	GET  /fleet/actions/{id}/picture?desktop_id=&asked_by_kind=&asked_by_id=
func (s *AssistantActions) Routes() []crud.Route {
	return []crud.Route{
		{Method: "GET", Path: "/fleet/machines", Handle: s.machines},
		{Method: "GET", Path: "/fleet/sessions", Handle: s.sessions},
		{Method: "GET", Path: "/fleet/shells", Handle: s.shells},
		{Method: "POST", Path: "/fleet/actions", Handle: s.ask, MaxBody: sendBodyMax + pathMax},
		{Method: "GET", Path: "/fleet/actions/{id}", Handle: s.get},
		{Method: "POST", Path: "/fleet/actions/{id}/confirm", Handle: s.confirm, MaxBody: sendBodyMax + pathMax},
		{Method: "GET", Path: "/fleet/actions/{id}/picture", Handle: s.desktopPicture},
	}
}

type rowQuerier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// assistantMay is nil while auth.PersonAlsoSetting names auth.AlsoDelegated, and answers its entries.
func assistantMay(ctx context.Context, q rowQuerier) ([]string, error) {
	also, err := auth.ReadPersonAlso(ctx, q)
	if err != nil {
		return nil, err
	}
	if !slices.Contains(also, auth.AlsoDelegated) {
		return nil, httpx.WithReason(http.StatusForbidden, "the setting "+auth.PersonAlsoSetting+" does not name `"+
			auth.AlsoDelegated+"`, so the assistant may not act on the fleet for a person",
			"assistant-not-allowed")
	}
	return also, nil
}

type assistantMachine struct {
	MachineID string    `json:"machine_id"`
	Hostname  string    `json:"hostname"`
	OS        string    `json:"os"`
	LastSeen  crud.Time `json:"last_seen"`
	Live      bool      `json:"live"`
	Dirs      []string  `json:"dirs"`
}

// machines lists the machines, whether each reported lately, and the directories a start may use
// on it. spawn is whether TmuxSpawnSetting is on.
func (s *AssistantActions) machines(r *http.Request, _ crud.Params) (any, error) {
	ctx := r.Context()
	if _, err := assistantMay(ctx, s.Pool); err != nil {
		return nil, err
	}
	on, err := SettingOn(ctx, s.Pool, TmuxSpawnSetting)
	if err != nil {
		return nil, err
	}
	all, err := knownDirsOf(ctx, s.Pool, "")
	if err != nil {
		return nil, err
	}
	list, err := queryAll(ctx, s.Pool, func(row pgx.CollectableRow) (assistantMachine, error) {
		var m assistantMachine
		var seen time.Time
		err := row.Scan(&m.MachineID, &m.Hostname, &m.OS, &seen, &m.Live)
		m.LastSeen, m.Dirs = crud.Time(seen), dirsOf(all, m.MachineID)
		return m, err
	}, `SELECT id, hostname, os, last_seen, last_seen >= now() - $1::interval FROM fleet_machines
		ORDER BY hostname, id`, machineOnlineAge)
	if err != nil {
		return nil, err
	}
	if list == nil {
		list = []assistantMachine{}
	}
	return map[string]any{"spawn": on, "machines": list}, nil
}

// unseen is text's first character that a page shows as nothing or that reorders the text around it,
// or 0: with one, what Claude Code reads is not what the approver read. Emoji keep the two they are
// written with: one variation selector 16 after a symbol, and a joiner between two symbols. The flag of
// a subdivision (Scotland's) is refused too: it is written with tag characters, which can spell a text
// that no one sees.
func unseen(text string) rune {
	const selector, joiner = '\uFE0F', '\u200D'
	symbol := func(c rune) bool { return unicode.In(c, unicode.So, unicode.Sk) }
	runes := []rune(text)
	for i, c := range runes {
		if !unicode.In(c, unicode.Cf, unicode.Zl, unicode.Zp, unicode.Co, unicode.Variation_Selector,
			unicode.Other_Default_Ignorable_Code_Point) {
			continue
		}
		after := i > 0 && symbol(runes[i-1])
		switch {
		case c == selector && after:
		case c == joiner && i+1 < len(runes) && symbol(runes[i+1]) &&
			(after || i > 1 && runes[i-1] == selector && symbol(runes[i-2])):
		default:
			return c
		}
	}
	return 0
}

// online is the machine's hostname, or a refusal when it is unknown or has not reported lately.
func online(ctx context.Context, q rowQuerier, machine string) (string, error) {
	var name string
	var live bool
	err := q.QueryRow(ctx, `SELECT hostname, last_seen >= now() - $2::interval FROM fleet_machines WHERE id = $1`,
		machine, machineOnlineAge).Scan(&name, &live)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", unknownMachine()
	}
	if err != nil {
		return "", err
	}
	if !live {
		return "", httpx.WithReason(http.StatusConflict, name+" has not reported lately: it may be off, or its fleetd stopped",
			"machine-offline")
	}
	return name, nil
}

// actionInput is every field an action may take, as the ask gives it and as the approval's hash
// holds it. A field added later is left out while it is absent, so that it changes no waiting action's hash.
type actionInput struct {
	Machine  *string `json:"machine_id"`
	Session  *string `json:"session_id"`
	Shell    *string `json:"shell_id"`
	Dir      *string `json:"dir"`
	Text     *string `json:"text"`
	StopWork *bool   `json:"stop_work"`
	Archived *bool   `json:"archived"`
	All      *bool   `json:"all"`
	Desktop  *string `json:"desktop_id,omitempty"`
	Keys     *string `json:"keys,omitempty"`
	X        *int64  `json:"x,omitempty"`
	Y        *int64  `json:"y,omitempty"`
	Button   *string `json:"button,omitempty"`
	Clicks   *int64  `json:"clicks,omitempty"`
}

// asked is an action and who asked for it (the agent's principal).
type asked struct {
	actionInput
	action *assistantAction
	// by, id and tag are the asker's kind, id and label.
	by, id, tag string
}

// assistantAction is one thing the assistant may ask for.
type assistantAction struct {
	tool string
	// needs and takes are the input's required and optional fields.
	needs, takes []string
	// textMax is the most characters of text.
	textMax int
	// settings must be on when it is asked. The handler reads them again.
	settings []string
	// signedIn says that only a person signed in themselves may approve it, as the page's route
	// takes no other.
	signedIn bool
	// own says that a browser's ask is only for the person who asks: they are signed in, and no one
	// else's approval releases it. A shell or a desktop is as wide as its person's login on the machine.
	own bool
	// may refuses at the ask what the handler would refuse, so that no person is asked in vain.
	may func(ctx context.Context, tx pgx.Tx, a actionInput) error
	// line says what it does, before the machine and its input's facts.
	line func(a actionInput) string
	// request is the page route's path values and body, and run its handler.
	request func(a actionInput) (path map[string]string, body map[string]any)
	run     func(s *AssistantActions) func(*http.Request) (any, error)
	// follow is where the action's result stands now, from what the handler answered: nil keeps
	// the answer as it was.
	follow func(ctx context.Context, s *AssistantActions, row actionRow, answer map[string]any) (map[string]any, error)
}

func given(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func tmuxOf(s *AssistantActions) *tmuxCommands { return &tmuxCommands{Pool: s.Pool} }

func hostPath(a actionInput) map[string]string {
	return map[string]string{"machine_id": given(a.Machine), "session_id": given(a.Session)}
}

// onHost is an action's check of the input's session on its machine.
func onHost(check func(ctx context.Context, tx pgx.Tx, session, machine string) error) func(context.Context, pgx.Tx, actionInput) error {
	return func(ctx context.Context, tx pgx.Tx, a actionInput) error {
		return check(ctx, tx, *a.Session, *a.Machine)
	}
}

func inKnownDir(ctx context.Context, tx pgx.Tx, a actionInput) error {
	if a.Dir == nil {
		return nil
	}
	return knownDir(ctx, tx, *a.Machine, *a.Dir)
}

// hasHost is nil when the session has a row on the machine.
func hasHost(ctx context.Context, tx pgx.Tx, session, machine string) error {
	var one int
	err := tx.QueryRow(ctx, `SELECT 1 FROM fleet_session_hosts WHERE session_id = $1 AND machine_id = $2`, session, machine).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.WithReason(http.StatusNotFound, "that session has no row on that machine", "unknown-session")
	}
	return err
}

func stopping(a actionInput) string {
	if a.StopWork != nil && *a.StopWork {
		return ", and stop the work that runs in it"
	}
	return ", only if it is idle"
}

func reopenBody(a actionInput) map[string]any {
	body := map[string]any{"machine_id": *a.Machine}
	if a.StopWork != nil {
		body["stop_work"] = *a.StopWork
	}
	return body
}

func says(line string) func(actionInput) string { return func(actionInput) string { return line } }

// assistantTable are the actions, by their tool's name.
var assistantTable = byTool(slices.Concat(desktopActions, []assistantAction{
	{
		tool: "fleet_session_start", needs: []string{"machine_id", "dir"}, takes: []string{"text"}, textMax: sendTextMax,
		settings: []string{TmuxSpawnSetting}, may: inKnownDir, line: says("Start Claude Code"),
		request: func(a actionInput) (map[string]string, map[string]any) {
			body := map[string]any{"dir": *a.Dir}
			if a.Text != nil {
				body["prompt"] = *a.Text
			}
			return hostPath(a), body
		},
		run: func(s *AssistantActions) func(*http.Request) (any, error) { return tmuxOf(s).spawn }, follow: followCommand,
	},
	{
		tool: "fleet_session_send", needs: []string{"machine_id", "session_id", "text"}, textMax: sendTextMax,
		settings: []string{TmuxSendSetting}, may: onHost(inTmux), line: says("Type a text into a session and send it"),
		request: func(a actionInput) (map[string]string, map[string]any) {
			return hostPath(a), map[string]any{"machine_id": *a.Machine, "text": *a.Text}
		},
		run: func(s *AssistantActions) func(*http.Request) (any, error) { return tmuxOf(s).send }, follow: followCommand,
	},
	{
		tool: "fleet_session_adopt", needs: []string{"machine_id", "session_id"}, takes: []string{"stop_work"},
		settings: adoptSettings, may: onHost(adoptable),
		line:    func(a actionInput) string { return "Bring a live session into tmux" + stopping(a) },
		request: func(a actionInput) (map[string]string, map[string]any) { return hostPath(a), reopenBody(a) },
		run:     func(s *AssistantActions) func(*http.Request) (any, error) { return tmuxOf(s).adopt }, follow: followCommand,
	},
	{
		tool: "fleet_session_restart", needs: []string{"machine_id", "session_id"}, takes: []string{"stop_work"},
		settings: adoptSettings, may: onHost(restartable),
		line:    func(a actionInput) string { return "Restart a session in tmux" + stopping(a) },
		request: func(a actionInput) (map[string]string, map[string]any) { return hostPath(a), reopenBody(a) },
		run:     func(s *AssistantActions) func(*http.Request) (any, error) { return tmuxOf(s).restart }, follow: followCommand,
	},
	{
		tool: "fleet_session_copy", needs: []string{"machine_id", "session_id"},
		settings: adoptSettings, may: onHost(copyable), line: says("Open a copy of a session's conversation in tmux"),
		request: func(a actionInput) (map[string]string, map[string]any) { return hostPath(a), reopenBody(a) },
		run:     func(s *AssistantActions) func(*http.Request) (any, error) { return tmuxOf(s).copy }, follow: followCommand,
	},
	{
		tool: "fleet_continue", takes: []string{"all", "machine_id", "session_id", "text"}, textMax: ContinueTextMax,
		may: func(_ context.Context, _ pgx.Tx, a actionInput) error {
			n := 0
			for _, set := range []bool{a.All != nil, a.Machine != nil, a.Session != nil} {
				if set {
					n++
				}
			}
			if n != 1 || a.All != nil && !*a.All {
				return httpx.Invalid(httpx.Issue{Loc: []string{"body"}, Msg: `give exactly one of "all": true, machine_id or session_id`})
			}
			return nil
		},
		line: func(a actionInput) string {
			line := "Tell every live session of the fleet"
			switch {
			case a.Machine != nil:
				line = "Tell every live session of a machine"
			case a.Session != nil:
				line = "Tell a session"
			}
			if a.Text == nil {
				return line + " the fleet's default message"
			}
			return line + " a text"
		},
		request: func(a actionInput) (map[string]string, map[string]any) {
			body := map[string]any{}
			switch {
			case a.All != nil:
				body["all"] = true
			case a.Machine != nil:
				body["machine_id"] = *a.Machine
			case a.Session != nil:
				body["session_id"] = *a.Session
			}
			if a.Text != nil {
				body["text"] = *a.Text
			}
			return nil, body
		},
		run: func(s *AssistantActions) func(*http.Request) (any, error) {
			return (&continueRoute{pool: s.Pool, starter: s.Continues}).fromPerson
		},
	},
	{
		tool: "fleet_machine_rescan", needs: []string{"machine_id"}, line: says("Check a machine's Claude logins again"),
		request: func(a actionInput) (map[string]string, map[string]any) { return hostPath(a), nil },
		run:     func(s *AssistantActions) func(*http.Request) (any, error) { return (&rescans{Pool: s.Pool}).request }, follow: followRescan,
	},
	{
		tool: "fleet_session_refresh", needs: []string{"machine_id", "session_id"}, may: onHost(hasHost),
		line:    says("Send a session's files that ScadBuddy does not have"),
		request: func(a actionInput) (map[string]string, map[string]any) { return hostPath(a), nil },
		run:     func(s *AssistantActions) func(*http.Request) (any, error) { return (&Files{Pool: s.Pool}).refresh }, follow: followPush,
	},
	{
		tool: "fleet_session_archive", needs: []string{"machine_id", "session_id", "archived"}, may: onHost(hasHost),
		line: func(a actionInput) string {
			if *a.Archived {
				return "Archive an ended session"
			}
			return "Take a session out of the archive"
		},
		request: func(a actionInput) (map[string]string, map[string]any) {
			return hostPath(a), map[string]any{"archived": *a.Archived}
		},
		run: func(s *AssistantActions) func(*http.Request) (any, error) { return (&Files{Pool: s.Pool}).archive }, follow: followPush,
	},
	{
		tool: "fleet_session_summary", needs: []string{"session_id"}, takes: []string{"text"}, textMax: SummaryMax, signedIn: true,
		line: func(a actionInput) string {
			if a.Text == nil {
				return "Clear a session's summary"
			}
			return "Set a session's summary"
		},
		request: func(a actionInput) (map[string]string, map[string]any) {
			return hostPath(a), map[string]any{"text": given(a.Text)}
		},
		run: func(s *AssistantActions) func(*http.Request) (any, error) { return summaryHandler(s.Pool) },
	},
	{
		tool: "fleet_shell_open", needs: []string{"machine_id"}, takes: []string{"dir"}, signedIn: true, own: true,
		settings: []string{TmuxShellSetting}, may: inKnownDir, line: says("Open a recorded login shell"),
		request: shellBody, run: startsShell, follow: followShell,
	},
	{
		tool: "fleet_command_run", needs: []string{"machine_id", "dir", "text"}, textMax: shellCommandMax, signedIn: true, own: true,
		settings: []string{TmuxShellSetting}, may: inKnownDir,
		line:    says("Run one command in a recorded shell, and give its output to the assistant"),
		request: shellBody, run: startsShell, follow: followRun,
	},
	{
		tool: "fleet_shell_stop", needs: []string{"shell_id"}, signedIn: true, own: true, line: says("Stop a recorded shell"),
		request: func(a actionInput) (map[string]string, map[string]any) {
			return map[string]string{"shell_id": *a.Shell}, nil
		},
		run: func(s *AssistantActions) func(*http.Request) (any, error) { return s.Shells.stop }, follow: followShell,
	},
}))

func byTool(list []assistantAction) map[string]*assistantAction {
	out := map[string]*assistantAction{}
	for i := range list {
		out[list[i].tool] = &list[i]
	}
	return out
}

var actionFields = []string{"machine_id", "session_id", "shell_id", "dir", "text", "stop_work", "archived", "all",
	"desktop_id", "keys", "x", "y", "button", "clicks"}

func readAsk(r *http.Request) (asked, error) {
	var a asked
	b, err := crud.ReadBody(r, append([]string{"tool", "asked_by"}, actionFields...)...)
	if err != nil {
		return a, err
	}
	tool := b.Text("tool", 1, 64)
	if by := b.Need("asked_by", "kind", "id", "label"); by != nil {
		a.by, a.id, a.tag = by.Text("kind", 1, askerMax), by.Text("id", 1, askerMax), by.Text("label", 1, askerMax)
		by.Done()
		if strings.ContainsFunc(a.id, unicode.IsControl) || unseen(a.id) != 0 {
			b.Fail([]string{"asked_by", "id"}, "it holds a character that does not show")
		}
	}
	if a.action = assistantTable[tool]; a.action == nil {
		b.Fail([]string{"tool"}, "it is no fleet action of the assistant")
		return a, b.Err()
	}
	for _, f := range actionFields {
		switch need := slices.Contains(a.action.needs, f); {
		case need && (!b.Present(f) || b.Null(f)):
			b.FailAt([]string{f}, "Field required")
		case !need && !slices.Contains(a.action.takes, f) && b.Present(f):
			b.FailAt([]string{f}, "Extra inputs are not permitted")
		}
	}
	a.Machine = b.OptText("machine_id", 64, 64, machinePattern)
	a.Session, a.Shell = b.OptUUID("session_id"), b.OptUUID("shell_id")
	a.Dir = b.OptText("dir", 1, pathMax, absolutePattern)
	a.Text = b.OptText("text", 1, max(1, a.action.textMax), nil)
	a.StopWork, a.Archived, a.All = b.OptBool("stop_work"), b.OptBool("archived"), b.OptBool("all")
	a.Desktop, a.Keys = b.OptText("desktop_id", 1, 80, desktopID), b.OptText("keys", 1, 40, desktopKeys)
	a.X, a.Y = b.OptIntRange("x", 0, desktopSideMax), b.OptIntRange("y", 0, desktopSideMax)
	a.Button, a.Clicks = b.OptChoice("button", "left", "middle", "right"), b.OptIntRange("clicks", 1, 2)
	if a.Text != nil {
		if problem := SendTextProblem(*a.Text); problem != "" {
			b.Fail([]string{"text"}, problem)
		}
	}
	// A page would show none of these, and the approver must read the whole input.
	for name, v := range map[string]*string{"text": a.Text, "dir": a.Dir} {
		if v == nil {
			continue
		}
		if c := unseen(*v); c != 0 {
			b.Fail([]string{name}, fmt.Sprintf("it holds %U, which its approver cannot see", c))
		}
	}
	return a, b.Err()
}

// hash is the approval's HMAC of the action's input.
func (a asked) hash(kek *seal.KEK) (string, error) {
	raw, err := json.Marshal(a.actionInput)
	if err != nil {
		return "", err
	}
	return seal.InputHash(seal.InputHashKey(kek), a.action.tool, string(raw))
}

func (s *AssistantActions) same(a asked, approved string) bool {
	raw, err := json.Marshal(a.actionInput)
	return err == nil && hashedAs(s.Keys, a.action.tool, string(raw), approved)
}

// who names the asker for the person who approves and in the audit: its principal's id, whole, and the
// agent's label of it. The label alone would not do: every browser's is "You", which the approver reads
// as themselves.
func (a asked) who() string {
	if a.by == "browser" {
		if strings.HasPrefix(a.id, "user:") {
			return a.id
		}
		return a.id + " (not signed in)"
	}
	r := []rune(strings.Map(func(c rune) rune {
		if unicode.IsControl(c) || unseen(string(c)) != 0 {
			return -1
		}
		return c
	}, a.tag))
	return a.id + " (" + string(r[:min(len(r), askerShown)]) + ")"
}

// shown is all a person approves: what is done, where, and the whole text.
func (a asked) shown(w where) string {
	parts := []string{a.action.line(a.actionInput)}
	if len(w.hosts) > 0 {
		parts = append(parts, "Machine: "+strings.Join(w.hosts, ", "))
	}
	if w.desktop != "" {
		parts = append(parts, "Desktop: "+w.desktop)
	}
	if w.name != "" {
		parts = append(parts, "Session name: "+w.name)
	}
	if w.opened != "" {
		parts = append(parts, "Shell opened: "+w.opened)
	}
	for _, f := range []struct {
		name  string
		value *string
	}{{"Machine id", a.Machine}, {"Directory", a.Dir}, {"Session", a.Session}, {"Shell", a.Shell}, {"Desktop id", a.Desktop}} {
		if f.value != nil {
			parts = append(parts, f.name+": "+*f.value)
		}
	}
	if a.action.tool == "fleet_shell_open" && a.Dir == nil {
		parts = append(parts, "Directory: the home directory")
	}
	parts = append(parts, "Asked by: "+a.who())
	text := a.Text
	if text == nil && a.action.tool == "fleet_continue" {
		text = new(PersonContinueText)
	}
	if text == nil {
		return strings.Join(parts, "\n")
	}
	length, digest := textFacts(*text)
	return strings.Join(append(parts, fmt.Sprintf("Text: %d characters (sha256 %s)", length, digest)), "\n") +
		approvals.FleetText + "The whole text:\n" + *text
}

// where is what the input's ids name, for the person who approves: the machines (the input's, its
// shell's, or each that has a row of its session), the session's name and when the shell was opened.
// A name that a page would not show as it is, is not shown at all.
type where struct {
	hosts        []string
	name, opened string
	// desktop is the address of the input's desktop.
	desktop string
}

func (a asked) where(ctx context.Context, tx pgx.Tx) (w where, err error) {
	names, err := queryAll(ctx, tx, pgx.RowTo[string], `SELECT hostname FROM fleet_machines WHERE id = $1
		OR id = (SELECT machine_id FROM fleet_shells WHERE id = $2::uuid AND deleted_at IS NULL)
		OR $1::text IS NULL AND id IN (SELECT machine_id FROM fleet_session_hosts WHERE session_id = $3::uuid)
		ORDER BY hostname`, a.Machine, a.Shell, a.Session)
	if err != nil {
		return w, err
	}
	if len(names) == 0 {
		switch {
		case a.Machine != nil:
			return w, unknownMachine()
		case a.Shell != nil:
			return w, unknownShell()
		case a.Session != nil:
			return w, httpx.WithReason(http.StatusNotFound, "no fleet session has that id", "unknown-session")
		}
	}
	for i, n := range names {
		if unseen(n) != 0 {
			names[i] = "(a name with characters that do not show)"
		}
	}
	w.hosts = names
	if a.Desktop != nil {
		if w.desktop, err = a.lookedAt(ctx, tx); err != nil {
			return w, err
		}
		if w.desktop == "" && a.action.tool != desktopLook {
			return w, httpx.WithReason(http.StatusNotFound, "no look of yours showed that desktop", "unknown-desktop")
		}
	}
	if a.Session != nil {
		err := tx.QueryRow(ctx, `SELECT coalesce((SELECT name FROM fleet_session_hosts WHERE session_id = $1::uuid
			AND name IS NOT NULL AND ($2::text IS NULL OR machine_id = $2) ORDER BY last_seen DESC LIMIT 1), '')`,
			a.Session, a.Machine).Scan(&w.name)
		if err != nil {
			return w, err
		}
		if unseen(w.name) != 0 {
			w.name = ""
		}
	}
	if a.Shell != nil {
		var opened time.Time
		if err := tx.QueryRow(ctx, `SELECT opened_at FROM fleet_shells WHERE id = $1::uuid`, a.Shell).Scan(&opened); err != nil {
			return w, err
		}
		w.opened = opened.UTC().Format("2006-01-02 15:04:05 UTC")
	}
	return w, nil
}

// ready is 503 not-migrated until the API has applied actionsMigration.
func ready(ctx context.Context, q rowQuerier) error {
	on, err := migrated(ctx, q, &actionsReady, actionsMigration)
	if err == nil && !on {
		return httpx.WithReason(http.StatusServiceUnavailable, "the fleet's actions are not ready: the API has not migrated yet", "not-migrated")
	}
	return err
}

// ask records an action as a pending action and runs nothing.
func (s *AssistantActions) ask(r *http.Request, _ crud.Params) (any, error) {
	a, err := readAsk(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	// Every browser that is not signed in has one id, and so has every MCP client that is not: the id does
	// not say who asks.
	if a.action.own && (a.by == "anonymous" || a.by == "browser" && !strings.HasPrefix(a.id, "user:")) {
		return nil, httpx.WithReason(http.StatusForbidden, "sign in to ask for a shell, a command or a remote desktop", "asker-signed-out")
	}
	hash, err := a.hash(s.Keys.Current)
	if err != nil {
		return nil, err
	}
	var id string
	var expires time.Time
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := ready(ctx, tx); err != nil {
			return err
		}
		if _, err := assistantMay(ctx, tx); err != nil {
			return err
		}
		for _, setting := range a.action.settings {
			on, err := SettingOn(ctx, tx, setting)
			if err != nil {
				return err
			}
			if !on {
				return settingOff(setting)
			}
		}
		if a.Machine != nil {
			if _, err := online(ctx, tx, *a.Machine); err != nil {
				return err
			}
		}
		if a.action.may != nil {
			if err := a.action.may(ctx, tx, a.actionInput); err != nil {
				return err
			}
		}
		w, err := a.where(ctx, tx)
		if err != nil {
			return err
		}
		// Two asks at once count one after the other.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('scadbuddy:fleet_assistant_actions', 0))`); err != nil {
			return err
		}
		var waiting int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM ai_approvals WHERE starts_with(tool, $1) AND decision IS NULL
			AND expires_at > now()`, approvals.FleetTools).Scan(&waiting); err != nil {
			return err
		}
		if waiting >= actionsWaitingMax {
			return httpx.WithReason(http.StatusConflict,
				fmt.Sprintf("%d fleet actions already wait for a person's approval", waiting), "too-many-actions")
		}
		return tx.QueryRow(ctx, `INSERT INTO ai_approvals (id, session_id, turn_id, tool_use_id, tool, input_summary,
			input_hash, tier, requested_by_kind, requested_by_id, requested_by_label, created_at, expires_at)
			VALUES (gen_random_uuid(), NULL, NULL, $1 || ':' || gen_random_uuid()::text, $1, $2, $3, 'outward', $4, $5, $6,
			now(), now() + make_interval(secs => $7)) RETURNING id::text, expires_at`,
			a.action.tool, a.shown(w), hash, a.by, a.id, a.who(), actionTTL.Seconds()).
			Scan(&id, &expires)
	})
	if err != nil {
		return nil, err
	}
	at := crud.Time(expires)
	return actionView{ActionID: id, Tool: a.action.tool, State: "pending_approval", ExpiresAt: &at}, nil
}

// actionView is where an action stands. State is pending_approval, approved (not confirmed yet),
// denied, expired, cancelled or revoked before it runs; then running, done or unknown (it may or may
// not have run); then used, once its row is gone (actionsKept). Result is what it answered, as it stands now.
type actionView struct {
	ActionID  string         `json:"action_id"`
	Tool      string         `json:"tool"`
	State     string         `json:"state"`
	ExpiresAt *crud.Time     `json:"expires_at"`
	Result    map[string]any `json:"result"`
}

// actionRow is an action's approval, as its asker reads it.
type actionRow struct {
	id, tool, state  string
	hash             string
	deciderKind, who *string
	expires          time.Time
	// actedAs is the person it ran for, once it ran.
	actedAs string
}

func loadAction(ctx context.Context, q rowQuerier, id, kind, asker, lock string) (actionRow, error) {
	a := actionRow{id: id}
	err := q.QueryRow(ctx, `SELECT tool, CASE WHEN decision IS NULL AND expires_at <= now() THEN 'expired'
			WHEN decision IS NULL THEN 'pending_approval' WHEN decision <> 'approved' THEN decision
			WHEN consumed_at IS NOT NULL THEN 'used' WHEN revoked_at IS NOT NULL THEN 'revoked'
			WHEN usable_until <= now() THEN 'expired' ELSE 'approved' END,
			input_hash, decided_by_kind, decided_by_id, coalesce(usable_until, expires_at)
		FROM ai_approvals WHERE id = $1::uuid AND starts_with(tool, $2) AND session_id IS NULL
			AND requested_by_kind = $3 AND requested_by_id = $4`+lock, id, approvals.FleetTools, kind, asker).
		Scan(&a.tool, &a.state, &a.hash, &a.deciderKind, &a.who, &a.expires)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && assistantTable[a.tool] == nil {
		return a, httpx.WithReason(http.StatusNotFound, "you asked for no fleet action of that id", "unknown-action")
	}
	return a, err
}

// view is the action as its asker sees it.
func (s *AssistantActions) view(ctx context.Context, a actionRow) (actionView, error) {
	v := actionView{ActionID: a.id, Tool: a.tool, State: a.state}
	if a.state != "used" {
		at := crud.Time(a.expires)
		v.ExpiresAt = &at
		return v, nil
	}
	var raw []byte
	err := s.Pool.QueryRow(ctx, `SELECT CASE WHEN state = 'running' AND started_at < now() - $2::interval THEN 'unknown' ELSE state END,
			result, acted_as FROM fleet_assistant_actions WHERE approval_id = $1::uuid`, a.id, seconds(actionRunMax+30*time.Second)).
		Scan(&v.State, &raw, &a.actedAs)
	if errors.Is(err, pgx.ErrNoRows) {
		return v, nil
	}
	if err != nil || raw == nil {
		return v, err
	}
	if err := json.Unmarshal(raw, &v.Result); err != nil {
		return v, err
	}
	if follow := assistantTable[a.tool].follow; follow != nil {
		now, err := follow(ctx, s, a, v.Result)
		if err != nil {
			return v, err
		}
		if now != nil {
			v.Result = now
		}
	}
	return v, nil
}

func (s *AssistantActions) get(r *http.Request, p crud.Params) (any, error) {
	if err := queryOnly(r, "asked_by_kind", "asked_by_id", "approval", "no_output"); err != nil {
		return nil, err
	}
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	kind, err := crud.QueryText(r, "asked_by_kind", askerMax)
	if err != nil {
		return nil, err
	}
	asker, err := crud.QueryText(r, "asked_by_id", askerMax)
	if err != nil {
		return nil, err
	}
	if err := ready(r.Context(), s.Pool); err != nil {
		return nil, err
	}
	if r, err = approvedBy(r, s.Pool, s.Keys, approvedCall{tool: "fleet_action_get", kind: kind, asker: asker,
		input: map[string]any{"action_id": p["id"], "unredacted": true}}); err != nil {
		return nil, err
	}
	// An assistant session gets no output, so it is not read, or audited as read.
	if without, err := queryBool(r, "no_output"); err != nil {
		return nil, err
	} else if without {
		r = r.WithContext(context.WithValue(r.Context(), noOutputKey{}, true))
	}
	a, err := loadAction(r.Context(), s.Pool, id, kind, asker, "")
	if err != nil {
		return nil, err
	}
	return s.view(r.Context(), a)
}

// approver is the caller an action runs as: the person who approved it in the UI. A browser that is
// not signed in is auth.PersonAnonymousAsSetting's principal while auth.PersonAlsoSetting names
// auth.AlsoAnonymous, as on the Fleet page, but never for a signedIn action. The agent service names a
// browser the assistant drives (a delegated session) as one not signed in, so it never passes for its
// person. Another agent's approval grant is no person.
func (a actionRow) approver(ctx context.Context, q rowQuerier, also []string) (auth.Caller, error) {
	if a.deciderKind == nil || a.who == nil || *a.deciderKind != "browser" {
		return auth.Caller{}, httpx.WithReason(http.StatusForbidden,
			"a fleet action needs a person's approval in the ScadBuddy UI, not another agent's", "approval-not-a-person")
	}
	if strings.HasPrefix(*a.who, "user:") {
		return auth.Caller{Kind: auth.KindPerson, SessionKind: "login", Principal: *a.who}, nil
	}
	how := ": sign in and approve it again"
	if !assistantTable[a.tool].signedIn {
		if slices.Contains(also, auth.AlsoAnonymous) {
			as, err := auth.ReadAnonymousAs(ctx, q)
			if err != nil || as != "" {
				return auth.Caller{Kind: auth.KindAnonymous, Principal: as}, err
			}
		}
		how += ", or let the setting " + auth.PersonAlsoSetting + " name `" + auth.AlsoAnonymous + "`"
	}
	return auth.Caller{}, httpx.WithReason(http.StatusForbidden, "whoever approved it was not signed in"+how, "approver-signed-out")
}

// confirm runs an approved action, once, and answers its view. A refusal after the approval (a setting
// off, the machine offline) leaves the approval as it is, to confirm again while it lasts.
func (s *AssistantActions) confirm(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	a, err := readAsk(r)
	if err != nil {
		return nil, err
	}
	// The run goes on when the asker stops waiting, so its end is recorded.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), actionRunMax)
	defer cancel()
	var row actionRow
	var also []string
	var caller auth.Caller
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := ready(ctx, tx); err != nil {
			return err
		}
		if row, err = loadAction(ctx, tx, id, a.by, a.id, " FOR UPDATE"); err != nil {
			return err
		}
		if row.tool != a.action.tool || !s.same(a, row.hash) {
			return httpx.WithReason(http.StatusConflict, "that is not the action and the input that was asked for", "approval-mismatch")
		}
		switch row.state {
		case "approved":
		case "used":
			return nil
		case "pending_approval":
			return httpx.WithReason(http.StatusConflict, "no person has approved it yet", "approval-pending")
		default:
			return httpx.WithReason(http.StatusConflict, "it was not approved: "+row.state, "approval-"+row.state)
		}
		if also, err = assistantMay(ctx, tx); err != nil {
			return err
		}
		if caller, err = row.approver(ctx, tx, also); err != nil {
			return err
		}
		if a.action.own && a.by == "browser" && caller.Principal != a.id {
			return httpx.WithReason(http.StatusForbidden,
				"another person asked for it than the one who approved it", "approver-not-asker")
		}
		if a.Machine != nil {
			if _, err := online(ctx, tx, *a.Machine); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE ai_approvals SET consumed_at = now() WHERE id = $1::uuid`, id); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO fleet_assistant_actions (approval_id, tool, acted_as) VALUES ($1::uuid, $2, $3)`,
			id, row.tool, caller.Principal)
		return err
	})
	if err != nil {
		return nil, err
	}
	if row.state == "used" {
		return s.view(ctx, row)
	}
	caller.Via = "the assistant for " + a.who()
	answer, err := a.run(ctx, s, caller, also)
	return s.ended(ctx, row, answer, err)
}

// run calls the page's handler as caller, with what the gate would have read of
// auth.PersonAlsoSetting for a route that takes it.
func (a asked) run(ctx context.Context, s *AssistantActions, caller auth.Caller, also []string) (map[string]any, error) {
	ctx = auth.WithCaller(ctx, caller)
	if !a.action.signedIn {
		ctx = auth.WithPersonAlso(ctx, also)
	}
	path, body := a.action.request(a.actionInput)
	var raw []byte
	if body != nil {
		var err error
		if raw, err = json.Marshal(body); err != nil {
			return nil, err
		}
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, "/", bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	for name, v := range path {
		r.SetPathValue(name, v)
	}
	got, err := a.action.run(s)(r)
	if err != nil {
		return nil, err
	}
	if raw, err = json.Marshal(got); err != nil {
		return nil, err
	}
	var answer map[string]any
	if err := json.Unmarshal(raw, &answer); err != nil {
		return nil, err
	}
	// The row keeps no text: a shell's command and a session's summary are the person's to read.
	for _, name := range []string{"command", "summary"} {
		delete(answer, name)
	}
	return answer, nil
}

// ended records how the run ended. A refusal (an httpx.Problem) started nothing, so it gives the
// approval back; a continue's leaves an ai_operations row that did not start (continueRoute.start). After any other failure no one knows, so the approval stays used.
func (s *AssistantActions) ended(ctx context.Context, row actionRow, answer map[string]any, failed error) (any, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	var refused *httpx.Problem
	if errors.As(failed, &refused) {
		err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `DELETE FROM fleet_assistant_actions WHERE approval_id = $1::uuid`, row.id); err != nil {
				return err
			}
			_, err := tx.Exec(ctx, `UPDATE ai_approvals SET consumed_at = NULL WHERE id = $1::uuid`, row.id)
			return err
		})
		if err != nil {
			slog.WarnContext(ctx, "a refused fleet action's approval was not given back", "action", row.id, "error", err.Error())
		}
		return nil, failed
	}
	state := "done"
	var result any
	if failed != nil {
		state = "unknown"
		slog.ErrorContext(ctx, "a fleet action broke off", "action", row.id, "tool", row.tool, "error", failed.Error())
	} else {
		raw, err := json.Marshal(answer)
		if err != nil {
			return nil, err
		}
		result = string(raw)
	}
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE fleet_assistant_actions SET state = $2, result = $3::jsonb, ended_at = now()
			WHERE approval_id = $1::uuid`, row.id, state, result); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE ai_approvals SET input_summary = split_part(input_summary, $2, 1) WHERE id = $1::uuid`,
			row.id, approvals.FleetText)
		return err
	})
	if err != nil {
		return nil, err
	}
	row.state = "used"
	return s.view(ctx, row)
}

// clearActions takes the text out of the summary of each action that no one can approve or confirm
// any more, and deletes the rows of the actions that are actionsKept old.
func clearActions(ctx context.Context, pool *pgxpool.Pool) error {
	if _, err := pool.Exec(ctx, `UPDATE ai_approvals SET input_summary = split_part(input_summary, $2, 1)
		WHERE starts_with(tool, $1) AND strpos(input_summary, $2) > 0
			AND (decision <> 'approved' OR revoked_at IS NOT NULL OR consumed_at < now() - $3::interval
				OR coalesce(usable_until, expires_at) <= now())`,
		approvals.FleetTools, approvals.FleetText, seconds(2*actionRunMax)); err != nil {
		return err
	}
	if on, err := migrated(ctx, pool, &actionsReady, actionsMigration); err != nil || !on {
		return err
	}
	_, err := pool.Exec(ctx, `DELETE FROM fleet_assistant_actions WHERE started_at < now() - $1::interval`, seconds(actionsKept))
	return err
}

// --- Where a result stands ---------------------------------------------------------------

// followCommand is the tmux command now, with new_session_id once the machine reported the session it
// started or copied.
func followCommand(ctx context.Context, s *AssistantActions, _ actionRow, answer map[string]any) (map[string]any, error) {
	c, err := scanCommand(s.Pool.QueryRow(ctx, `SELECT `+commandSelect+` FROM fleet_machine_commands c WHERE c.id = $1::uuid`, answer["id"]))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var seen *string
	if c.CopySessionID != nil {
		err := s.Pool.QueryRow(ctx, `SELECT session_id::text FROM fleet_session_hosts
			WHERE session_id = $1::uuid AND machine_id = $2`, *c.CopySessionID, c.MachineID).Scan(&seen)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
	}
	return map[string]any{"command_id": c.ID, "machine_id": c.MachineID, "session_id": c.SessionID, "dir": c.Dir,
		"tmux_session": c.TmuxSession, "state": c.State, "reason": c.Reason, "new_session_id": seen}, nil
}

func followRescan(ctx context.Context, s *AssistantActions, _ actionRow, answer map[string]any) (map[string]any, error) {
	now, err := scanRescan(s.Pool.QueryRow(ctx, `SELECT `+rescanColumns+` FROM fleet_machines m WHERE m.id = $1`, answer["machine_id"]))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	seq, _ := answer["seq"].(float64)
	return map[string]any{"machine_id": now.MachineID, "hostname": now.Hostname, "pending": now.DoneSeq < int64(seq), "ran_at": now.RanAt}, err
}

func followPush(ctx context.Context, s *AssistantActions, _ actionRow, answer map[string]any) (map[string]any, error) {
	session, _ := answer["session_id"].(string)
	machine, _ := answer["machine_id"].(string)
	key := hostKey{session, machine}
	pushes, err := pushesOf(ctx, s.Pool, []hostKey{key})
	if err != nil {
		return nil, err
	}
	answer["push"] = pushes[key]
	return answer, nil
}

// --- Reads that show no text of a session ------------------------------------------------

type assistantSession struct {
	SessionID string          `json:"session_id"`
	Name      *string         `json:"name"`
	MachineID string          `json:"machine_id"`
	Hostname  string          `json:"hostname"`
	Cwd       *string         `json:"cwd"`
	GitBranch *string         `json:"git_branch"`
	Status    *string         `json:"status"`
	InTmux    bool            `json:"in_tmux"`
	LastSeen  crud.Time       `json:"last_seen"`
	Uploads   *sessionUploads `json:"uploads"`
}

// listed is a read's machine and limit.
func (s *AssistantActions) listed(r *http.Request) (machine *string, limit int64, err error) {
	ctx := r.Context()
	if _, err := assistantMay(ctx, s.Pool); err != nil {
		return nil, 0, err
	}
	if m := r.URL.Query().Get("machine_id"); m != "" {
		if !machinePattern.MatchString(m) {
			return nil, 0, unknownMachine()
		}
		machine = &m
	}
	limit, err = intParam(r, "limit", shellsPage, 1, shellsPageMax)
	return machine, limit, err
}

// sessions lists the live sessions, the most recently seen first, with their files that are only on
// the machine.
func (s *AssistantActions) sessions(r *http.Request, _ crud.Params) (any, error) {
	machine, limit, err := s.listed(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	list, err := queryAll(ctx, s.Pool, func(row pgx.CollectableRow) (assistantSession, error) {
		var one assistantSession
		var seen time.Time
		err := row.Scan(&one.SessionID, &one.Name, &one.MachineID, &one.Hostname, &one.Cwd, &one.GitBranch, &one.Status, &one.InTmux, &seen)
		one.LastSeen = crud.Time(seen)
		return one, err
	}, `SELECT h.session_id::text, h.name, h.machine_id, m.hostname, h.cwd, h.git_branch, h.status, h.tmux_pane IS NOT NULL, h.last_seen
		FROM fleet_session_hosts h JOIN fleet_machines m ON m.id = h.machine_id
		WHERE h.live AND ($1::text IS NULL OR h.machine_id = $1)
		ORDER BY h.last_seen DESC, h.session_id, h.machine_id LIMIT $2`, machine, limit+1)
	if err != nil {
		return nil, err
	}
	more := int64(len(list)) > limit
	if more {
		list = list[:limit]
	}
	keys := make([]hostKey, len(list))
	for i, one := range list {
		keys[i] = hostKey{one.SessionID, one.MachineID}
	}
	uploads, err := uploadsOf(ctx, s.Pool, keys)
	if err != nil {
		return nil, err
	}
	for i, k := range keys {
		list[i].Uploads = uploads[k]
	}
	if list == nil {
		list = []assistantSession{}
	}
	return map[string]any{"sessions": list, "more": more}, nil
}

// madeBy is the SQL that an approved action of the asker $4 $5 opened shell s.
const madeBy = `s.deleted_at IS NULL AND EXISTS (SELECT 1 FROM fleet_assistant_actions x JOIN ai_approvals p ON p.id = x.approval_id
	WHERE x.tool IN ('fleet_shell_open', 'fleet_command_run') AND x.result->>'id' = s.id::text
		AND p.requested_by_kind = $4 AND p.requested_by_id = $5)`

// shells lists the recorded shells the asker may know of, the newest first: a person's, as on the page
// (shellReadable), or those that another asker's own approved actions opened. It shows no command,
// which can hold a secret.
func (s *AssistantActions) shells(r *http.Request, _ crud.Params) (any, error) {
	machine, limit, err := s.listed(r)
	if err != nil {
		return nil, err
	}
	kind, err := crud.QueryText(r, "asked_by_kind", askerMax)
	if err != nil {
		return nil, err
	}
	asker, err := crud.QueryText(r, "asked_by_id", askerMax)
	if err != nil {
		return nil, err
	}
	if err := ready(r.Context(), s.Pool); err != nil {
		return nil, err
	}
	principal, mine, args := "", madeBy, []any{kind, asker}
	if kind == "browser" && strings.HasPrefix(asker, "user:") {
		principal, mine, args = asker, shellReadable, nil
	}
	list, err := queryAll(r.Context(), s.Pool, func(row pgx.CollectableRow) (map[string]any, error) {
		one, err := scanShell(row)
		return shellFacts(one), err
	}, shellSelect+` WHERE `+mine+` AND ($2::text IS NULL OR s.machine_id = $2)
		ORDER BY s.opened_at DESC, s.id DESC LIMIT $3`, append([]any{principal, machine, limit}, args...)...)
	if err != nil {
		return nil, err
	}
	if list == nil {
		list = []map[string]any{}
	}
	return map[string]any{"shells": list}, nil
}
