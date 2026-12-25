package fleet

// A person's commands to a machine's fleetd (#9413; spec 2026-12-01-fleet-tmux-sessions-design):
// spawn (Claude Code in a new detached tmux session) and send (text typed into a live session's
// tmux pane). A counter carries no text, so the commands are rows of fleet_machine_commands; the
// rescan read tells fleetd how many wait (rescan.go), and fleetd lists, claims and reports them
// over its own fleet-rotator routes. A send's text, or a spawn's prompt, leaves core only in the claim's answer, which
// clears it. Send is remote code execution on the machine by design: it is off by default, only
// for the machine's owner unless a setting says any person, and its audit keeps the text's
// length and SHA-256, never the text. A capture (#9904) reads a session's pane for a read-only view:
// it is gated as a send, fleetd reports the pane's text with its result, and the person's next read
// takes the text and deletes the row. No audit names a capture. An adopt brings a live session that
// fleet did not start into tmux, so the three above work on it: it can end and reopen the session's
// process, so it needs both the spawn's and the send's setting. A restart opens a session's conversation
// again in tmux, one that ended or one that still runs in a terminal, with the same two settings. A copy opens a copy of a conversation
// in tmux beside the session, which goes on: the way into one that another program runs.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// The stored switches of #9413. No row, or any value but true, is off.
const (
	// RemoteControlSetting: fleetd types /remote-control into a rotated dir's tmux sessions.
	RemoteControlSetting = "fleet_remote_control_after_rotation"
	// TmuxSpawnSetting: a person may ask a machine for a new tmux session.
	TmuxSpawnSetting = "fleet_tmux_spawn"
	// TmuxSendSetting: a person may send text to a machine's tmux session.
	TmuxSendSetting = "fleet_tmux_send"
	// TmuxAnyPersonSetting: any person signed in may spawn or send on any machine.
	TmuxAnyPersonSetting = "fleet_tmux_any_person"
	// TmuxTerminalSetting: a person may open a live terminal on a machine's tmux session.
	TmuxTerminalSetting = "fleet_tmux_terminal"
)

const (
	// commandMaxAge is how long a command waits for fleetd: an older pending one reads as
	// expired and is never claimed, and an older claimed one with no result reads as lost.
	commandMaxAge = 5 * time.Minute
	// commandsWaitingMax bounds the pending commands of one machine.
	commandsWaitingMax = 20
	// commandsShown is how many of the newest commands the Fleet page reads.
	commandsShown = 50
	// knownDirsMax is how many directories a machine offers for a spawn.
	knownDirsMax = 50
	// sendTextMax is the most characters a send types.
	sendTextMax = 8000
	// sendBodyMax bounds a send's body: the text as JSON escapes, and the machine id.
	sendBodyMax = 64 << 10
	// captureTextMax is the most characters of a pane's text a capture reports.
	captureTextMax = 256 << 10
	// resultBodyMax bounds a result: a capture's text as JSON escapes, and the other fields.
	resultBodyMax = 2 << 20
	// remoteControlMax is the most sessions one rotation's Remote Control result names.
	remoteControlMax = 500
	// capturesInFlightMax bounds one person's captures of one pane that wait for fleetd, over
	// every view: a reload makes a new view, and while fleetd is offline each would queue one.
	capturesInFlightMax = 4
	// closedViewAfter is how long another view's answered capture waits for its view: a shown
	// Terminal tab reads every 2 s (the frontend's PANE_POLL_MS), so an older one is a closed or hidden tab's.
	closedViewAfter = 30 * time.Second
)

var (
	reasonPattern  = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)
	tmuxNamePatten = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// commandAge is commandMaxAge as an SQL interval.
var commandAge = fmt.Sprintf("%d seconds", int(commandMaxAge.Seconds()))

// closedViewAge is closedViewAfter as an SQL interval.
var closedViewAge = fmt.Sprintf("%d seconds", int(closedViewAfter.Seconds()))

// command is a row of fleet_machine_commands as a reader sees it. State is computed: a pending
// command past commandMaxAge is expired, a claimed one past it is lost. It never carries text.
type command struct {
	ID          string     `json:"id"`
	MachineID   string     `json:"machine_id"`
	Kind        string     `json:"kind"`
	SessionID   *string    `json:"session_id"`
	Dir         *string    `json:"dir"`
	TmuxSession *string    `json:"tmux_session"`
	TextLength  *int64     `json:"text_length"`
	RequestedAt crud.Time  `json:"requested_at"`
	State       string     `json:"state"`
	ClaimedAt   *crud.Time `json:"claimed_at"`
	DoneAt      *crud.Time `json:"done_at"`
	Reason      *string    `json:"reason"`
	// StopWork is an adopt's or a restart's: the person confirmed that running work may stop.
	StopWork bool `json:"stop_work"`
	// CopySessionID is a copy's or a spawn's: the id of the new session, which core names.
	CopySessionID *string `json:"copy_session_id"`
}

const commandColumns = `c.id::text, c.machine_id, c.kind, c.session_id::text, c.dir, c.tmux_session, c.text_length,
	c.requested_at,
	CASE WHEN c.state = 'pending' AND c.requested_at < now() - '` + "%[1]s" + `'::interval THEN 'expired'
		WHEN c.state = 'claimed' AND c.claimed_at < now() - '` + "%[1]s" + `'::interval THEN 'lost'
		ELSE c.state END,
	c.claimed_at, c.done_at, c.reason, c.stop_work, c.copy_session_id::text`

var commandSelect = fmt.Sprintf(commandColumns, commandAge)

func collectCommand(row pgx.CollectableRow) (command, error) { return scanCommand(row) }

func scanCommand(row pgx.Row) (command, error) {
	var (
		c              command
		asked          time.Time
		claimed, ended *time.Time
	)
	err := row.Scan(&c.ID, &c.MachineID, &c.Kind, &c.SessionID, &c.Dir, &c.TmuxSession, &c.TextLength,
		&asked, &c.State, &claimed, &ended, &c.Reason, &c.StopWork, &c.CopySessionID)
	if t := crud.TimeOf(&asked); t != nil {
		c.RequestedAt = *t
	}
	c.ClaimedAt, c.DoneAt = crud.TimeOf(claimed), crud.TimeOf(ended)
	return c, err
}

