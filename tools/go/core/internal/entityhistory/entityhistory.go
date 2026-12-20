// Package entityhistory is area entity-property-history (#8206): the history of an entity's
// properties and of a kind's property schema, as api/entity_properties.py
// get_entity_property_history and get_property_schema_history answer them. The history
// subscriber (internal/history) writes the rows. Python keeps its handlers until their traces
// reach zero (#7868), and backend/tests/fixtures/entity-history-vectors.json, which
// backend/tests/api/test_entity_history_vectors.py writes from Python's answers, holds both to
// the same bytes.
package entityhistory

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// Area names the two routes.
	Area         = "entity-property-history"
	propertyPath = "/api/v1/entities/{ref}/properties/history"
	schemaPath   = "/api/v1/entity-kinds/{kind}/property-schema/history"
	// limitMost and limitDefault are api/entity_properties.py LimitQuery's bound and default.
	limitMost    = 500
	limitDefault = 100
	// problems is entities/problems.py PROBLEMS.
	problems = "https://scadbuddy.dev/problems/entities/"
	// itemKind is entities/registry.py ITEM: an item's schema is its item kind's.
	itemKind = "item"
)

// PublicAreas is the area's routes, for core's router.
func PublicAreas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	return map[string][]auth.Public{Area: {
		{
			Pattern: "GET " + propertyPath,
			Route:   auth.Route{Class: "api", Template: propertyPath},
			Handler: crud.Serve(func(r *http.Request) (any, error) { return properties(r, pool) }, 0),
		},
		{
			Pattern: "GET " + schemaPath,
			Route:   auth.Route{Class: "api", Template: schemaPath},
			Handler: crud.Serve(func(r *http.Request) (any, error) { return schemas(r, pool) }, 0),
		},
	}}
}

func refused(status int, code, detail string) error {
	return &httpx.Problem{Status: status, Detail: detail, Type: problems + code,
		Extensions: []httpx.Field{{Key: "code", Value: code}}}
}

// kindTakesProperties is api/entity_properties.py _kind: 422 unknown_entity_kind for a kind
// the registry lacks.
func kindTakesProperties(kind string) error {
	if store.IsEntityKind(kind) {
		return nil
	}
	return refused(http.StatusUnprocessableEntity, "unknown_entity_kind",
		fmt.Sprintf("no entity kind %s takes properties", bus.Repr(bus.Value{Kind: 's', Str: kind})))
}

// limit is the query's limit, 1 to 500, else 100. FastAPI checks it before the handler runs,
// so its 422 comes before the path's.
func limit(r *http.Request) (int64, error) {
	n, given, err := crud.QueryInt(r, "limit", 1, limitMost)
	if !given {
		n = limitDefault
	}
	return n, err
}

// The property history is entities/properties.py history: one read per index, each newest
// first and capped, then merged, so the planner keeps to both (#8190). UNION drops a row both
// reads find. The rows of the ref's current entity count too: a merge renames the entity, and
// its older rows keep the old ref.
const (
	historyColumns = `event_seq, key, op, old, new, source, at, actor`
	historyAll     = `(SELECT ` + historyColumns + ` FROM entity_property_history
		WHERE kind = $1 AND ref = $2 ORDER BY event_seq DESC LIMIT $3)
		UNION (SELECT ` + historyColumns + ` FROM entity_property_history
		WHERE entity_id = (SELECT id FROM entities WHERE kind = $1 AND ref = $2) ORDER BY event_seq DESC LIMIT $3)
		ORDER BY event_seq DESC LIMIT $3`
	historyKey = `(SELECT ` + historyColumns + ` FROM entity_property_history
		WHERE kind = $1 AND ref = $2 AND key = $4 ORDER BY event_seq DESC LIMIT $3)
		UNION (SELECT ` + historyColumns + ` FROM entity_property_history
		WHERE entity_id = (SELECT id FROM entities WHERE kind = $1 AND ref = $2) AND key = $4
		ORDER BY event_seq DESC LIMIT $3)
		ORDER BY event_seq DESC LIMIT $3`
)

