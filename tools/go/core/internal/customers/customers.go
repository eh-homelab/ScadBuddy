// Package customers is the back office's customer merge (#8701, area customer-merge): the
// customers that share an email contact with one customer, and the merge of one customer
// into another.
//
// A storefront order sent without an account makes a new customer, whatever its email
// (orders/lifecycle.py Lifecycle.submit_order: a typed email proves nothing, spec
// 2026-11-02 §5.2). So the shop can end with two customers for one person. These routes let
// a person in the back office see such pairs and merge them: nothing here runs for a
// storefront visitor, and nothing links or merges by email on its own.
//
// The merge is one transaction. It locks the storefront accounts of the customer merged
// away, then both customers in id order, as a signed-in submit locks an account and then
// its customer (orders/storefront/accounts.py submitting_customer), so the two never
// deadlock and an order made at the same time lands on the kept customer or waits. It
// moves the orders, the contacts (one equal to a contact the kept customer has is
// dropped), the addresses and the accounts, archives the customer merged away and names
// the kept one in its merged_into. A merge sent again after it ran answers
// already_merged and changes nothing.
package customers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
)

const (
	// Area names the routes.
	Area = "customer-merge"

	duplicatesPath = "/api/v1/customers/{id}/duplicates"
	mergePath      = "/api/v1/customers/{id}/merge"

	// duplicatesMax bounds the list: a pair is merged one at a time.
	duplicatesMax = 20
	bodyMax       = 4096
)

// PublicAreas are the area's routes, for core's router.
func PublicAreas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	c := &Customers{Pool: pool}
	return map[string][]auth.Public{Area: c.Public()}
}

// Customers serves the routes over the API's database.
type Customers struct {
	Pool *pgxpool.Pool
}

// Public are the area's routes, class api as the customer routes Python serves.
func (c *Customers) Public() []auth.Public {
	route := func(method, path string, handle func(*http.Request) (any, error), maxBody int64) auth.Public {
		return auth.Public{
			Pattern: method + " " + path,
			Route:   auth.Route{Class: "api", Template: path},
			Handler: crud.Serve(handle, maxBody),
		}
	}
	return []auth.Public{
		route("GET", duplicatesPath, c.duplicates, 0),
		route("POST", mergePath, c.merge, bodyMax),
	}
}

// Duplicate is a customer, not archived, that shares an email contact with the one asked
// about.
type Duplicate struct {
	ID          string    `json:"id"`
	DisplayName string    `json:"display_name"`
	Company     *string   `json:"company"`
	CreatedAt   time.Time `json:"created_at"`
	// SharedEmails are the shared addresses, trimmed and lowercased.
	SharedEmails []string `json:"shared_emails"`
	Orders       int      `json:"orders"`
}

// Duplicates is the duplicates route's answer.
type Duplicates struct {
	Duplicates []Duplicate `json:"duplicates"`
}

// Merged is the merge route's answer.
type Merged struct {
	CustomerID      string `json:"customer_id"`
	MergedFrom      string `json:"merged_from"`
	AlreadyMerged   bool   `json:"already_merged"`
	OrdersMoved     int    `json:"orders_moved"`
	ContactsMoved   int    `json:"contacts_moved"`
	ContactsDropped int    `json:"contacts_dropped"`
	AddressesMoved  int    `json:"addresses_moved"`
	AccountsMoved   int    `json:"accounts_moved"`
}

func refused(status int, reason, detail string) error {
	return httpx.WithReason(status, detail, reason)
}

func notFound(id string) error {
	return refused(http.StatusNotFound, "customer_not_found", "no customer "+id)
}