// TmuxRoutes are fleetd's command routes and its Remote Control result, under
// /api/v1/internal/crud/fleet-rotator. Each is bound to the caller's machine.
func TmuxRoutes(pool *pgxpool.Pool) []crud.Route {
	s := &tmuxCommands{Pool: pool}
	return []crud.Route{
		{Method: "GET", Path: "/machines/{machine_id}/commands", Handle: s.pending},
		{Method: "POST", Path: "/machines/{machine_id}/commands/{id}/claim", Handle: s.claim},
		{Method: "POST", Path: "/machines/{machine_id}/commands/{id}/result", Handle: s.result, MaxBody: resultBodyMax},
		{Method: "PUT", Path: "/rotations/{id}/remote-control", Handle: s.remoteControl, MaxBody: rotationBodyMax},
	}
}

// rotationBodyMax bounds a Remote Control result: up to remoteControlMax small objects.
const rotationBodyMax = 128 << 10

// TmuxPublic are a person's routes (class person): spawn, send, capture, adopt, restart, copy, and the Fleet page's read. They
// set auth.Route.PersonAlso like the other fleet routes, so the callers the setting
// auth.PersonAlsoSetting names (a delegated session, a write token, an anonymous caller) give
// them too. Empty by default: then only a person signed in themselves does. A send is remote
// code execution on the machine; naming a caller in the setting is the owner's choice.
func TmuxPublic(pool *pgxpool.Pool) []auth.Public {
	s := &tmuxCommands{Pool: pool}
	person := func(method, path string, handle func(*http.Request) (any, error), body int64) auth.Public {
		return auth.Public{Pattern: method + " " + path, Handler: crud.Serve(handle, body),
			Route: auth.Route{Class: "person", Template: path, PersonAlso: true}}
	}
	return []auth.Public{
		person("POST", "/api/v1/fleet/machines/{machine_id}/tmux-sessions", s.spawn, sendBodyMax+pathMax),
		person("POST", "/api/v1/fleet/sessions/{session_id}/tmux-send", s.send, sendBodyMax),
		person("POST", "/api/v1/fleet/sessions/{session_id}/tmux-capture", s.capture, smallBodyMax),
		person("POST", "/api/v1/fleet/sessions/{session_id}/tmux-adopt", s.adopt, smallBodyMax),
		person("POST", "/api/v1/fleet/sessions/{session_id}/tmux-restart", s.restart, smallBodyMax),
		person("POST", "/api/v1/fleet/sessions/{session_id}/tmux-copy", s.copy, smallBodyMax),
		person("GET", "/api/v1/fleet/tmux", s.read, 0),
	}
}

type tmuxCommands struct {
	Pool *pgxpool.Pool
}

// mayCommand is nil when principal may give machine id a command of the kind setting gates: the
// setting is on, and principal's token registered the machine or TmuxAnyPersonSetting is on. It
// locks the machine's row.
func mayCommand(ctx context.Context, tx pgx.Tx, id, principal, setting string) error {
	return mayCommandLocking(ctx, tx, id, principal, setting, true)
}

// mayCommandLocking is mayCommand, which locks the machine's row only when lock is true: a
// read-only transaction (an open terminal's re-check) cannot take the lock.
func mayCommandLocking(ctx context.Context, tx pgx.Tx, id, principal, setting string, lock bool) error {
	forUpdate := ""
	if lock {
		forUpdate = " FOR UPDATE"
	}
	var mine bool
	err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM personal_access_tokens k
			WHERE k.id = m.token_id AND k.principal = $2)
		FROM fleet_machines m WHERE m.id = $1`+forUpdate, id, principal).Scan(&mine)
	if errors.Is(err, pgx.ErrNoRows) {
		return unknownMachine()
	}
	if err != nil {
		return err
	}
	on, err := SettingOn(ctx, tx, setting)
	if err != nil {
		return err
	}
	if !on {
		return settingOff(setting)
	}
	may, err := personMay(ctx, tx, mine)
	if err != nil {
		return err
	}
	if !may {
		return httpx.WithReason(http.StatusForbidden,
			"your token did not register that machine: only its person gives it tmux commands, unless the setting "+
				TmuxAnyPersonSetting+" is on", "tmux-not-allowed")
	}
	return nil
}

func settingOff(setting string) error {
	return httpx.WithReason(http.StatusConflict, "the setting "+setting+" is off", "tmux-off")
}

// personMay is whether a person may command a machine: mine (their token registered it) or
// TmuxAnyPersonSetting is on.
func personMay(ctx context.Context, tx pgx.Tx, mine bool) (bool, error) {
	if mine {
		return true, nil
	}
	return SettingOn(ctx, tx, TmuxAnyPersonSetting)
}

// clearExpiredTexts clears the text of every machine's send that expired unclaimed, and deletes
// every expired capture with the pane text it may hold. Each enqueue (a spawn, a send, a capture, an adopt, a restart or a copy), each list of a machine's commands, each fleetd's rescan poll and each Fleet page read
// runs it, and so does the activity TextExpiryActivity every TextExpiryEvery (text_expiry.go).
func clearExpiredTexts(ctx context.Context, q execer) error {
	_, err := clearTexts(ctx, q)
	return err
}

type execer interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}

// clearTexts is clearExpiredTexts, and answers how many rows it changed: the expired commands
// whose text it cleared, and the expired captures it deleted.
func clearTexts(ctx context.Context, q execer) (int64, error) {
	tag, err := q.Exec(ctx, `UPDATE fleet_machine_commands SET text = NULL
		WHERE text IS NOT NULL AND kind <> 'capture' AND requested_at < now() - $1::interval`, commandAge)
	if err != nil {
		return 0, err
	}
	gone, err := q.Exec(ctx, `DELETE FROM fleet_machine_commands
		WHERE kind = 'capture' AND requested_at < now() - $1::interval`, commandAge)
	return tag.RowsAffected() + gone.RowsAffected(), err
}

// waitingFor counts machine's pending commands that have not expired, which enqueue bounds by
// commandsWaitingMax.
func waitingFor(ctx context.Context, tx pgx.Tx, machine string) (int, error) {
	var waiting int
	err := tx.QueryRow(ctx, `SELECT count(*) FROM fleet_machine_commands
		WHERE machine_id = $1 AND state = 'pending' AND requested_at >= now() - $2::interval`,
		machine, commandAge).Scan(&waiting)
	return waiting, err
}

// enqueue writes a pending command for machine after it checked the queue's bound, clears the
// text of expired sends and deletes expired captures.
func enqueue(ctx context.Context, tx pgx.Tx, machine string, insert string, args ...any) (command, error) {
	if err := clearExpiredTexts(ctx, tx); err != nil {
		return command{}, err
	}
	waiting, err := waitingFor(ctx, tx, machine)
	if err != nil {
		return command{}, err
	}
	if waiting >= commandsWaitingMax {
		return command{}, httpx.WithReason(http.StatusConflict,
			fmt.Sprintf("that machine already has %d commands waiting for its fleetd", waiting), "too-many-commands")
	}
	return scanCommand(tx.QueryRow(ctx, `WITH c AS (`+insert+` RETURNING *) SELECT `+commandSelect+` FROM c`, args...))
}

// audit records a tmux command for principal, naming the caller that acted (auth.PersonLabel):
// a delegated session, write token or anonymous caller the setting let through says so.
func audit(ctx context.Context, tx pgx.Tx, principal, action, detail string) error {
	return auditAs(ctx, tx, principal, auth.PersonLabel(auth.CallerOf(ctx)), action, detail)
}

// auditAs is audit with the row's own label.
func auditAs(ctx context.Context, tx pgx.Tx, principal, label, action, detail string) error {
	_, err := tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
		principal_label, outcome, detail, started_at, finished_at)
		VALUES ('credential', $2, 'http', 'person', $1, $4, 'ok', $3, now(), now())`,
		principal, action, detail, label)
	return err
}

