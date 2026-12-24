package fleet

// The snippets (#11495, spec 2026-12-23-fleet-machine-shell-design §9): a person's saved commands
// for the shells of fleet machines. Only their owner lists, changes or uses them, since a command
// can hold a secret. Core never runs one: the page types a picked snippet into the shell's
// terminal, which has its own gate, and then says that it was used.
//
// The event SnippetEvent and the audit rows name a snippet by its id and its name. A command shows
// only in an audit row, as its length and SHA-256.

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// SnippetEvent is the bus event of a snippet, with its id, its name and the action: created,
	// updated, deleted or used.
	SnippetEvent = "fleet.snippet"

	snippetNameMax = 80
	snippetNoteMax = 500
	// snippetsMax bounds one person's snippets.
	snippetsMax = 500
	// snippetBodyMax bounds a write's JSON.
	snippetBodyMax = 64 << 10
	// snippetsMigration adds fleet_snippets.
	snippetsMigration = "20261224T0055Z_fleet_snippets"
)

// Snippets serves the snippets.
type Snippets struct {
	Pool *pgxpool.Pool
	// Meter records the snippets' metrics when not nil.
	Meter metric.MeterProvider

	operations atomic.Pointer[metric.Int64Counter]
}

// did counts an operation: list, create, update, delete or use.
func (s *Snippets) did(ctx context.Context, operation string, more ...attribute.KeyValue) {
	c := s.operations.Load()
	if c == nil {
		meter := noMeter
		if s.Meter != nil {
			meter = s.Meter.Meter("github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet")
		}
		made, _ := meter.Int64Counter("scadbuddy.fleet.snippets.operations", metric.WithUnit("{operation}"),
			metric.WithDescription("Operations on snippets, by operation: list, create, update, delete or use; a use says whether it ran the command at once."))
		s.operations.CompareAndSwap(nil, &made)
		c = s.operations.Load()
	}
	(*c).Add(ctx, 1, metric.WithAttributes(append(more, attribute.String("operation", operation))...))
}

// Public are the owner's routes. As a shell's, they take only a person signed in themselves.
func (s *Snippets) Public() []auth.Public {
	route := func(method, path string, handle func(*http.Request) (any, error), body int64) auth.Public {
		return auth.Public{Pattern: method + " " + path, Handler: crud.Serve(handle, body), Route: auth.Route{Class: "person", Template: path}}
	}
	const one = "/api/v1/fleet/snippets/{snippet_id}"
	return []auth.Public{
		route("GET", "/api/v1/fleet/snippets", s.list, 0),
		route("POST", "/api/v1/fleet/snippets", s.create, snippetBodyMax),
		route("PUT", one, s.update, snippetBodyMax),
		route("DELETE", one, s.remove, 0),
		route("POST", one+"/used", s.used, smallBodyMax),
	}
}

type snippet struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Note    string `json:"note"`
	Command string `json:"command"`
	// RunNow is false for one that a pick only fills in.
	RunNow     bool       `json:"run_now"`
	Uses       int64      `json:"uses"`
	LastUsedAt *crud.Time `json:"last_used_at"`
	CreatedAt  *crud.Time `json:"created_at"`
	UpdatedAt  *crud.Time `json:"updated_at"`
}

const snippetColumns = `id::text, name, note, command, run_now, uses, last_used_at, created_at, updated_at`

func scanSnippet(row pgx.CollectableRow) (snippet, error) {
	var (
		s                      snippet
		used, created, updated *time.Time
	)
	err := row.Scan(&s.ID, &s.Name, &s.Note, &s.Command, &s.RunNow, &s.Uses, &used, &created, &updated)
	s.LastUsedAt, s.CreatedAt, s.UpdatedAt = crud.TimeOf(used), crud.TimeOf(created), crud.TimeOf(updated)
	return s, err
}

