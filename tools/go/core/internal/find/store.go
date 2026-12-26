package find

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"regexp"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/authorship"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	definitionsPath = path + "/definitions"
	definitionPath  = definitionsPath + "/{id}"
	// definitionBodyMax is the most bytes a definition's body holds.
	definitionBodyMax = 64 << 10
)

// idPattern is finder_definitions' check on an id.
var idPattern = regexp.MustCompile(`^[a-z][a-z0-9_.]{0,63}$`)

// nulEscape is a NUL in marshalled JSON: \u0000 after no backslash or after pairs of them, each
// pair an escaped backslash. After an odd one, the six characters are a text's own. It needs a
// character before the escape, which an object's opening brace is.
var nulEscape = regexp.MustCompile(`[^\\](?:\\\\)*\\u0000`)

// Store is the definitions as people edited them: a row of finder_definitions in place of
// the seed of its id, or a definition of its own. A trigger publishes each change as a
// finder_definition.changed event, and the history subscriber (internal/history) keeps it.
type Store struct{ Pool *pgxpool.Pool }

// Listed is one definition and whether a row, not the seed, says it.
type Listed struct {
	ID     string `json:"id"`
	Edited bool   `json:"edited"`
	// StoredInvalid is a row that does not run: the seed stands in, where there is one.
	StoredInvalid bool `json:"stored_invalid"`
	// Definition is null for an id with no seed: in a reset's answer, and when its row does
	// not run.
	Definition *Definition `json:"definition"`
}

// ErrCannotRun is a stored definition that the catalog does not take and that has no seed.
var ErrCannotRun = errors.New("find: the stored definition does not run")

// Load is the definition id: its row, else its seed, else false. A row with no seed that does
// not run is ErrCannotRun.
func (s Store) Load(ctx context.Context, id string) (Definition, bool, error) {
	one, err := s.get(ctx, id)
	if err != nil || one == nil {
		return Definition{}, false, err
	}
	if one.Definition == nil {
		return Definition{}, false, fmt.Errorf("%w: %q", ErrCannotRun, id)
	}
	return *one.Definition, true, nil
}

// noTable is a read before the API's migrations have made the table: core can start first.
func noTable(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "42P01"
}

// get is id's row or seed, nil for neither.
func (s Store) get(ctx context.Context, id string) (*Listed, error) {
	var body []byte
	err := s.Pool.QueryRow(ctx, `SELECT body FROM finder_definitions WHERE id = $1`, id).Scan(&body)
	if errors.Is(err, pgx.ErrNoRows) || noTable(err) {
		if seed, seeded := Seeds()[id]; seeded {
			return &Listed{ID: id, Definition: &seed}, nil
		}
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	one := listed(ctx, id, body)
	return &one, nil
}

// listed is the row of id. One that does not run (a release removed its handler or changed a
// field) is logged, and its seed stands in, so a phone still scans.
func listed(ctx context.Context, id string, body []byte) Listed {
	d, err := stored(id, body)
	if err == nil {
		err = Check(d)
	}
	if err == nil {
		return Listed{ID: id, Edited: true, Definition: &d}
	}
	slog.ErrorContext(ctx, "a stored finder definition does not run", "definition", id, "error", err.Error())
	if seed, seeded := Seeds()[id]; seeded {
		return Listed{ID: id, StoredInvalid: true, Definition: &seed}
	}
	return Listed{ID: id, Edited: true, StoredInvalid: true}
}

func stored(id string, body []byte) (Definition, error) {
	var d Definition
	err := json.Unmarshal(body, &d)
	d.ID = id
	return d, err
}

// List is every seed's id and every row's, by id, each as GET answers it.
func (s Store) List(ctx context.Context) ([]Listed, error) {
	all := map[string]Listed{}
	for id, d := range Seeds() {
		all[id] = Listed{ID: id, Definition: &d}
	}
	rows, err := s.Pool.Query(ctx, `SELECT id, body FROM finder_definitions`)
	if err == nil {
		var id string
		var body []byte
		_, err = pgx.ForEachRow(rows, []any{&id, &body}, func() error {
			all[id] = listed(ctx, id, body)
			return nil
		})
	}
	if err != nil && !noTable(err) {
		return nil, err
	}
	out := make([]Listed, 0, len(all))
	for _, id := range slices.Sorted(maps.Keys(all)) {
		out = append(out, all[id])
	}
	return out, nil
}

// Put stores d as the definition id. One that Check refuses is a 422 definition_invalid.
func (s Store) Put(ctx context.Context, id string, d Definition, by authorship.Actor) error {
	invalid := func(why string) error {
		return refused("definition_invalid", "The definition cannot run: "+why+".")
	}
	if !idPattern.MatchString(id) {
		return invalid("an id is a small letter, then at most 63 small letters, digits, _ and .")
	}
	if d.ID != "" && d.ID != id {
		return invalid(fmt.Sprintf("its id %q is not the path's %q", d.ID, id))
	}
	d.ID = id
	if err := Check(d); err != nil {
		return invalid(err.Error())
	}
	if d.Inputs == nil {
		d.Inputs = []Input{}
	}
	if d.Mode.Default == nil {
		d.Mode.Default = []string{}
	}
	body, err := json.Marshal(d)
	if err != nil {
		return err
	}
	if nulEscape.Match(body) {
		return invalid("a text holds a NUL, which the database cannot store")
	}
	return s.write(ctx, by, func(tx pgx.Tx, actor []byte) error {
		_, err := tx.Exec(ctx, `INSERT INTO finder_definitions (id, body, updated_by) VALUES ($1, $2::jsonb, $3::jsonb)
			ON CONFLICT (id) DO UPDATE SET body = excluded.body, updated_at = clock_timestamp(), updated_by = excluded.updated_by
			WHERE finder_definitions.body IS DISTINCT FROM excluded.body`, id, body, actor)
		return err
	})
}

// Reset deletes id's row, so that its seed runs again. It answers whether there was a row.
func (s Store) Reset(ctx context.Context, id string, by authorship.Actor) (had bool, err error) {
	err = s.write(ctx, by, func(tx pgx.Tx, _ []byte) error {
		tag, err := tx.Exec(ctx, `DELETE FROM finder_definitions WHERE id = $1`, id)
		had = tag.RowsAffected() > 0
		return err
	})
	return had, err
}

// write runs do in a transaction by actor: the event log's lock first, as each writer whose
// trigger publishes takes it (bus.HoldLog), then the actor the trigger names.
func (s Store) write(ctx context.Context, by authorship.Actor, do func(tx pgx.Tx, actor []byte) error) error {
	actor, err := json.Marshal(by)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := bus.HoldLog(ctx, tx); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `SELECT set_config('scadbuddy.actor', $1, true)`, string(actor)); err != nil {
			return err
		}
		return do(tx, actor)
	})
}

