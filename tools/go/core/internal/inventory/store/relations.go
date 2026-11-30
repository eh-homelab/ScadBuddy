package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

// An item's compatible_with codes are relations to model kinds (design §5, R-K1-11): each
// code names a kind under printer, made when it is missing, and the item has one open
// compatible_with relation to each.

// modelKind is the id of the code's model kind: the kind under printer whose name is the
// code in any case. The id is never built from the code. A missing kind is made with the id
// k<number>, from item_kinds_number_seq, and the trimmed code as its name; it publishes its
// handler_config.changed events, as a kind save does. No unique index covers
// (parent_id, lower(name)), and this layer adds no migration, so a transaction-scoped
// advisory lock on the lower-cased code makes the find and the insert one step: a second
// write of a new code waits for the first to commit, then finds its kind.
func modelKind(ctx context.Context, tx pgx.Tx, cat Catalog, code string, by Actor) (string, error) {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('model_kind:' || lower(btrim($1)), 0))`,
		code); err != nil {
		return "", err
	}
	var id string
	err := tx.QueryRow(ctx, `SELECT id FROM item_kinds
		WHERE parent_id = 'printer' AND lower(name) = lower(btrim($1)) ORDER BY created_at, id LIMIT 1`, code).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	if err := tx.QueryRow(ctx, `INSERT INTO item_kinds (id, number, name, parent_id, tracking, life_basis)
		SELECT 'k' || n, n, left(btrim($1), 100), 'printer', 'unit', 'none'
		FROM nextval('item_kinds_number_seq') AS n RETURNING id`, code).Scan(&id); err != nil {
		return "", err
	}
	set, err := loadKinds(ctx, tx)
	if err != nil {
		return "", err
	}
	if _, err := rewriteDerived(ctx, tx, cat, set, []string{id}); err != nil {
		return "", err
	}
	_, _, res, _ := derived(cat, set.chain(id))
	return id, publishConfig(ctx, tx, "item_kind:"+id, nil, res.Steps, by)
}

// setCompatible makes the item's open compatible_with relations exactly those to its codes'
// model kinds, in the codes' order; a relation to another kind ends. A blank code is
// skipped.
func setCompatible(ctx context.Context, tx pgx.Tx, cat Catalog, itemID string, codes []string, by Actor) error {
	targets := []string{} // not nil: = ANY(NULL) would end nothing
	for _, code := range codes {
		if strings.TrimSpace(code) == "" {
			continue
		}
		kind, err := modelKind(ctx, tx, cat, code, by)
		if err != nil {
			return err
		}
		entity, err := EnsureEntity(ctx, tx, "item_kind", kind)
		if err != nil {
			return err
		}
		targets = append(targets, entity)
	}
	if _, err := tx.Exec(ctx, `UPDATE relations r SET ended_at = clock_timestamp()
		FROM entities e WHERE e.id = r.from_entity AND e.kind = 'item' AND e.ref = $1
		AND r.type_id = 'compatible_with' AND r.ended_at IS NULL AND NOT (r.to_entity = ANY($2::uuid[]))`,
		itemID, targets); err != nil {
		return err
	}
	if len(targets) == 0 {
		return nil
	}
	from, err := EnsureEntity(ctx, tx, "item", itemID)
	if err != nil {
		return err
	}
	actor, err := ReadActor(by)
	if err != nil {
		return err
	}
	for _, to := range targets {
		if _, err := tx.Exec(ctx, `INSERT INTO relations (type_id, from_entity, to_entity, created_by)
			VALUES ('compatible_with', $1, $2, $3)
			ON CONFLICT (type_id, from_entity, to_entity) WHERE ended_at IS NULL DO NOTHING`,
			from, to, string(actor)); err != nil {
			return err
		}
	}
	return nil
}

// ruleTargets maps a relation rule's target names to the entity kinds they name.
var ruleTargets = map[string]string{"kind": "item_kind", "item": "item", "unit": "unit"}

// Cover gives the unit one open covers relation to each entity of to, each `kind:ref`
// (design §5, relations.yaml covers). A target whose kind relation_types.to_rule of covers
// does not name is 422 relation_target_refused; a bad or missing one is the entities'
// problem (bad_entity_ref, unknown_entity_kind, entity_not_found). A target named twice,
// or already covered, gets one relation.
func (Stock) Cover(ctx context.Context, tx pgx.Tx, unitID string, to []string, by json.RawMessage) error {
	if len(to) == 0 {
		return nil
	}
	var raw []byte
	if err := tx.QueryRow(ctx, `SELECT to_rule FROM relation_types WHERE id = 'covers'`).Scan(&raw); err != nil {
		return err
	}
	var rule struct {
		Target []string `json:"target"`
	}
	if err := json.Unmarshal(raw, &rule); err != nil {
		return err
	}
	allowed := []string{}
	for _, t := range rule.Target {
		allowed = append(allowed, ruleTargets[t])
	}
	actor, err := ReadActor(by)
	if err != nil {
		return err
	}
	from, err := EnsureEntity(ctx, tx, "unit", unitID)
	if err != nil {
		return err
	}
	for _, ref := range to {
		if found := entityRefText.FindStringSubmatch(ref); found != nil && !slices.Contains(allowed, found[1]) {
			return &Refused{Status: 422, Code: "relation_target_refused",
				Detail: fmt.Sprintf("a covers relation goes to a %s, not a %s: %s",
					strings.Join(rule.Target, " or "), found[1], ref),
				Fields: map[string]any{"relation": "covers", "target": ref}}
		}
		target, err := entity(ctx, tx, &ref)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO relations (type_id, from_entity, to_entity, created_by)
			VALUES ('covers', $1, $2, $3)
			ON CONFLICT (type_id, from_entity, to_entity) WHERE ended_at IS NULL DO NOTHING`,
			from, *target, string(actor)); err != nil {
			return err
		}
	}
	return nil
}

// compatibleWith is each item's model kinds' names, by item id, in the order the relations
// were made.
func compatibleWith(ctx context.Context, q Querier, itemIDs []string) (map[string][]string, error) {
	rows, err := q.Query(ctx, `SELECT f.ref, k.name FROM relations r
		JOIN entities f ON f.id = r.from_entity AND f.kind = 'item'
		JOIN entities t ON t.id = r.to_entity AND t.kind = 'item_kind'
		JOIN item_kinds k ON k.id = t.ref
		WHERE r.type_id = 'compatible_with' AND r.ended_at IS NULL AND f.ref = ANY($1)
		ORDER BY r.created_at, k.name`, itemIDs)
	if err != nil {
		return nil, err
	}
	out := map[string][]string{}
	for rows.Next() {
		var item, name string
		if err := rows.Scan(&item, &name); err != nil {
			rows.Close()
			return nil, err
		}
		out[item] = append(out[item], name)
	}
	return out, rows.Err()
}
