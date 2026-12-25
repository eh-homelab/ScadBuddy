package fleet

// A machine's recorded shells (#11495, spec 2026-12-23-fleet-machine-shell-design): a shell, or one
// command, that a person opens on a fleet machine from the Fleet page. Opening one writes a row of
// fleet_shells. The person's browser then opens the shell's terminal (terminal.go), whose "open"
// asks fleetd to start it: a tmux session that runs `fleetd shell`, which takes the shell from core
// once (shell_record.go), runs it, and streams its recording here.
//
// A shell is wider than typing into a session, so it has a setting of its own, TmuxShellSetting,
// off by default, and its routes take only a person signed in themselves: they do not set
// auth.Route.PersonAlso. Its command and its recording can hold secrets. They go to the person who
// opened it and to the person whose machine it is, and never to a log, an audit row or an event:
// those carry the shell's id, and a command's length and SHA-256.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// TmuxShellSetting: a person may open a recorded shell on a machine (#11495).
const TmuxShellSetting = "fleet_tmux_shell"

const (
	// ShellEvent is the bus event of a shell, with its id, its machine and the action: opened,
	// started, ended, archived, unarchived or deleted.
	ShellEvent = "fleet.shell"

	// shellCommandMax is the most characters of a shell's command.
	shellCommandMax = 8000
	shellBodyMax    = 64<<10 + pathMax
	// shellsRunningMax bounds the shells of one machine that have not ended.
	shellsRunningMax = 20
	// shellStartWithin is how long after it was opened a shell may start: its page opens the
	// terminal, and so starts it, at once.
	shellStartWithin = 10 * time.Minute
	// shellSilentAfter is how long a running shell goes unheard before it reads as unreachable:
	// its recorder sends at least every 15 s (fleetd internal/shell beatEvery).
	shellSilentAfter = 2 * time.Minute
	// shellLostAfter is how long it goes unheard before the sweep ends it as lost. A recorder that
	// comes back later, from a machine that slept, makes it run again (record).
	shellLostAfter = 24 * time.Hour
	shellsPage     = 50
	shellsPageMax  = 200
)

// Shells serves the shells.
type Shells struct {
	Pool  *pgxpool.Pool
	Blobs *blobstore.Blobs
	// Meter records the shells' metrics when not nil.
	Meter metric.MeterProvider

	metrics atomic.Pointer[shellMetrics]
}

type shellMetrics struct {
	opened, started, ended, reads metric.Int64Counter
	bytes, missing, refused       metric.Int64Counter
	duration                      metric.Float64Histogram
}

func (s *Shells) instruments() *shellMetrics {
	if m := s.metrics.Load(); m != nil {
		return m
	}
	m := &shellMetrics{}
	var meter metric.Meter = noMeter
	if s.Meter != nil {
		meter = s.Meter.Meter("github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet")
	}
	m.opened, _ = meter.Int64Counter("scadbuddy.fleet.shells.opened", metric.WithUnit("{shell}"),
		metric.WithDescription("Recorded shells that a person opened, by kind (shell or command) and whether input is recorded."))
	m.started, _ = meter.Int64Counter("scadbuddy.fleet.shells.started", metric.WithUnit("{shell}"),
		metric.WithDescription("Recorded shells that a machine started."))
	m.ended = shellsEnded(meter)
	m.duration, _ = meter.Float64Histogram("scadbuddy.fleet.shells.duration", metric.WithUnit("s"),
		metric.WithDescription("How long recorded shells ran, by outcome."),
		metric.WithExplicitBucketBoundaries(1, 10, 60, 300, 900, 3600, 4*3600, 24*3600, 7*24*3600))
	m.bytes, _ = meter.Int64Counter("scadbuddy.fleet.shells.recording.bytes", metric.WithUnit("By"),
		metric.WithDescription("Bytes of shells' recordings that core stored."))
	m.missing, _ = meter.Int64Counter("scadbuddy.fleet.shells.recording.missing_bytes", metric.WithUnit("By"),
		metric.WithDescription("Bytes of terminal output that recorders left out because core was away for too long."))
	m.refused, _ = meter.Int64Counter("scadbuddy.fleet.shells.recording.refused", metric.WithUnit("{request}"),
		metric.WithDescription("Parts of recordings that core did not store, by reason."))
	m.reads, _ = meter.Int64Counter("scadbuddy.fleet.shells.reads", metric.WithUnit("{request}"),
		metric.WithDescription("Reads of shells, by kind: list, shell or recording."))
	s.metrics.CompareAndSwap(nil, m)
	return s.metrics.Load()
}