type querier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

// knownDirsOf are the directories a spawn may use on each machine: each cwd and worktree_root
// of the machine's session rows, the newest first, at most knownDirsMax per machine. With a
// machine, it reads only that machine's rows; with "", every machine's, in one query.
func knownDirsOf(ctx context.Context, q querier, machine string) (map[string][]string, error) {
	rows, err := q.Query(ctx, `SELECT machine_id, dir FROM (
			SELECT machine_id, dir, row_number() OVER (PARTITION BY machine_id ORDER BY seen DESC, dir) AS n
			FROM (SELECT h.machine_id, d.dir, max(h.last_seen) AS seen FROM fleet_session_hosts h,
					LATERAL (VALUES (h.cwd), (h.worktree_root)) AS d(dir)
				WHERE d.dir IS NOT NULL AND ($1::text = '' OR h.machine_id = $1)
				GROUP BY h.machine_id, d.dir) k) r
		WHERE n <= $2 ORDER BY machine_id, n`, machine, knownDirsMax)
	if err != nil {
		return nil, err
	}
	out := map[string][]string{}
	var id, dir string
	_, err = pgx.ForEachRow(rows, []any{&id, &dir}, func() error {
		out[id] = append(out[id], dir)
		return nil
	})
	return out, err
}

// knownDirs are machine's directories (knownDirsOf), never nil.
func knownDirs(ctx context.Context, q querier, machine string) ([]string, error) {
	all, err := knownDirsOf(ctx, q, machine)
	return dirsOf(all, machine), err
}

func dirsOf(all map[string][]string, machine string) []string {
	if dirs := all[machine]; dirs != nil {
		return dirs
	}
	return []string{}
}

// spawn asks machine's fleetd to start Claude Code in a new detached tmux session in {dir}, one
// of the machine's known directories (422 unknown-dir otherwise), with {prompt}, when the body
// has one, as Claude Code's first prompt. The prompt takes a send's rules (SendTextProblem) and is
// kept as a send's text: the claim answers it once and clears it, and the audit keeps its length
// and SHA-256, never the text. Core names the tmux session. It answers the command.
func (s *tmuxCommands) spawn(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	id, err := crud.Params{"machine_id": r.PathValue("machine_id")}.Match("machine_id", machinePattern)
	if err != nil {
		return nil, unknownMachine()
	}
	b, err := crud.ReadBody(r, "dir", "prompt")
	if err != nil {
		return nil, err
	}
	dir := b.Match("dir", 1, pathMax, absolutePattern)
	prompt := b.OptText("prompt", 1, sendTextMax, nil)
	if err := b.Err(); err != nil {
		return nil, err
	}
	if prompt != nil {
		if problem := SendTextProblem(*prompt); problem != "" {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "prompt"}, Msg: "Value error, " + problem})
		}
	}
	ctx := r.Context()
	var out command
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := mayCommand(ctx, tx, id, principal, TmuxSpawnSetting); err != nil {
			return err
		}
		var err error
		out, err = enqueueSpawn(ctx, tx, spawnAsk{machine: id, dir: dir, prompt: prompt, principal: principal,
			label: auth.PersonLabel(auth.CallerOf(ctx))})
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// spawnAsk is a spawn that principal may ask for (mayCommand). label names in the audit row who
// asked, and id is the command's, or nil for a new one.
type spawnAsk struct {
	id               *string
	machine, dir     string
	prompt           *string
	principal, label string
}

// enqueueSpawn queues a spawn in one of the machine's known directories and audits it, with the
// prompt's length and SHA-256, never the prompt. Core names the tmux session, and the new session's
// id (copy_session_id) once spawnSessionMigration is applied; a fleetd from before it lets Claude Code
// pick the id.
func enqueueSpawn(ctx context.Context, tx pgx.Tx, a spawnAsk) (command, error) {
	if err := knownDir(ctx, tx, a.machine, a.dir); err != nil {
		return command{}, err
	}
	var length *int
	var digest *string
	asked := ""
	if a.prompt != nil {
		n, sum := textFacts(*a.prompt)
		length, digest = &n, &sum
		asked = fmt.Sprintf(" with a prompt of %d characters (sha256 %s)", n, sum)
	}
	named, err := migrated(ctx, tx, &spawnSessionReady, spawnSessionMigration)
	if err != nil {
		return command{}, err
	}
	name := "fleet-" + randomHex(4)
	out, err := enqueue(ctx, tx, a.machine, `INSERT INTO fleet_machine_commands (id, machine_id, kind, dir, tmux_session,
		text, text_length, text_sha256, requested_by, copy_session_id)
		VALUES (coalesce($8::uuid, gen_random_uuid()), $1, 'spawn', $2, $3, $4, $5, $6, $7,
			CASE WHEN $9 THEN gen_random_uuid() END)`,
		a.machine, a.dir, name, a.prompt, length, digest, a.principal, a.id, named)
	if err != nil {
		return command{}, err
	}
	return out, auditAs(ctx, tx, a.principal, a.label, "fleet.tmux-spawn",
		fmt.Sprintf("tmux session %s in %s on machine %s%s asked", name, a.dir, a.machine[:12], asked))
}