// writeSnippet runs sql, which answers snippetColumns of the row it wrote. No row is 404
// unknown-snippet, and a name the owner already has is 409 snippet-name.
func writeSnippet(ctx context.Context, tx pgx.Tx, sql string, args ...any) (snippet, error) {
	rows, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return snippet{}, err
	}
	out, err := pgx.CollectExactlyOneRow(rows, scanSnippet)
	var pg *pgconn.PgError
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		err = httpx.WithReason(http.StatusNotFound, "no snippet of yours has that id", "unknown-snippet")
	case errors.As(err, &pg) && pg.Code == "23505":
		err = httpx.WithReason(http.StatusConflict, "another snippet of yours has that name", "snippet-name")
	}
	return out, err
}

// snippetOf is the request's person and snippet id.
func snippetOf(r *http.Request) (owner, id string, err error) {
	if owner, err = person(r.Context()); err != nil {
		return "", "", err
	}
	if id, err = (crud.Params{"snippet_id": r.PathValue("snippet_id")}).UUID("snippet_id"); err != nil {
		return "", "", httpx.WithReason(http.StatusNotFound, "no snippet of yours has that id", "unknown-snippet")
	}
	return owner, id, nil
}

func (s *Snippets) told(ctx context.Context, action string, of snippet, more ...httpx.Field) {
	bus.Publish(ctx, s.Pool, SnippetEvent, append([]httpx.Field{{Key: "action", Value: action},
		{Key: "snippet_id", Value: of.ID}, {Key: "name", Value: of.Name}}, more...)...)
}

// list is the person's snippets, the most used first.
func (s *Snippets) list(r *http.Request) (any, error) {
	owner, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	out, err := queryAll(r.Context(), s.Pool, scanSnippet, `SELECT `+snippetColumns+` FROM fleet_snippets
		WHERE owner = $1 ORDER BY uses DESC, lower(name), id`, owner)
	if err != nil {
		return nil, err
	}
	if out == nil {
		out = []snippet{}
	}
	s.did(r.Context(), "list")
	return map[string]any{"snippets": out}, nil
}

// readSnippet reads {name, command, note?, run_now?}. The command takes a shell's rules, and one of
// several lines always runs: the page cannot fill it in.
func readSnippet(r *http.Request) (snippet, error) {
	b, err := crud.ReadBody(r, "name", "command", "note", "run_now")
	if err != nil {
		return snippet{}, err
	}
	s := snippet{Name: b.Text("name", 1, snippetNameMax), Command: b.Text("command", 1, shellCommandMax),
		Note: b.TextOr("note", "", 0, snippetNoteMax), RunNow: b.Bool("run_now", true)}
	if err := b.Err(); err != nil {
		return s, err
	}
	for field, text := range map[string]string{"name": s.Name, "command": s.Command, "note": s.Note} {
		if text == "" {
			continue
		}
		if problem := SendTextProblem(text); problem != "" {
			b.Fail([]string{field}, "Value error, "+problem)
		}
	}
	if !s.RunNow && strings.ContainsAny(strings.TrimSpace(s.Command), "\r\n") {
		b.Fail([]string{"run_now"}, "Value error, a command of several lines cannot only be filled in: each line could run as it is typed")
	}
	return s, b.Err()
}