// shellsEnded is the counter that record and the retention's sweep (lost) count on.
func shellsEnded(meter metric.Meter) metric.Int64Counter {
	c, _ := meter.Int64Counter("scadbuddy.fleet.shells.ended", metric.WithUnit("{shell}"),
		metric.WithDescription("Recorded shells that ended, by outcome: ok, error, stopped, closed or lost."))
	return c
}

// Public are a person's routes. The terminal's socket is Terminals.Public's.
func (s *Shells) Public() []auth.Public {
	raw := func(method, path string, handler http.Handler) auth.Public {
		return auth.Public{Pattern: method + " " + path, Handler: handler, Route: auth.Route{Class: "person", Template: path}}
	}
	route := func(method, path string, handle func(*http.Request) (any, error), body int64) auth.Public {
		return raw(method, path, crud.Serve(handle, body))
	}
	return []auth.Public{
		route("POST", "/api/v1/fleet/machines/{machine_id}/shells", s.open, shellBodyMax),
		route("GET", "/api/v1/fleet/shells", s.list, 0),
		route("GET", "/api/v1/fleet/shells/{shell_id}", s.one, 0),
		route("POST", "/api/v1/fleet/shells/{shell_id}/stop", s.stop, 0),
		route("PUT", "/api/v1/fleet/shells/{shell_id}/archived", s.archive, shellBodyMax),
		route("DELETE", "/api/v1/fleet/shells/{shell_id}", s.remove, 0),
		raw("GET", "/api/v1/fleet/shells/{shell_id}/recording", http.HandlerFunc(s.recording)),
	}
}

// shell is a row of fleet_shells as its reader sees it. State is computed: opened (it may still
// start), expired (it never did), running, unreachable (running, unheard for shellSilentAfter) or
// ended.
type shell struct {
	ID          string `json:"id"`
	MachineID   string `json:"machine_id"`
	Hostname    string `json:"hostname"`
	OpenedBy    string `json:"opened_by"`
	Mine        bool   `json:"mine"`
	State       string `json:"state"`
	RecordInput bool   `json:"record_input"`
	// Dir is null for the home directory, and Command for a login shell.
	Dir          *string    `json:"dir"`
	Command      *string    `json:"command"`
	OpenedAt     crud.Time  `json:"opened_at"`
	StartedAt    *crud.Time `json:"started_at"`
	SeenAt       *crud.Time `json:"seen_at"`
	StopAskedAt  *crud.Time `json:"stop_asked_at"`
	EndedAt      *crud.Time `json:"ended_at"`
	EndReason    *string    `json:"end_reason"`
	ExitCode     *int32     `json:"exit_code"`
	Bytes        int64      `json:"bytes"`
	MissingBytes int64      `json:"missing_bytes"`
	// ArchivedAt is ScadBuddy's archive mark (archive); null when not archived.
	ArchivedAt *crud.Time `json:"archived_at"`
}

// shellArchivedAt reads fleet_shells' archived_at through to_jsonb, so a core that starts before the
// API's archiveAskMigration reads null.
const shellArchivedAt = `(to_jsonb(s) ->> 'archived_at')::timestamptz`

// shellSelect reads shell for the reader $1.
var shellSelect = fmt.Sprintf(`SELECT s.id::text, s.machine_id, s.hostname, s.opened_by, s.opened_by = $1,
	CASE WHEN s.ended_at IS NOT NULL THEN 'ended'
		WHEN s.started_at IS NULL AND s.opened_at < now() - interval '%d seconds' THEN 'expired'
		WHEN s.started_at IS NULL THEN 'opened'
		WHEN s.seen_at < now() - interval '%d seconds' THEN 'unreachable'
		ELSE 'running' END,
	s.record_input, s.dir, s.command, s.opened_at, s.started_at, s.seen_at, s.stop_asked_at, s.ended_at,
	s.end_reason, s.exit_code, s.bytes, s.missing_bytes, `+shellArchivedAt+` FROM fleet_shells s`,
	int(shellStartWithin.Seconds()), int(shellSilentAfter.Seconds()))