// knownDir is nil when dir is one of the machine's known directories, else 422 unknown-dir.
func knownDir(ctx context.Context, q querier, machine, dir string) error {
	dirs, err := knownDirs(ctx, q, machine)
	if err != nil {
		return err
	}
	if !slices.Contains(dirs, dir) {
		return httpx.WithReason(http.StatusUnprocessableEntity,
			"that directory is not one of the machine's known directories (GET /api/v1/fleet/tmux)", "unknown-dir")
	}
	return nil
}

// textFacts are what the audit keeps of a text: its length in characters and its SHA-256.
func textFacts(text string) (int, string) {
	sum := sha256.Sum256([]byte(text))
	return len([]rune(text)), hex.EncodeToString(sum[:])
}

// spawnSessionMigration lets a spawn's row hold the new session's id.
const spawnSessionMigration = "20261225T1750Z_fleet_spawn_session_id"

var spawnSessionReady atomic.Bool

// SendTextProblem is why text cannot be sent, or "": a control character other than a newline
// or a tab could drive the terminal (an escape sequence), so none is taken.
func SendTextProblem(text string) string {
	if strings.TrimSpace(text) == "" {
		return "the text is empty"
	}
	for _, c := range text {
		if c == '\n' || c == '\t' {
			continue
		}
		if c < 0x20 || c == 0x7f || (c >= 0x80 && c <= 0x9f) {
			return "the text holds a control character: only newlines and tabs are allowed"
		}
	}
	return ""
}

// send asks machine's fleetd to type {text} into session's tmux pane and submit it. The session
// must have a live row on that machine that names a pane (422 not-in-tmux). The audit keeps the
// text's length and SHA-256, never the text. It answers the command.
func (s *tmuxCommands) send(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	session, err := crud.Params{"session_id": r.PathValue("session_id")}.UUID("session_id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id", "text")
	if err != nil {
		return nil, err
	}
	machine := b.Match("machine_id", 64, 64, machinePattern)
	text := b.Text("text", 1, sendTextMax)
	if err := b.Err(); err != nil {
		return nil, err
	}
	if problem := SendTextProblem(text); problem != "" {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "text"}, Msg: "Value error, " + problem})
	}
	sum := sha256.Sum256([]byte(text))
	digest := hex.EncodeToString(sum[:])
	length := len([]rune(text))
	ctx := r.Context()
	var out command
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := mayCommand(ctx, tx, machine, principal, TmuxSendSetting); err != nil {
			return err
		}
		if err := inTmux(ctx, tx, session, machine); err != nil {
			return err
		}
		out, err = enqueue(ctx, tx, machine, `INSERT INTO fleet_machine_commands (id, machine_id, kind, session_id,
			text, text_length, text_sha256, requested_by)
			VALUES (gen_random_uuid(), $1, 'send', $2, $3, $4, $5, $6)`, machine, session, text, length, digest, principal)
		if err != nil {
			return err
		}
		return audit(ctx, tx, principal, "fleet.tmux-send", fmt.Sprintf(
			"text of %d characters (sha256 %s) to session %s on machine %s asked", length, digest, session, machine[:12]))
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// adopt asks machine's fleetd to bring session, live there and in no tmux pane, into a new tmux
// session that core names: a background session is opened there and goes on, one in a terminal is
// ended and resumed there. {stop_work} is the person's word that work running in it may stop;
// without it fleetd reopens only an idle session. It needs the settings of a spawn and of a send,
// since it starts Claude Code and what follows is typing into it. Refused here: a session already in
// tmux (409 already-in-tmux), one another program runs with no terminal (422 no-terminal), and one
// whose adopt, restart or copy still waits for fleetd (409 adopt-waiting). It answers the command.
func (s *tmuxCommands) adopt(r *http.Request) (any, error) {
	return s.reopen(r, "adopt", adoptable)
}

// restart asks machine's fleetd to open session's conversation again in a new tmux session that core
// names (#11598): one that ended there is resumed, and one that still runs in a terminal, also a
// tmux pane, is ended first, as an adopt does, with {stop_work} as an adopt's. It needs an adopt's
// settings. Refused here: a session another program runs (422 no-terminal), a background one, whose
// daemon runs it (422 background-session: an adopt opens it), one that is live on another machine
// (409 live-elsewhere: two processes would write one conversation), and one whose adopt, restart
// or copy still waits (409 restart-waiting). It answers the command.
func (s *tmuxCommands) restart(r *http.Request) (any, error) {
	return s.reopen(r, "restart", restartable)
}

// copy asks machine's fleetd to open a copy of session's conversation so far in a new tmux session
// (#11599), as a session of its own whose id core names (copy_session_id). The session itself goes on,
// so it is the way into one that another program runs with no terminal. It needs an adopt's settings.
// Refused here: one whose adopt, restart or copy still waits (409 copy-waiting). It answers the command.
func (s *tmuxCommands) copy(r *http.Request) (any, error) {
	return s.reopen(r, "copy", copyable)
}

