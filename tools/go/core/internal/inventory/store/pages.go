package store

import (
	"context"
	"fmt"
)

// Page is a keyset page of a list read (#11027). After, a row's id, starts the list after
// that row in the list's own order; an id no row of the table has is 409 cursor_stale.
// Limit 0 is every row after it.
type Page struct {
	After string
	Limit int
}

func afterGone(what, id string) error {
	return &Refused{Status: 409, Code: "cursor_stale", Detail: fmt.Sprintf("no %s to list after: %s", what, id)}
}

// afterThere refuses an After that names no row of table, which a constant names.
func afterThere(ctx context.Context, q Querier, table, what, id string) error {
	if !uuidText.MatchString(id) {
		return afterGone(what, id)
	}
	var there bool
	if err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM `+table+` WHERE id = $1::uuid)`, id).Scan(&there); err != nil {
		return err
	}
	if !there {
		return afterGone(what, id)
	}
	return nil
}

// limited is the LIMIT clause of p, with its argument appended to args.
func (p Page) limited(args []any) (string, []any) {
	if p.Limit <= 0 {
		return "", args
	}
	args = append(args, p.Limit)
	return fmt.Sprintf(" LIMIT $%d", len(args)), args
}