// shellReadable is the SQL that the person $1 may read shell s: they opened it, or their token
// registered its machine, which writes the recording. A grant to read transcripts
// (fleet_transcript_grants) does not cover shells.
const shellReadable = `s.deleted_at IS NULL AND (s.opened_by = $1 OR EXISTS (SELECT 1 FROM fleet_machines m
	JOIN personal_access_tokens k ON k.id = m.token_id WHERE m.id = s.machine_id AND k.principal = $1))`

func scanShell(row pgx.Row) (shell, error) {
	var (
		s                          shell
		opened                     time.Time
		started, seen, asked, over *time.Time
		archived                   *time.Time
	)
	err := row.Scan(&s.ID, &s.MachineID, &s.Hostname, &s.OpenedBy, &s.Mine, &s.State, &s.RecordInput, &s.Dir, &s.Command,
		&opened, &started, &seen, &asked, &over, &s.EndReason, &s.ExitCode, &s.Bytes, &s.MissingBytes, &archived)
	if t := crud.TimeOf(&opened); t != nil {
		s.OpenedAt = *t
	}
	s.StartedAt, s.SeenAt, s.StopAskedAt, s.EndedAt = crud.TimeOf(started), crud.TimeOf(seen), crud.TimeOf(asked), crud.TimeOf(over)
	s.ArchivedAt = crud.TimeOf(archived)
	return s, err
}

func unknownShell() error {
	return httpx.WithReason(http.StatusNotFound, "no shell you may read has that id", "unknown-shell")
}

// shellOf is the request's person and shell id.
func shellOf(r *http.Request) (principal, id string, err error) {
	if principal, err = person(r.Context()); err != nil {
		return "", "", err
	}
	if id, err = (crud.Params{"shell_id": r.PathValue("shell_id")}).UUID("shell_id"); err != nil {
		return "", "", unknownShell()
	}
	return principal, id, nil
}