// Public are the definitions' routes, in area find.
func (s Store) Public() []auth.Public {
	one := auth.Route{Class: "api", Template: definitionPath}
	return []auth.Public{
		{Pattern: "GET " + definitionsPath, Route: auth.Route{Class: "api", Template: definitionsPath}, Handler: crud.Serve(s.listRoute, 0)},
		{Pattern: "GET " + definitionPath, Route: one, Handler: crud.Serve(s.getRoute, 0)},
		{Pattern: "PUT " + definitionPath, Route: one, Handler: crud.Serve(s.putRoute, definitionBodyMax)},
		{Pattern: "DELETE " + definitionPath, Route: one, Handler: crud.Serve(s.deleteRoute, 0)},
	}
}

func noDefinition() error {
	return httpx.WithReason(http.StatusNotFound, "No finder has that definition.", "definition_not_found")
}

func (s Store) listRoute(r *http.Request) (any, error) {
	all, err := s.List(r.Context())
	return map[string]any{"definitions": all}, err
}

func (s Store) getRoute(r *http.Request) (any, error) {
	one, err := s.get(r.Context(), r.PathValue("id"))
	if err == nil && one == nil {
		err = noDefinition()
	}
	return one, err
}

func (s Store) putRoute(r *http.Request) (any, error) {
	by, err := authorship.Of(r)
	if err != nil {
		return nil, err
	}
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, err
	}
	var d Definition
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&d); err != nil || dec.More() {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body"}, Msg: "Input should be a finder definition"})
	}
	if err := s.Put(r.Context(), r.PathValue("id"), d, by); err != nil {
		return nil, err
	}
	return s.getRoute(r)
}

// deleteRoute resets a definition. For a seeded id with no row it changes nothing.
func (s Store) deleteRoute(r *http.Request) (any, error) {
	by, err := authorship.Of(r)
	if err != nil {
		return nil, err
	}
	id := r.PathValue("id")
	had, err := s.Reset(r.Context(), id, by)
	if err != nil {
		return nil, err
	}
	seed, seeded := Seeds()[id]
	switch {
	case seeded:
		return Listed{ID: id, Definition: &seed}, nil
	case had:
		return Listed{ID: id}, nil
	}
	return nil, noDefinition()
}