func (s *Snippets) create(r *http.Request) (any, error) {
	ctx := r.Context()
	owner, err := person(ctx)
	if err != nil {
		return nil, err
	}
	in, err := readSnippet(r)
	if err != nil {
		return nil, err
	}
	var out snippet
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		// The lock orders one person's creates, so the count holds.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('fleet_snippets ' || $1, 0))`, owner); err != nil {
			return err
		}
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM fleet_snippets WHERE owner = $1`, owner).Scan(&n); err != nil {
			return err
		}
		if n >= snippetsMax {
			return httpx.WithReason(http.StatusConflict, "you have the most snippets one person may keep: delete some first", "too-many-snippets")
		}
		if out, err = writeSnippet(ctx, tx, `INSERT INTO fleet_snippets (id, owner, name, note, command, run_now)
			VALUES (gen_random_uuid(), $1, $2, $3, $4, $5) RETURNING `+snippetColumns,
			owner, in.Name, in.Note, in.Command, in.RunNow); err != nil {
			return err
		}
		return auditShell(ctx, tx, owner, "fleet.snippet-create", snippetAudit(out), &out.Command)
	})
	if err != nil {
		return nil, err
	}
	s.did(ctx, "create")
	s.told(ctx, "created", out)
	return out, nil
}

func snippetAudit(s snippet) map[string]any {
	return map[string]any{"snippet_id": s.ID, "name": s.Name, "run_now": s.RunNow}
}

func (s *Snippets) update(r *http.Request) (any, error) {
	ctx := r.Context()
	owner, id, err := snippetOf(r)
	if err != nil {
		return nil, err
	}
	in, err := readSnippet(r)
	if err != nil {
		return nil, err
	}
	var out snippet
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if out, err = writeSnippet(ctx, tx, `UPDATE fleet_snippets SET name = $3, note = $4, command = $5, run_now = $6,
			updated_at = now() WHERE id = $2 AND owner = $1 RETURNING `+snippetColumns,
			owner, id, in.Name, in.Note, in.Command, in.RunNow); err != nil {
			return err
		}
		return auditShell(ctx, tx, owner, "fleet.snippet-update", snippetAudit(out), &out.Command)
	})
	if err != nil {
		return nil, err
	}
	s.did(ctx, "update")
	s.told(ctx, "updated", out)
	return out, nil
}

func (s *Snippets) remove(r *http.Request) (any, error) {
	ctx := r.Context()
	owner, id, err := snippetOf(r)
	if err != nil {
		return nil, err
	}
	var out snippet
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if out, err = writeSnippet(ctx, tx, `DELETE FROM fleet_snippets WHERE id = $2 AND owner = $1 RETURNING `+snippetColumns,
			owner, id); err != nil {
			return err
		}
		return auditShell(ctx, tx, owner, "fleet.snippet-delete", snippetAudit(out), &out.Command)
	})
	if err != nil {
		return nil, err
	}
	s.did(ctx, "delete")
	s.told(ctx, "deleted", out)
	return map[string]any{"deleted": id}, nil
}

// used counts a pick of the snippet: {ran}, whether the page ran the command at once or only
// filled it in. It is no audit row: what a shell runs is in its recording.
func (s *Snippets) used(r *http.Request) (any, error) {
	ctx := r.Context()
	owner, id, err := snippetOf(r)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "ran")
	if err != nil {
		return nil, err
	}
	ran := b.Bool("ran", true)
	if err := b.Err(); err != nil {
		return nil, err
	}
	var out snippet
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		out, err = writeSnippet(ctx, tx, `UPDATE fleet_snippets SET uses = uses + 1, last_used_at = now()
			WHERE id = $2 AND owner = $1 RETURNING `+snippetColumns, owner, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.did(ctx, "use", attribute.Bool("ran", ran))
	s.told(ctx, "used", out, httpx.Field{Key: "ran", Value: ran})
	return out, nil
}

var snippetsMigrated atomic.Bool

// ObserveSnippets registers the gauge scadbuddy.fleet.snippets.saved: how many snippets are saved,
// everyone's together.
func ObserveSnippets(mp metric.MeterProvider, pool *pgxpool.Pool) error {
	if mp == nil {
		return nil
	}
	m := mp.Meter("github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet")
	_, err := m.Int64ObservableGauge("scadbuddy.fleet.snippets.saved", metric.WithUnit("{snippet}"),
		metric.WithDescription("Snippets that people saved."),
		metric.WithInt64Callback(func(ctx context.Context, o metric.Int64Observer) error {
			if ready, err := migrated(ctx, pool, &snippetsMigrated, snippetsMigration); err != nil || !ready {
				return err
			}
			ctx, cancel := context.WithTimeout(ctx, endedReadTimeout)
			defer cancel()
			var n int64
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM fleet_snippets`).Scan(&n); err != nil {
				return err
			}
			o.Observe(n)
			return nil
		}))
	return err
}