// readShell is shell id as principal reads it, or unknownShell.
func readShell(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, principal, id string) (shell, error) {
	s, err := scanShell(q.QueryRow(ctx, shellSelect+` WHERE s.id = $2 AND `+shellReadable, principal, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return s, unknownShell()
	}
	return s, err
}

// liveShell is shell id as principal reads it, while it has not ended: 409 shell-ended after.
func liveShell(ctx context.Context, tx pgx.Tx, principal, id string) (shell, error) {
	s, err := readShell(ctx, tx, principal, id)
	if err == nil && (s.State == "ended" || s.State == "expired") {
		err = shellEnded()
	}
	return s, err
}

// openShell fills term, a shell's terminal about to open, from the shell's row.
func openShell(ctx context.Context, tx pgx.Tx, term *terminal) error {
	s, err := liveShell(ctx, tx, term.principal, term.session)
	if err != nil {
		return err
	}
	term.machine, term.start = s.MachineID, &shellFrame{Start: s.StartedAt == nil}
	if s.Dir != nil {
		term.start.Dir = *s.Dir
	}
	return nil
}

// shellsMigration adds fleet_shells. Until the API has applied it, core's own reads (the sweep,
// the gauge) skip the shells.
const shellsMigration = "20261224T0013Z_fleet_shells"

var shellsMigrated atomic.Bool

func shellsReady(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (bool, error) {
	return migrated(ctx, q, &shellsMigrated, shellsMigration)
}

// shellTold publishes a shell's event, after its change committed.
func shellTold(ctx context.Context, pool *pgxpool.Pool, id, machine, action string) {
	bus.Publish(ctx, pool, ShellEvent, httpx.Field{Key: "action", Value: action},
		httpx.Field{Key: "shell_id", Value: id}, httpx.Field{Key: "machine_id", Value: machine})
}

// auditShell records a person's act on a shell. command is described by its length and SHA-256.
func auditShell(ctx context.Context, tx pgx.Tx, principal, action string, fields map[string]any, command *string) error {
	if command != nil {
		sum := sha256.Sum256([]byte(*command))
		fields["command_length"], fields["command_sha256"] = len([]rune(*command)), hex.EncodeToString(sum[:])
	}
	detail, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	return audit(ctx, tx, principal, action, string(detail))
}

// open writes a shell on a machine: in {dir}, one of the machine's known directories, or the home
// directory; running {command}, or a login shell; with what is typed recorded too when
// {record_input}. It starts when its terminal opens. It answers the shell.
func (s *Shells) open(r *http.Request) (any, error) {
	ctx := r.Context()
	principal, err := person(ctx)
	if err != nil {
		return nil, err
	}
	machine, err := crud.Params{"machine_id": r.PathValue("machine_id")}.Match("machine_id", machinePattern)
	if err != nil {
		return nil, unknownMachine()
	}
	b, err := crud.ReadBody(r, "dir", "command", "record_input")
	if err != nil {
		return nil, err
	}
	dir := b.OptText("dir", 1, pathMax, absolutePattern)
	command := b.OptText("command", 1, shellCommandMax, nil)
	input := b.Bool("record_input", false)
	if err := b.Err(); err != nil {
		return nil, err
	}
	if command != nil {
		if problem := SendTextProblem(*command); problem != "" {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "command"}, Msg: "Value error, " + problem})
		}
	}
	var out shell
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		// It locks the machine's row, which orders the opens of one machine.
		if err := mayCommand(ctx, tx, machine, principal, TmuxShellSetting); err != nil {
			return err
		}
		if dir != nil {
			dirs, err := knownDirs(ctx, tx, machine)
			if err != nil {
				return err
			}
			known := false
			for _, d := range dirs {
				known = known || d == *dir
			}
			if !known {
				return httpx.WithReason(http.StatusUnprocessableEntity,
					"that directory is not one of the machine's known directories (GET /api/v1/fleet/tmux)", "unknown-dir")
			}
		}
		var running int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM fleet_shells WHERE machine_id = $1 AND ended_at IS NULL
			AND deleted_at IS NULL AND (started_at IS NOT NULL OR opened_at >= now() - $2::interval)`,
			machine, seconds(shellStartWithin)).Scan(&running); err != nil {
			return err
		}
		if running >= shellsRunningMax {
			return httpx.WithReason(http.StatusConflict,
				fmt.Sprintf("that machine already has %d shells running", running), "too-many-shells")
		}
		var id string
		if err := tx.QueryRow(ctx, `INSERT INTO fleet_shells (id, machine_id, hostname, opened_by, dir, command, record_input, opened_at)
			SELECT gen_random_uuid(), id, hostname, $2, $3, $4, $5, now() FROM fleet_machines WHERE id = $1 RETURNING id::text`,
			machine, principal, dir, command, input).Scan(&id); err != nil {
			return err
		}
		if out, err = readShell(ctx, tx, principal, id); err != nil {
			return err
		}
		return auditShell(ctx, tx, principal, "fleet.shell-open",
			map[string]any{"shell_id": id, "machine_id": machine, "record_input": input}, command)
	})
	if err != nil {
		return nil, err
	}
	kind := "shell"
	if command != nil {
		kind = "command"
	}
	s.instruments().opened.Add(ctx, 1, metric.WithAttributes(attribute.String("kind", kind), attribute.Bool("record_input", input)))
	shellTold(ctx, s.Pool, out.ID, machine, "opened")
	return out, nil
}

// seconds is d as an SQL interval.
func seconds(d time.Duration) string { return fmt.Sprintf("%d seconds", int(d.Seconds())) }

// list is the shells the person may read, the newest first: {machine_id} narrows it, {archived} gives
// only the archived ones or only the others, and {before}, a shell of an earlier page, continues it.
// `counts` is how many are not archived (open) and archived, past the page too.
func (s *Shells) list(r *http.Request) (any, error) {
	ctx := r.Context()
	principal, err := person(ctx)
	if err != nil {
		return nil, err
	}
	limit, err := intParam(r, "limit", shellsPage, 1, shellsPageMax)
	if err != nil {
		return nil, err
	}
	args, where := []any{principal}, shellReadable
	add := func(cond string, v string) {
		args = append(args, v)
		where += " AND " + strings.ReplaceAll(cond, "$n", "$"+strconv.Itoa(len(args)))
	}
	q := r.URL.Query()
	if machine := q.Get("machine_id"); machine != "" {
		if !machinePattern.MatchString(machine) {
			return nil, unknownMachine()
		}
		add("s.machine_id = $n", machine)
	}
	var open, archived int64
	if err := s.Pool.QueryRow(ctx, `SELECT count(*) FILTER (WHERE a IS NULL), count(a)
		FROM (SELECT `+shellArchivedAt+` AS a FROM fleet_shells s WHERE `+where+`) x`, args...).Scan(&open, &archived); err != nil {
		return nil, err
	}
	if q.Has("archived") {
		only, err := queryBool(r, "archived")
		if err != nil {
			return nil, err
		}
		if only {
			where += " AND " + shellArchivedAt + " IS NOT NULL"
		} else {
			where += " AND " + shellArchivedAt + " IS NULL"
		}
	}
	if before := q.Get("before"); before != "" {
		if !crud.IsUUID(before) {
			return nil, unknownShell()
		}
		add("(s.opened_at, s.id) < (SELECT opened_at, id FROM fleet_shells WHERE id = $n::uuid)", before)
	}
	args = append(args, limit+1)
	shells, err := queryAll(ctx, s.Pool, func(row pgx.CollectableRow) (shell, error) { return scanShell(row) },
		shellSelect+` WHERE `+where+` ORDER BY s.opened_at DESC, s.id DESC LIMIT $`+strconv.Itoa(len(args)), args...)
	if err != nil {
		return nil, err
	}
	more := len(shells) > int(limit)
	if more {
		shells = shells[:limit]
	}
	if shells == nil {
		shells = []shell{}
	}
	s.read(ctx, "list")
	return map[string]any{"shells": shells, "more": more, "counts": map[string]int64{"open": open, "archived": archived}}, nil
}

func (s *Shells) read(ctx context.Context, kind string) {
	s.instruments().reads.Add(ctx, 1, metric.WithAttributes(attribute.String("kind", kind)))
}

func (s *Shells) one(r *http.Request) (any, error) {
	principal, id, err := shellOf(r)
	if err != nil {
		return nil, err
	}
	out, err := readShell(r.Context(), s.Pool, principal, id)
	if err != nil {
		return nil, err
	}
	s.read(r.Context(), "shell")
	return out, nil
}

// stop asks the shell to end. Its recorder hears it in the answer to its next send, at most a beat
// later. It needs no setting, so a shell can be stopped after shells were turned off. A shell that
// has not started is ended here.
func (s *Shells) stop(r *http.Request) (any, error) {
	ctx := r.Context()
	principal, id, err := shellOf(r)
	if err != nil {
		return nil, err
	}
	var out shell
	never := false
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := readShell(ctx, tx, principal, id); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE fleet_shells SET stop_asked_at = now() WHERE id = $1 AND ended_at IS NULL AND stop_asked_at IS NULL`, id)
		if err != nil {
			return err
		}
		if tag.RowsAffected() > 0 {
			if err := auditShell(ctx, tx, principal, "fleet.shell-stop", map[string]any{"shell_id": id}, nil); err != nil {
				return err
			}
		}
		if tag, err = tx.Exec(ctx, `UPDATE fleet_shells SET ended_at = now(), end_reason = 'stopped'
			WHERE id = $1 AND ended_at IS NULL AND started_at IS NULL`, id); err != nil {
			return err
		}
		never = tag.RowsAffected() > 0
		out, err = readShell(ctx, tx, principal, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	if never {
		shellTold(ctx, s.Pool, id, out.MachineID, "ended")
	}
	return out, nil
}