// reopen queues an adopt, a restart or a copy (kind) of the path's session on {machine_id}, once may lets it.
func (s *tmuxCommands) reopen(r *http.Request, kind string,
	may func(ctx context.Context, tx pgx.Tx, session, machine string) error) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	session, err := crud.Params{"session_id": r.PathValue("session_id")}.UUID("session_id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id", "stop_work")
	if err != nil {
		return nil, err
	}
	machine := b.Match("machine_id", 64, 64, machinePattern)
	stopWork := b.Bool("stop_work", false)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out command
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		// The first call locks the machine's row, so two of one session at once queue one.
		for _, setting := range adoptSettings {
			if err := mayCommand(ctx, tx, machine, principal, setting); err != nil {
				return err
			}
		}
		if err := may(ctx, tx, session, machine); err != nil {
			return err
		}
		name := "fleet-" + randomHex(4)
		out, err = enqueue(ctx, tx, machine, `INSERT INTO fleet_machine_commands (id, machine_id, kind, session_id,
			tmux_session, stop_work, requested_by, copy_session_id)
			VALUES (gen_random_uuid(), $1, $6, $2, $3, $4, $5, CASE WHEN $6 = 'copy' THEN gen_random_uuid() END)`, machine, session, name,
			stopWork && kind != "copy", principal, kind)
		if err != nil {
			return err
		}
		work := "only if idle"
		switch {
		case out.CopySessionID != nil:
			work = "as session " + *out.CopySessionID
		case stopWork:
			work = "stopping its running work"
		}
		return audit(ctx, tx, principal, "fleet.tmux-"+kind, fmt.Sprintf(
			"session %s on machine %s into tmux session %s asked, %s", session, machine[:12], name, work))
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// adoptSettings must all be on for an adopt, a restart or a copy, when it is asked and when fleetd claims it.
var adoptSettings = []string{TmuxSpawnSetting, TmuxSendSetting}

// adoptable is nil when session has a live row on machine in no tmux pane, Claude Code's own
// command line runs it, and no adopt, restart or copy of it waits.
func adoptable(ctx context.Context, tx pgx.Tx, session, machine string) error {
	var (
		live, pane, waits bool
		entrypoint        *string
	)
	err := tx.QueryRow(ctx, `SELECT h.live, h.tmux_pane IS NOT NULL, h.entrypoint,
			`+reopenWaits+`
		FROM fleet_session_hosts h WHERE h.session_id = $1 AND h.machine_id = $2`, session, machine, commandAge).
		Scan(&live, &pane, &entrypoint, &waits)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.WithReason(http.StatusNotFound, "that session has no row on that machine", "unknown-session")
	}
	switch {
	case err != nil:
		return err
	case !live:
		return httpx.WithReason(http.StatusUnprocessableEntity, "that session is not live on that machine", "session-not-live")
	case pane:
		return httpx.WithReason(http.StatusConflict, "that session already runs in a tmux pane", "already-in-tmux")
	case entrypoint != nil && *entrypoint != cliEntrypoint:
		return httpx.WithReason(http.StatusUnprocessableEntity,
			"another program runs that session with no terminal, so there is none to bring into tmux", "no-terminal")
	case waits:
		return httpx.WithReason(http.StatusConflict, "that session's adopt, restart or copy still waits for fleetd", "adopt-waiting")
	}
	return nil
}

// reopenWaits is whether an adopt, a restart or a copy of session host h still waits for fleetd; $3 is commandAge.
const reopenWaits = `EXISTS (SELECT 1 FROM fleet_machine_commands c WHERE c.kind IN ('adopt', 'restart', 'copy')
				AND c.session_id = h.session_id AND c.machine_id = h.machine_id AND c.state IN ('pending', 'claimed')
				AND c.requested_at >= now() - $3::interval)`

// restartable is nil when session has a row on machine that ended, or a live one Claude Code's own
// command line runs in the foreground; it runs on no other machine; and no adopt, restart or copy of it waits.
func restartable(ctx context.Context, tx pgx.Tx, session, machine string) error {
	var (
		live, elsewhere, waits bool
		entrypoint, kind       *string
	)
	err := tx.QueryRow(ctx, `SELECT h.live, h.entrypoint, h.kind,
			EXISTS (SELECT 1 FROM fleet_session_hosts o WHERE o.session_id = h.session_id
				AND o.machine_id <> h.machine_id AND o.live),
			`+reopenWaits+`
		FROM fleet_session_hosts h WHERE h.session_id = $1 AND h.machine_id = $2`, session, machine, commandAge).
		Scan(&live, &entrypoint, &kind, &elsewhere, &waits)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.WithReason(http.StatusNotFound, "that session has no row on that machine", "unknown-session")
	}
	switch {
	case err != nil:
		return err
	case live && entrypoint != nil && *entrypoint != cliEntrypoint:
		return httpx.WithReason(http.StatusUnprocessableEntity,
			"another program runs that session, and would write the conversation beside a second process", "no-terminal")
	case live && kind != nil && *kind == backgroundKind:
		return httpx.WithReason(http.StatusUnprocessableEntity,
			"that session runs in the background: adopt it to open it in tmux", "background-session")
	case elsewhere:
		return httpx.WithReason(http.StatusConflict, "that session runs on another machine", "live-elsewhere")
	case waits:
		return httpx.WithReason(http.StatusConflict, "that session's adopt, restart or copy still waits for fleetd", "restart-waiting")
	}
	return nil
}

// copyable is nil when session has a row on machine and no adopt, restart or copy of it waits.
func copyable(ctx context.Context, tx pgx.Tx, session, machine string) error {
	var waits bool
	err := tx.QueryRow(ctx, `SELECT `+reopenWaits+` FROM fleet_session_hosts h
		WHERE h.session_id = $1 AND h.machine_id = $2`, session, machine, commandAge).Scan(&waits)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return httpx.WithReason(http.StatusNotFound, "that session has no row on that machine", "unknown-session")
	case err != nil:
		return err
	case waits:
		return httpx.WithReason(http.StatusConflict, "that session's last command still waits for fleetd", "copy-waiting")
	}
	return nil
}

// backgroundKind is the kind of a session Claude Code's daemon runs (`claude --bg`).
const backgroundKind = "bg"

// cliEntrypoint is the entrypoint of a session Claude Code's own command line runs. The others,
// such as sdk-cli, belong to a program that talks to it through pipes.
const cliEntrypoint = "cli"

// paneView is a capture read's answer: state waiting (no capture has answered since the last read),
// done (pane is the pane's text) or failed (reason is fleetd's, such as pane-gone).
type paneView struct {
	State      string     `json:"state"`
	Pane       *string    `json:"pane"`
	Reason     *string    `json:"reason"`
	CapturedAt *crud.Time `json:"captured_at"`
}