func (c *Customers) duplicates(r *http.Request) (any, error) {
	ctx := r.Context()
	id := r.PathValue("id")
	if !crud.IsUUID(id) {
		return nil, notFound(id)
	}
	var found bool
	if err := c.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM customers WHERE id = $1)`, id).Scan(&found); err != nil {
		return nil, err
	}
	if !found {
		return nil, notFound(id)
	}
	rows, err := c.Pool.Query(ctx, `
		WITH mine AS (
			SELECT DISTINCT lower(btrim(value)) AS email FROM customer_contacts
			WHERE customer_id = $1 AND kind = 'email' AND btrim(value) <> ''
		)
		SELECT c.id, c.display_name, c.company, c.created_at,
			array_agg(DISTINCT mine.email ORDER BY mine.email),
			(SELECT count(*) FROM orders o WHERE o.customer_id = c.id)::int
		FROM customers c
		JOIN customer_contacts k ON k.customer_id = c.id AND k.kind = 'email'
		JOIN mine ON mine.email = lower(btrim(k.value))
		WHERE c.id <> $1 AND c.archived_at IS NULL
		GROUP BY c.id
		ORDER BY c.created_at, c.id
		LIMIT $2`, id, duplicatesMax)
	if err != nil {
		return nil, err
	}
	out := Duplicates{Duplicates: []Duplicate{}}
	for rows.Next() {
		var d Duplicate
		if err := rows.Scan(&d.ID, &d.DisplayName, &d.Company, &d.CreatedAt, &d.SharedEmails, &d.Orders); err != nil {
			rows.Close()
			return nil, err
		}
		out.Duplicates = append(out.Duplicates, d)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// actor is who merged, as orders/actor.py current_actor writes a browser's request: the
// signed-in person's principal, else none.
func actor(ctx context.Context) []byte {
	var principal *string
	if caller := auth.CallerOf(ctx); caller.Principal != "" &&
		(caller.Kind == auth.KindPerson || caller.Kind == auth.KindToken) {
		principal = &caller.Principal
	}
	by, _ := json.Marshal(map[string]any{"kind": "browser", "principal": principal, "session": nil, "run_id": nil})
	return by
}

type moved struct {
	id, status string
	cart       bool
}

func (c *Customers) merge(r *http.Request) (any, error) {
	ctx := r.Context()
	into := r.PathValue("id")
	if !crud.IsUUID(into) {
		return nil, notFound(into)
	}
	body, err := crud.ReadBody(r, "from_customer_id")
	if err != nil {
		return nil, err
	}
	from := body.Text("from_customer_id", 1, 100)
	if err := body.Err(); err != nil {
		return nil, err
	}
	if !crud.IsUUID(from) {
		return nil, notFound(from)
	}
	if from == into {
		return nil, refused(http.StatusUnprocessableEntity, "merge_into_itself", "a customer cannot be merged into itself")
	}
	out := Merged{CustomerID: into, MergedFrom: from}
	var orders []moved
	err = pgx.BeginFunc(ctx, c.Pool, func(tx pgx.Tx) error {
		orders = nil
		out = Merged{CustomerID: into, MergedFrom: from}
		// The accounts first, then the customers: submitting_customer's order.
		if _, err := tx.Exec(ctx, `SELECT id FROM storefront_accounts WHERE customer_id = $1
			ORDER BY id FOR NO KEY UPDATE`, from); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT id, archived_at IS NOT NULL, merged_into FROM customers
			WHERE id = ANY($1) ORDER BY id FOR UPDATE`, []string{from, into})
		if err != nil {
			return err
		}
		archived := map[string]bool{}
		mergedInto := map[string]*string{}
		for rows.Next() {
			var id string
			var gone bool
			var to *string
			if err := rows.Scan(&id, &gone, &to); err != nil {
				rows.Close()
				return err
			}
			archived[id], mergedInto[id] = gone, to
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for _, id := range []string{into, from} {
			if _, ok := archived[id]; !ok {
				return notFound(id)
			}
		}
		if to := mergedInto[from]; to != nil && *to == into {
			out.AlreadyMerged = true
			return nil
		}
		if archived[into] {
			return refused(http.StatusConflict, "customer_archived", "the customer to keep is archived; unarchive it first")
		}
		if archived[from] {
			return refused(http.StatusConflict, "customer_archived", "the customer to merge is archived; unarchive it first")
		}

		orderRows, err := tx.Query(ctx, `UPDATE orders SET customer_id = $2, updated_at = now()
			WHERE customer_id = $1
			RETURNING id, status, source = 'storefront' AND submitted_at IS NULL`, from, into)
		if err != nil {
			return err
		}
		for orderRows.Next() {
			var o moved
			if err := orderRows.Scan(&o.id, &o.status, &o.cart); err != nil {
				orderRows.Close()
				return err
			}
			orders = append(orders, o)
		}
		if err := orderRows.Err(); err != nil {
			return err
		}
		out.OrdersMoved = len(orders)

		tag, err := tx.Exec(ctx, `DELETE FROM customer_contacts s WHERE s.customer_id = $1 AND EXISTS (
			SELECT 1 FROM customer_contacts t WHERE t.customer_id = $2 AND t.kind = s.kind
			AND lower(btrim(t.value)) = lower(btrim(s.value)))`, from, into)
		if err != nil {
			return err
		}
		out.ContactsDropped = int(tag.RowsAffected())
		// A moved contact stays primary only where the kept customer has no primary of
		// its kind (customer_contacts_primary), and goes after the kept customer's own.
		tag, err = tx.Exec(ctx, `UPDATE customer_contacts s SET customer_id = $2,
			"primary" = s."primary" AND NOT EXISTS (SELECT 1 FROM customer_contacts t
				WHERE t.customer_id = $2 AND t.kind = s.kind AND t."primary"),
			position = s.position + 1 + (SELECT COALESCE(max(position), -1) FROM customer_contacts
				WHERE customer_id = $2)
			WHERE s.customer_id = $1`, from, into)
		if err != nil {
			return err
		}
		out.ContactsMoved = int(tag.RowsAffected())
		tag, err = tx.Exec(ctx, `UPDATE customer_addresses s SET customer_id = $2,
			default_shipping = s.default_shipping AND NOT EXISTS (SELECT 1 FROM customer_addresses t
				WHERE t.customer_id = $2 AND t.default_shipping),
			default_billing = s.default_billing AND NOT EXISTS (SELECT 1 FROM customer_addresses t
				WHERE t.customer_id = $2 AND t.default_billing),
			position = s.position + 1 + (SELECT COALESCE(max(position), -1) FROM customer_addresses
				WHERE customer_id = $2)
			WHERE s.customer_id = $1`, from, into)
		if err != nil {
			return err
		}
		out.AddressesMoved = int(tag.RowsAffected())
		tag, err = tx.Exec(ctx, `UPDATE storefront_accounts SET customer_id = $2 WHERE customer_id = $1`, from, into)
		if err != nil {
			return err
		}
		out.AccountsMoved = int(tag.RowsAffected())

		// The kept customer takes the other's tags, its company when it has none, and its
		// notes after its own.
		if _, err := tx.Exec(ctx, `UPDATE customers t SET
			tags = ARRAY(SELECT DISTINCT tag FROM unnest(t.tags || s.tags) AS tag ORDER BY tag),
			company = COALESCE(NULLIF(btrim(t.company), ''), s.company),
			notes = CASE WHEN btrim(s.notes) = '' OR s.notes = t.notes THEN t.notes
				WHEN btrim(t.notes) = '' THEN s.notes
				ELSE t.notes || E'\n\n' || s.notes END,
			updated_at = now()
			FROM customers s WHERE t.id = $2 AND s.id = $1`, from, into); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE customers SET archived_at = now(), merged_into = $2,
			updated_at = now() WHERE id = $1`, from, into); err != nil {
			return err
		}
		by := actor(ctx)
		detail, _ := json.Marshal(map[string]any{"merged_from": from})
		for _, o := range orders {
			if _, err := tx.Exec(ctx, `INSERT INTO order_events (order_id, by, kind, detail)
				VALUES ($1, $2::jsonb, 'order.customer_set', $3::jsonb)`, o.id, string(by), string(detail)); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		var problem *httpx.Problem
		if errors.As(err, &problem) {
			return nil, problem
		}
		return nil, err
	}
	// lifecycle.py _told: each moved order on the bus, after the commit, with cart from
	// the order's unsubmitted (models.py Order.unsubmitted).
	for _, o := range orders {
		bus.Publish(ctx, c.Pool, "order.changed",
			httpx.Field{Key: "order_id", Value: o.id}, httpx.Field{Key: "status", Value: o.status},
			httpx.Field{Key: "cart", Value: o.cart}, httpx.Field{Key: "deleted", Value: false})
	}
	return out, nil
}