// archive sets or clears ScadBuddy's archive mark on a shell that does not run: {archived: bool}. The
// mark keeps the shell and its recording, and only takes it out of the list of the others. Each person
// who may read the shell sees the same mark.
func (s *Shells) archive(r *http.Request) (any, error) {
	ctx := r.Context()
	principal, id, err := shellOf(r)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "archived")
	if err != nil {
		return nil, err
	}
	archived := b.RequiredBool("archived")
	if err := b.Err(); err != nil {
		return nil, err
	}
	var out shell
	changed := false
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		ready, err := archiveAsks(ctx, tx)
		if err != nil {
			return err
		}
		if !ready {
			return notMigrated()
		}
		// The lock orders it with a lost shell's recorder that comes back (record).
		if _, err := tx.Exec(ctx, `SELECT 1 FROM fleet_shells WHERE id = $1 FOR UPDATE`, id); err != nil {
			return err
		}
		if out, err = readShell(ctx, tx, principal, id); err != nil {
			return err
		}
		if archived && out.State != "ended" && out.State != "expired" {
			return shellRunning()
		}
		if changed = archived != (out.ArchivedAt != nil); !changed {
			return nil
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_shells SET archived_at = CASE WHEN $2 THEN now() END,
			archived_by = CASE WHEN $2 THEN $3 END WHERE id = $1`, id, archived, principal); err != nil {
			return err
		}
		if out, err = readShell(ctx, tx, principal, id); err != nil {
			return err
		}
		return auditShell(ctx, tx, principal, "fleet.shell-archive", map[string]any{"shell_id": id, "archived": archived}, nil)
	})
	if err != nil {
		return nil, err
	}
	if changed {
		action := "archived"
		if !archived {
			action = "unarchived"
		}
		shellTold(ctx, s.Pool, id, out.MachineID, action)
	}
	return out, nil
}

func shellRunning() error {
	return httpx.WithReason(http.StatusConflict, "that shell still runs: stop it first", "shell-running")
}

// remove deletes a shell that does not run, with its recording: the blobs, then the row. A delete
// that breaks off is finished by the retention's sweep.
func (s *Shells) remove(r *http.Request) (any, error) {
	ctx := r.Context()
	principal, id, err := shellOf(r)
	if err != nil {
		return nil, err
	}
	var was shell
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if was, err = readShell(ctx, tx, principal, id); err != nil {
			return err
		}
		if was.State != "ended" && was.State != "expired" {
			return shellRunning()
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_shells SET deleted_at = now() WHERE id = $1`, id); err != nil {
			return err
		}
		return auditShell(ctx, tx, principal, "fleet.shell-delete",
			map[string]any{"shell_id": id, "machine_id": was.MachineID, "bytes": was.Bytes}, nil)
	})
	if err != nil {
		return nil, err
	}
	if _, _, err := deleteShell(ctx, s.Pool, s.Blobs, id, nil); err != nil {
		slog.WarnContext(ctx, "a shell's recording was not deleted whole; the retention's sweep finishes it",
			"shell", id, "error", err.Error())
	}
	shellTold(ctx, s.Pool, id, was.MachineID, "deleted")
	return map[string]any{"deleted": id}, nil
}