// capture is a read-only view of session's tmux pane on {machine_id}, gated exactly as a send
// (mayCommand with TmuxSendSetting, and a live row with a pane). It takes the newest answered
// capture this person asked for from this view (the body's view_id; a body with none is one view
// of its own), deleting it and its text, and asks fleetd for the next one unless one is in flight,
// capturesInFlightMax of this person's views' are, or the machine's queue is full. So two views of
// one pane each get every frame they asked for. It also deletes this person's answered captures of
// the pane that another view left for closedViewAfter, with their text: a closed or hidden tab's.
// mayCommand's lock on the machine's row orders the reads of one machine, so reads at once never
// queue past capturesInFlightMax (TestReadsAtOnceKeepTheCapturesInFlightCap).
// The pane's text is never logged or audited.
func (s *tmuxCommands) capture(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	session, err := crud.Params{"session_id": r.PathValue("session_id")}.UUID("session_id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id", "view_id")
	if err != nil {
		return nil, err
	}
	machine := b.Match("machine_id", 64, 64, machinePattern)
	view := b.OptUUID("view_id")
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	out := paneView{State: "waiting"}
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := mayCommand(ctx, tx, machine, principal, TmuxSendSetting); err != nil {
			return err
		}
		if err := inTmux(ctx, tx, session, machine); err != nil {
			return err
		}
		pane := `kind = 'capture' AND session_id = $1 AND machine_id = $2 AND requested_by = $3`
		mine := pane + ` AND view_id IS NOT DISTINCT FROM $4`
		var (
			state  string
			ended  *time.Time
			answer = tx.QueryRow(ctx, `WITH gone AS (DELETE FROM fleet_machine_commands WHERE `+mine+`
					AND state IN ('done', 'failed') RETURNING state, text, reason, done_at)
				SELECT state, text, reason, done_at FROM gone ORDER BY done_at DESC LIMIT 1`, session, machine, principal, view)
		)
		err := answer.Scan(&state, &out.Pane, &out.Reason, &ended)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
		case err != nil:
			return err
		default:
			out.State, out.CapturedAt = state, crud.TimeOf(ended)
		}
		if _, err := tx.Exec(ctx, `DELETE FROM fleet_machine_commands WHERE `+pane+`
			AND view_id IS DISTINCT FROM $4 AND state IN ('done', 'failed') AND done_at < now() - $5::interval`,
			session, machine, principal, view, closedViewAge); err != nil {
			return err
		}
		var (
			inFlight bool
			flying   int
		)
		if err := tx.QueryRow(ctx, `SELECT coalesce(bool_or(view_id IS NOT DISTINCT FROM $4), false), count(*)
			FROM fleet_machine_commands WHERE `+pane+`
			AND state IN ('pending', 'claimed') AND requested_at >= now() - $5::interval`,
			session, machine, principal, view, commandAge).Scan(&inFlight, &flying); err != nil ||
			inFlight || flying >= capturesInFlightMax {
			return err
		}
		// A full queue asks for no frame, and the answer taken above is still the reply: refused,
		// the transaction would put back the capture it deleted.
		if waiting, err := waitingFor(ctx, tx, machine); err != nil || waiting >= commandsWaitingMax {
			return err
		}
		_, err = enqueue(ctx, tx, machine, `INSERT INTO fleet_machine_commands (id, machine_id, kind, session_id,
			requested_by, view_id) VALUES (gen_random_uuid(), $1, 'capture', $2, $3, $4)`, machine, session, principal, view)
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// inTmux is nil when session has a live row on machine that names a pane: 404 unknown-session with
// no row, 422 not-in-tmux otherwise.
func inTmux(ctx context.Context, tx pgx.Tx, session, machine string) error {
	var live, pane bool
	err := tx.QueryRow(ctx, `SELECT live, tmux_pane IS NOT NULL FROM fleet_session_hosts
		WHERE session_id = $1 AND machine_id = $2`, session, machine).Scan(&live, &pane)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.WithReason(http.StatusNotFound, "that session has no row on that machine", "unknown-session")
	}
	if err != nil {
		return err
	}
	if !live || !pane {
		return httpx.WithReason(http.StatusUnprocessableEntity,
			"that session is not a live session in a tmux pane on that machine", "not-in-tmux")
	}
	return nil
}

// paneOf is a live session's tmux pane on a machine, for the Fleet page.
type paneOf struct {
	MachineID string `json:"machine_id"`
	SessionID string `json:"session_id"`
	Pane      string `json:"pane"`
}

// machineDirs are a machine's known directories, for the pickers of a spawn and a shell, with its
// name and when it last reported: a machine with no session takes a shell too (#11495).
type machineDirs struct {
	MachineID string    `json:"machine_id"`
	Hostname  string    `json:"hostname"`
	LastSeen  crud.Time `json:"last_seen"`
	Dirs      []string  `json:"dirs"`
}

// rotationControl is one rotation's Remote Control result.
type rotationControl struct {
	RotationID string          `json:"rotation_id"`
	Sessions   json.RawMessage `json:"sessions"`
}