func properties(r *http.Request, pool *pgxpool.Pool) (any, error) {
	n, err := limit(r)
	if err != nil {
		return nil, err
	}
	kind, ref, ok := store.ParseEntityRef(r.PathValue("ref"))
	if !ok {
		return nil, refused(http.StatusUnprocessableEntity, "bad_entity_ref", store.BadEntityRefDetail)
	}
	if err := kindTakesProperties(kind); err != nil {
		return nil, err
	}
	sql, args := historyAll, []any{kind, ref, n}
	// A repeated query parameter is its last value, as Starlette reads it.
	if keys := r.URL.Query()["key"]; len(keys) > 0 {
		sql, args = historyKey, append(args, keys[len(keys)-1])
	}
	rows, err := pool.Query(r.Context(), sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	changes := []any{}
	for rows.Next() {
		var (
			seq               int64
			key, op           string
			old, value, actor []byte
			source            *string
			at                time.Time
		)
		if err := rows.Scan(&seq, &key, &op, &old, &value, &source, &at, &actor); err != nil {
			return nil, err
		}
		member, err := pyValues(old, value, actor)
		if err != nil {
			return nil, err
		}
		var src any
		if source != nil {
			src = *source
		}
		changes = append(changes, jsonv.Object{
			{Key: "event_seq", Value: seq}, {Key: "key", Value: key}, {Key: "op", Value: op},
			{Key: "old", Value: member[0]}, {Key: "new", Value: member[1]}, {Key: "source", Value: src},
			{Key: "at", Value: pyTime(at)}, {Key: "actor", Value: member[2]},
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return answer(changes), nil
}

func schemas(r *http.Request, pool *pgxpool.Pool) (any, error) {
	n, err := limit(r)
	if err != nil {
		return nil, err
	}
	kind := r.PathValue("kind")
	if err := kindTakesProperties(kind); err != nil {
		return nil, err
	}
	if kind == itemKind {
		return nil, refused(http.StatusConflict, "schema_owned_by_item_kind",
			"an item's properties follow its item kind's attribute_schema, so set the schema on the kind")
	}
	return schemaChanges(r.Context(), pool, "kind:"+kind, n)
}

func schemaChanges(ctx context.Context, pool *pgxpool.Pool, owner string, n int64) (any, error) {
	rows, err := pool.Query(ctx, `SELECT old, new, at, actor FROM entity_property_schema_history
		WHERE owner = $1 ORDER BY event_seq DESC LIMIT $2`, owner, n)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	changes := []any{}
	for rows.Next() {
		var (
			old, value, actor []byte
			at                time.Time
		)
		if err := rows.Scan(&old, &value, &at, &actor); err != nil {
			return nil, err
		}
		member, err := pyValues(old, value, actor)
		if err != nil {
			return nil, err
		}
		changes = append(changes, jsonv.Object{
			{Key: "old", Value: member[0]}, {Key: "new", Value: member[1]},
			{Key: "at", Value: pyTime(at)}, {Key: "actor", Value: member[2]},
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return answer(changes), nil
}

// answer is {"changes": changes} as FastAPI writes the response model: pydantic's JSON, with
// no spaces and no ASCII escapes.
func answer(changes []any) *crud.Reply {
	return &crud.Reply{Status: http.StatusOK, MediaType: "application/json",
		Body: []byte(jsonv.Dumps(jsonv.Object{{Key: "changes", Value: changes}}))}
}

// pyValues is old, new and actor as the Python route answers them: each jsonb text as
// psycopg reads it and pydantic writes it (jsonv.LoadsPydantic; nil for SQL NULL), and the
// actor as orders/models.py Actor writes it, its four fields in order, a missing one null.
func pyValues(old, value, actor []byte) ([3]any, error) {
	var out [3]any
	for i, raw := range [][]byte{old, value} {
		if raw == nil {
			continue
		}
		v, err := jsonv.LoadsPydantic(raw)
		if err != nil {
			return out, err
		}
		out[i] = v
	}
	v, err := jsonv.LoadsPydantic(actor)
	if err != nil {
		return out, err
	}
	stored, _ := v.(jsonv.Object)
	fields := jsonv.Object{}
	for _, name := range []string{"kind", "principal", "session", "run_id"} {
		value, _ := stored.Get(name)
		fields = append(fields, jsonv.Member{Key: name, Value: value})
	}
	out[2] = fields
	return out, nil
}

// pyTime is at as pydantic writes a datetime in UTC (crud.Time).
func pyTime(at time.Time) string {
	b, _ := crud.Time(at).MarshalJSON()
	return string(b[1 : len(b)-1])
}