// recording streams the shell's recording as core holds it, an asciicast v3 file: what a running
// shell has so far. `download=1` names it as a file to save. Each read is audited.
func (s *Shells) recording(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	fail := func(err error) { httpx.WriteProblem(w, r, crud.ProblemOf(r, err)) }
	principal, id, err := shellOf(r)
	if err != nil {
		fail(err)
		return
	}
	var parts []shellPart
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := readShell(ctx, tx, principal, id); err != nil {
			return err
		}
		if parts, err = shellParts(ctx, tx, id); err != nil {
			return err
		}
		return auditShell(ctx, tx, principal, "fleet.shell-recording",
			map[string]any{"shell_id": id, "download": r.URL.Query().Get("download") == "1"}, nil)
	})
	if err != nil {
		fail(err)
		return
	}
	s.read(ctx, "recording")
	size := int64(0)
	for _, p := range parts {
		size += p.size
	}
	h := w.Header()
	h.Set("Content-Type", "application/x-asciicast")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "private, no-store")
	h.Set("Content-Length", strconv.FormatInt(size, 10))
	disposition := "inline"
	if r.URL.Query().Get("download") == "1" {
		disposition = `attachment; filename="shell-` + id[:8] + `.cast"`
	}
	h.Set("Content-Disposition", disposition)
	sent, tried := int64(0), int64(-1)
	for sent < size {
		n, err := s.stream(ctx, w, parts, sent, size)
		sent += n
		if err == nil {
			continue
		}
		// A merge may have replaced the parts since they were read: once per place, go on from there
		// with the parts as they are now.
		if ctx.Err() == nil && tried != sent {
			tried = sent
			if now, again := shellParts(ctx, s.Pool, id); again == nil && len(now) > 0 {
				parts = now
				continue
			}
		}
		if sent == 0 {
			for _, name := range []string{"Content-Length", "Content-Type", "Content-Disposition"} {
				h.Del(name)
			}
			fail(storeFailed(ctx, err))
			return
		}
		if ctx.Err() == nil {
			slog.ErrorContext(ctx, "a shell's recording broke off", "shell", id, "error", err.Error())
		}
		panic(http.ErrAbortHandler)
	}
}