// read is the Fleet page's view: {spawn, send, terminal} (the settings), {shell} (its setting is on,
// and the caller is a person signed in themselves, as a shell's routes ask), the machines the person may give
// commands (`commandable`, mayCommand's person rule), each machine's known directories, each live
// session's pane, the newest commands (never a text), and the Remote Control results of the last
// week's rotations.
func (s *tmuxCommands) read(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	if err := clearExpiredTexts(ctx, s.Pool); err != nil {
		return nil, err
	}
	anyPerson, err := SettingOn(ctx, s.Pool, TmuxAnyPersonSetting)
	if err != nil {
		return nil, err
	}
	commandable, err := queryAll(ctx, s.Pool, pgx.RowTo[string], `SELECT m.id FROM fleet_machines m
		WHERE $1 OR EXISTS (SELECT 1 FROM personal_access_tokens k WHERE k.id = m.token_id AND k.principal = $2)
		ORDER BY m.id`, anyPerson, principal)
	if err != nil {
		return nil, err
	}
	if commandable == nil {
		commandable = []string{}
	}
	spawnOn, err := SettingOn(ctx, s.Pool, TmuxSpawnSetting)
	if err != nil {
		return nil, err
	}
	sendOn, err := SettingOn(ctx, s.Pool, TmuxSendSetting)
	if err != nil {
		return nil, err
	}
	terminalOn, err := SettingOn(ctx, s.Pool, TmuxTerminalSetting)
	if err != nil {
		return nil, err
	}
	shellOn, err := SettingOn(ctx, s.Pool, TmuxShellSetting)
	if err != nil {
		return nil, err
	}
	all, err := knownDirsOf(ctx, s.Pool, "")
	if err != nil {
		return nil, err
	}
	machines, err := queryAll(ctx, s.Pool, func(row pgx.CollectableRow) (machineDirs, error) {
		var m machineDirs
		var seen time.Time
		err := row.Scan(&m.MachineID, &m.Hostname, &seen)
		m.LastSeen, m.Dirs = *crud.TimeOf(&seen), dirsOf(all, m.MachineID)
		return m, err
	}, `SELECT id, hostname, last_seen FROM fleet_machines ORDER BY id`)
	if err != nil {
		return nil, err
	}
	if machines == nil {
		machines = []machineDirs{}
	}
	panes, err := queryAll(ctx, s.Pool, func(row pgx.CollectableRow) (paneOf, error) {
		var p paneOf
		return p, row.Scan(&p.MachineID, &p.SessionID, &p.Pane)
	}, `SELECT machine_id, session_id::text, tmux_pane FROM fleet_session_hosts
		WHERE live AND tmux_pane IS NOT NULL ORDER BY machine_id, session_id`)
	if err != nil {
		return nil, err
	}
	commands, err := queryAll(ctx, s.Pool, collectCommand, `SELECT `+commandSelect+`
		FROM fleet_machine_commands c WHERE c.kind <> 'capture' ORDER BY c.requested_at DESC, c.id LIMIT $1`, commandsShown)
	if err != nil {
		return nil, err
	}
	controls, err := queryAll(ctx, s.Pool, func(row pgx.CollectableRow) (rotationControl, error) {
		var c rotationControl
		var raw []byte
		err := row.Scan(&c.RotationID, &raw)
		c.Sessions = raw
		return c, err
	}, `SELECT id::text, remote_control FROM fleet_rotations
		WHERE remote_control <> '[]'::jsonb AND rotated_at > now() - interval '7 days'
		ORDER BY rotated_at DESC, id`)
	if err != nil {
		return nil, err
	}
	if panes == nil {
		panes = []paneOf{}
	}
	if commands == nil {
		commands = []command{}
	}
	if controls == nil {
		controls = []rotationControl{}
	}
	return map[string]any{"spawn": spawnOn, "send": sendOn, "terminal": terminalOn, "shell": shellOn && auth.CallerOf(ctx).SignedIn(), "commandable": commandable, "machines": machines, "panes": panes,
		"commands": commands, "remote_control": controls}, nil
}

// queryAll runs sql on q and collects every row with fn.
func queryAll[T any](ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, fn pgx.RowToFunc[T], sql string, args ...any) ([]T, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, fn)
}

// randomHex is n random bytes in hex.
func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// pending lists the machine's commands that wait for fleetd, the oldest first, with no text.
func (s *tmuxCommands) pending(r *http.Request, p crud.Params) (any, error) {
	id, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	if err := ownsUnlocked(ctx, s.Pool, r, id); err != nil {
		return nil, err
	}
	if err := clearExpiredTexts(ctx, s.Pool); err != nil {
		return nil, err
	}
	list, err := queryAll(ctx, s.Pool, collectCommand, `SELECT `+commandSelect+` FROM fleet_machine_commands c
		WHERE c.machine_id = $1 AND c.state = 'pending' AND c.requested_at >= now() - $2::interval
		ORDER BY c.requested_at, c.id`, id, commandAge)
	if err != nil {
		return nil, err
	}
	if list == nil {
		list = []command{}
	}
	return map[string]any{"commands": list}, nil
}

// claimed is a claim's answer: the command, and a send's text or a spawn's prompt, which core clears as it answers.
type claimed struct {
	command
	Text *string `json:"text"`
}

// claim moves one of the machine's pending commands to claimed and answers it with its text, once:
// a command that is not pending, or expired, is 409 not-pending; one whose kind's setting went
// off since it was asked is failed with reason tmux-off and 409 tmux-off; and one whose asker
// (requested_by) no longer passes mayCommand's person check is failed with reason
// tmux-not-allowed and 403 tmux-not-allowed. So a command runs at most once.
func (s *tmuxCommands) claim(r *http.Request, p crud.Params) (any, error) {
	machine, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out claimed
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		var kind, state string
		var fresh, mine bool
		err := tx.QueryRow(ctx, `SELECT c.kind, c.state, c.requested_at >= now() - $3::interval,
				EXISTS (SELECT 1 FROM fleet_machines m JOIN personal_access_tokens k ON k.id = m.token_id
					WHERE m.id = c.machine_id AND k.principal = c.requested_by)
			FROM fleet_machine_commands c
			WHERE c.id = $1 AND c.machine_id = $2 FOR UPDATE OF c`, id, machine, commandAge).Scan(&kind, &state, &fresh, &mine)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusNotFound, "this machine has no command of that id", "unknown-command")
		}
		if err != nil {
			return err
		}
		if state != "pending" || !fresh {
			return httpx.WithReason(http.StatusConflict, "that command is not waiting: it ran, or it expired", "not-pending")
		}
		settings := []string{TmuxSendSetting}
		switch kind {
		case "spawn":
			settings = []string{TmuxSpawnSetting}
		case "adopt", "restart", "copy":
			settings = adoptSettings
		}
		for _, setting := range settings {
			on, err := SettingOn(ctx, tx, setting)
			if err != nil {
				return err
			}
			if !on {
				// The refusal is the answer, so the command's end must commit with it: it is written in
				// its own statement after this transaction (below).
				return errTmuxOff
			}
		}
		// Who asked is checked again too: the machine's owner may have changed, or
		// TmuxAnyPersonSetting gone off, since the command was queued.
		may, err := personMay(ctx, tx, mine)
		if err != nil {
			return err
		}
		if !may {
			return errTmuxNotAllowed
		}
		var text *string
		err = tx.QueryRow(ctx, `WITH old AS (SELECT text FROM fleet_machine_commands WHERE id = $1)
			UPDATE fleet_machine_commands c SET state = 'claimed', claimed_at = now(), text = NULL
			FROM old WHERE c.id = $1 RETURNING old.text`, id).Scan(&text)
		if err != nil {
			return err
		}
		out.Text = text
		out.command, err = scanCommand(tx.QueryRow(ctx, `SELECT `+commandSelect+` FROM fleet_machine_commands c WHERE c.id = $1`, id))
		return err
	})
	if errors.Is(err, errTmuxOff) {
		if _, werr := s.Pool.Exec(ctx, `UPDATE fleet_machine_commands SET state = 'failed', reason = 'tmux-off',
			done_at = now(), text = NULL WHERE id = $1 AND state = 'pending'`, id); werr != nil {
			return nil, werr
		}
		return nil, httpx.WithReason(http.StatusConflict, "the setting for this command went off since it was asked", "tmux-off")
	}
	if errors.Is(err, errTmuxNotAllowed) {
		if _, werr := s.Pool.Exec(ctx, `UPDATE fleet_machine_commands SET state = 'failed', reason = 'tmux-not-allowed',
			done_at = now(), text = NULL WHERE id = $1 AND state = 'pending'`, id); werr != nil {
			return nil, werr
		}
		return nil, httpx.WithReason(http.StatusForbidden,
			"the person who asked for this command may no longer give this machine tmux commands", "tmux-not-allowed")
	}
	if err != nil {
		return nil, err
	}
	return out, nil
}