// stream writes the recording's bytes from from up to size to w, and answers how many it wrote.
func (s *Shells) stream(ctx context.Context, w io.Writer, parts []shellPart, from, size int64) (sent int64, err error) {
	keys := make([]string, len(parts))
	for i, p := range parts {
		keys[i] = p.key
	}
	blobs, err := s.Blobs.Reader(ctx, keys)
	if err != nil {
		return 0, err
	}
	for _, p := range parts {
		at := from + sent
		if p.offset+p.size <= at || p.offset >= size {
			continue
		}
		n, err := func() (int64, error) {
			body, err := blobs.Open(ctx, p.key)
			if err != nil {
				return 0, err
			}
			defer body.Close()
			if _, err := io.CopyN(io.Discard, body, at-p.offset); err != nil {
				return 0, err
			}
			return io.CopyN(w, body, min(p.offset+p.size, size)-at)
		}()
		sent += n
		if err != nil {
			return sent, err
		}
	}
	if from+sent < size {
		return sent, errors.New("the parts end before the recording does")
	}
	return sent, nil
}

// shellPart is one blob of a recording.
type shellPart struct {
	offset, size int64
	sha, key     string
}

func shellParts(ctx context.Context, q querier, id string) ([]shellPart, error) {
	rows, err := q.Query(ctx, `SELECT byte_offset, size, sha256, key FROM fleet_shell_chunks WHERE shell_id = $1 ORDER BY byte_offset`, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (shellPart, error) {
		var p shellPart
		return p, row.Scan(&p.offset, &p.size, &p.sha, &p.key)
	})
}

// shellPrefix is where a shell's blobs are.
func shellPrefix(id string) string { return "fleet/shells/" + id + "/" }

// deleteShell deletes every blob under the shell's prefix, also one that no part names (a merge or
// a send cut short), then the shell's row. beat, when not nil, is called after each blob.
func deleteShell(ctx context.Context, pool *pgxpool.Pool, blobs interface {
	DeleteNamed(ctx context.Context, name string) (int64, bool, error)
}, id string, beat func(bytes, blobs int64)) (bytes, count int64, err error) {
	keys, err := queryAll(ctx, pool, pgx.RowTo[string], `SELECT key FROM store_blobs WHERE kind = $1 AND starts_with(key, $2) ORDER BY key`,
		blobstore.ShellKind, shellPrefix(id))
	if err != nil {
		return 0, 0, err
	}
	for _, key := range keys {
		size, found, err := blobs.DeleteNamed(ctx, key)
		if err != nil {
			return bytes, count, err
		}
		if found {
			bytes += size
			count++
		}
		if beat != nil {
			beat(bytes, count)
		}
	}
	_, err = pool.Exec(ctx, `DELETE FROM fleet_shells WHERE id = $1`, id)
	return bytes, count, err
}