var (
	errTmuxOff        = errors.New("tmux-off")
	errTmuxNotAllowed = errors.New("tmux-not-allowed")
)

// result records how a claimed command ended: {result: done|failed, reason, tmux_session, text}. text
// is a capture's pane text, kept until the person's read (capture); any other kind's is 422. It is
// idempotent: the same result again changes nothing, and a command that is not claimed is 409.
func (s *tmuxCommands) result(r *http.Request, p crud.Params) (any, error) {
	machine, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "result", "reason", "tmux_session", "text")
	if err != nil {
		return nil, err
	}
	result := b.Choice("result", "done", "failed")
	reason := b.OptText("reason", 1, 64, reasonPattern)
	name := b.OptText("tmux_session", 1, 64, tmuxNamePatten)
	pane := b.OptText("text", 0, captureTextMax, nil)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out command
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		var kind, state string
		err := tx.QueryRow(ctx, `SELECT kind, state FROM fleet_machine_commands WHERE id = $1 AND machine_id = $2 FOR UPDATE`,
			id, machine).Scan(&kind, &state)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusNotFound, "this machine has no command of that id", "unknown-command")
		}
		if err != nil {
			return err
		}
		if pane != nil && kind != "capture" {
			return httpx.Invalid(httpx.Issue{Loc: []string{"body", "text"}, Msg: "Value error, only a capture reports a text"})
		}
		switch {
		case state == "claimed":
			_, err = tx.Exec(ctx, `UPDATE fleet_machine_commands SET state = $2, reason = $3,
				tmux_session = COALESCE($4, tmux_session), text = $5, done_at = now() WHERE id = $1`, id, result, reason, name, pane)
			if err != nil {
				return err
			}
		case state != result:
			return httpx.WithReason(http.StatusConflict, "that command is "+state+", not claimed", "not-claimed")
		}
		out, err = scanCommand(tx.QueryRow(ctx, `SELECT `+commandSelect+` FROM fleet_machine_commands c WHERE c.id = $1`, id))
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// controlResult is one session's Remote Control result on a rotation.
type controlResult struct {
	SessionID string  `json:"session_id"`
	Result    string  `json:"result"`
	At        *string `json:"at"`
}

// remoteControl records what fleetd typed into each live session of a rotated dir: {sessions:
// [{session_id, result: sent|not-in-tmux|failed, at}]}. Only the rotation's machine writes it. A
// session it names replaces that session's stored result; the others stay.
func (s *tmuxCommands) remoteControl(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "sessions")
	if err != nil {
		return nil, err
	}
	sessions := []controlResult{}
	for _, n := range b.Objects("sessions", false, remoteControlMax, "session_id", "result", "at") {
		c := controlResult{SessionID: strings.ToLower(n.UUID("session_id")),
			Result: n.Choice("result", "sent", "not-in-tmux", "failed")}
		if at := n.OptTime("at"); at != nil {
			stamp := at.UTC().Format(time.RFC3339Nano)
			c.At = &stamp
		}
		n.Done()
		sessions = append(sessions, c)
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out map[string]any
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var (
			machine string
			raw     []byte
		)
		err := tx.QueryRow(ctx, `SELECT machine_id, remote_control FROM fleet_rotations WHERE id = $1 FOR UPDATE`,
			id).Scan(&machine, &raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusNotFound, "no rotation has that id", "unknown-rotation")
		}
		if err != nil {
			return err
		}
		if err := OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		var stored []controlResult
		if err := json.Unmarshal(raw, &stored); err != nil {
			return err
		}
		named := map[string]bool{}
		for _, c := range sessions {
			named[c.SessionID] = true
		}
		merged := append([]controlResult{}, sessions...)
		for _, was := range stored {
			if !named[was.SessionID] {
				merged = append(merged, was)
			}
		}
		if len(merged) > remoteControlMax {
			return httpx.WithReason(http.StatusUnprocessableEntity,
				fmt.Sprintf("a rotation holds at most %d sessions' results", remoteControlMax), "too-many-sessions")
		}
		encoded, err := json.Marshal(merged)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_rotations SET remote_control = $2::jsonb, updated_at = now()
			WHERE id = $1`, id, string(encoded)); err != nil {
			return err
		}
		sent := 0
		for _, c := range sessions {
			if c.Result == "sent" {
				sent++
			}
		}
		kind, pid, label := Principal(r)
		_, err = tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
			principal_label, outcome, detail, started_at, finished_at)
			VALUES ('credential', 'fleet.remote-control', 'http', $1, $2, $3, 'ok', $4, now(), now())`,
			kind, pid, label, fmt.Sprintf("rotation %s on machine %s: /remote-control typed into %d of %d session(s)",
				id, machine[:12], sent, len(sessions)))
		out = map[string]any{"id": id, "machine_id": machine, "remote_control": merged}
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
