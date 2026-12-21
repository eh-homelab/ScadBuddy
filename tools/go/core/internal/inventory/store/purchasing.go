package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// Suppliers (#9006 K3, plan Task 3; filament/suppliers.py SuppliersStore): a shop that
// sells items of any kind. An unarchived supplier's name is unique in any case
// (suppliers_name). No trigger keeps updated_at: each write here sets it.

const (
	supplierNameMax = 128
	supplierTextMax = 128
	supplierNoteMax = 2000
	websiteMax      = 500
)

func supplierNotFound(id string) error {
	return &Refused{Status: 404, Code: "supplier_not_found", Detail: fmt.Sprintf("no supplier '%s'", id)}
}

func supplierExists(name string) error {
	return &Refused{Status: 409, Code: "supplier_exists", Detail: "a supplier with that name exists: " + name}
}

func supplierArchived(id string) error {
	return &Refused{Status: 409, Code: "supplier_archived",
		Detail: "the supplier is archived: restore it first: " + id}
}

const supplierSelect = `SELECT s.id::text, s.created_at, s.updated_at, s.name, s.website, s.customer_number,
    s.note, s.archived_at,
    (SELECT count(*) FROM supplier_offers o WHERE o.supplier_id = s.id AND o.archived_at IS NULL)::int
FROM suppliers s`

func scanSupplier(row pgx.Row) (wire.Supplier, error) {
	var s wire.Supplier
	err := row.Scan(&s.ID, &s.CreatedAt, &s.UpdatedAt, &s.Name, &s.Website, &s.CustomerNumber, &s.Note,
		&s.ArchivedAt, &s.ProductCount)
	return s, err
}

// Suppliers is every supplier by name, the archived ones only when archived.
func Suppliers(ctx context.Context, q Querier, archived bool) ([]wire.Supplier, error) {
	where := ` WHERE s.archived_at IS NULL`
	if archived {
		where = ""
	}
	return collect(ctx, q, scanSupplier, supplierSelect+where+` ORDER BY upper(s.name), s.id`)
}

// SupplierGet is the supplier, archived or not: supplier_not_found.
func SupplierGet(ctx context.Context, q Querier, id string) (wire.Supplier, error) {
	if !uuidText.MatchString(id) {
		return wire.Supplier{}, supplierNotFound(id)
	}
	s, err := scanSupplier(q.QueryRow(ctx, supplierSelect+` WHERE s.id = $1::uuid`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.Supplier{}, supplierNotFound(id)
	}
	return s, err
}

// supplierName is purchasing_models.py Name: stripped, 1 to 128 characters.
func supplierName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", badInput("a supplier name is at least 1 character")
	}
	return name, checkText("name", name, supplierNameMax)
}

// website is purchasing_models.py Url: at most 500 characters, no space or control
// character, an http or https URL with a host.
func website(s *string) error {
	if s == nil {
		return nil
	}
	v := *s
	bad := utf8.RuneCountInString(v) > websiteMax || strings.IndexFunc(v, func(r rune) bool {
		return unicode.IsSpace(r) || !unicode.IsPrint(r)
	}) >= 0
	if u, err := url.Parse(v); bad || err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return badInput("a website is an http:// or https:// URL of at most %d characters", websiteMax)
	}
	return nil
}

func supplierTexts(site, customer, note *string) error {
	return firstErr(website(site), checkText("customer_number", deref(customer), supplierTextMax),
		checkText("note", deref(note), supplierNoteMax))
}

// CreateSupplier makes a supplier: supplier_exists when an unarchived one has the name.
func CreateSupplier(ctx context.Context, tx pgx.Tx, in wire.SupplierInput) (wire.Supplier, error) {
	name, err := supplierName(in.Name)
	if err != nil {
		return wire.Supplier{}, err
	}
	if err := supplierTexts(in.Website, in.CustomerNumber, in.Note); err != nil {
		return wire.Supplier{}, err
	}
	var id string
	err = tx.QueryRow(ctx, `INSERT INTO suppliers (name, website, customer_number, note) VALUES ($1, $2, $3, $4)
		RETURNING id::text`, name, in.Website, in.CustomerNumber, in.Note).Scan(&id)
	if isUnique(err) {
		return wire.Supplier{}, supplierExists(name)
	}
	if err != nil {
		return wire.Supplier{}, err
	}
	return SupplierGet(ctx, tx, id)
}

// UpdateSupplier changes the fields the patch sends, and always updated_at: supplier_not_found,
// supplier_exists. An archive takes the supplier's create intent and its push error out of
// the Bambuddy sync, in this transaction, as filament/bb_sync_models.py forget_sync does.
func UpdateSupplier(ctx context.Context, tx pgx.Tx, id string, p wire.SupplierPatch) (wire.Supplier, error) {
	if !uuidText.MatchString(id) {
		return wire.Supplier{}, supplierNotFound(id)
	}
	if p.Name.Set && p.Name.Value == nil || p.Archived.Set && p.Archived.Value == nil {
		return wire.Supplier{}, badInput("name and archived cannot be cleared")
	}
	sets, args := []string{}, []any{}
	set := func(column string, v any) {
		args = append(args, v)
		sets = append(sets, fmt.Sprintf("%s = $%d", column, len(args)))
	}
	if p.Name.Set {
		name, err := supplierName(*p.Name.Value)
		if err != nil {
			return wire.Supplier{}, err
		}
		set("name", name)
	}
	if err := supplierTexts(p.Website.Value, p.CustomerNumber.Value, p.Note.Value); err != nil {
		return wire.Supplier{}, err
	}
	for column, o := range map[string]wire.Opt[string]{"website": p.Website, "customer_number": p.CustomerNumber, "note": p.Note} {
		if o.Set {
			set(column, o.Value)
		}
	}
	archive := p.Archived.Set && *p.Archived.Value
	if p.Archived.Set {
		if archive {
			sets = append(sets, "archived_at = coalesce(archived_at, now())")
		} else {
			sets = append(sets, "archived_at = NULL")
		}
	}
	sets = append(sets, "updated_at = now()")
	args = append(args, id)
	tag, err := tx.Exec(ctx, fmt.Sprintf(`UPDATE suppliers SET %s WHERE id = $%d::uuid`, strings.Join(sets, ", "), len(args)), args...)
	if isUnique(err) {
		return wire.Supplier{}, supplierExists(deref(p.Name.Value))
	}
	if err != nil {
		return wire.Supplier{}, err
	}
	if tag.RowsAffected() == 0 {
		return wire.Supplier{}, supplierNotFound(id)
	}
	if archive {
		for _, table := range []string{"filament_bb_creates", "filament_bb_push_errors"} {
			if _, err := tx.Exec(ctx, `DELETE FROM `+table+` WHERE kind = 'supplier' AND sb_id = $1::uuid`, id); err != nil {
				return wire.Supplier{}, err
			}
		}
	}
	return SupplierGet(ctx, tx, id)
}

// LinkSupplier is the supplier Bambuddy's supplier in.BbID is (filament/suppliers.py
// link_bb_on, for the pull): the one linked to it (found), else the unarchived, unlinked
// one of the same name in any case, which takes the link (linked), else a new one with the
// name and values (made). supplier_exists when another unarchived supplier holds the name.
// A link is bookkeeping: it does not move updated_at.
func LinkSupplier(ctx context.Context, tx pgx.Tx, in wire.SupplierLink) (wire.SupplierLinked, error) {
	name, err := supplierName(in.Name)
	if err != nil {
		return wire.SupplierLinked{}, err
	}
	v := in.Values
	if err := supplierTexts(v.Website, v.CustomerNumber, v.Note); err != nil {
		return wire.SupplierLinked{}, err
	}
	if in.BbID <= 0 || in.BbID > 1<<31-1 {
		return wire.SupplierLinked{}, badInput("bb_id is a positive integer")
	}
	var id string
	err = tx.QueryRow(ctx, `SELECT id::text FROM suppliers WHERE bb_supplier_id = $1`, in.BbID).Scan(&id)
	if err == nil {
		return wire.SupplierLinked{SupplierID: id, How: "found"}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return wire.SupplierLinked{}, err
	}
	err = tx.QueryRow(ctx, `UPDATE suppliers SET bb_supplier_id = $1 WHERE id = (SELECT id FROM suppliers
		WHERE upper(name) = upper($2) AND archived_at IS NULL AND bb_supplier_id IS NULL ORDER BY id LIMIT 1)
		RETURNING id::text`, in.BbID, name).Scan(&id)
	if err == nil {
		return wire.SupplierLinked{SupplierID: id, How: "linked"}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return wire.SupplierLinked{}, err
	}
	err = tx.QueryRow(ctx, `INSERT INTO suppliers (name, bb_supplier_id, website, customer_number, note)
		VALUES ($1, $2, $3, $4, $5) RETURNING id::text`, name, in.BbID, v.Website, v.CustomerNumber, v.Note).Scan(&id)
	if isUnique(err) {
		return wire.SupplierLinked{}, supplierExists(name)
	}
	if err != nil {
		return wire.SupplierLinked{}, err
	}
	return wire.SupplierLinked{SupplierID: id, How: "made"}, nil
}

// SupplierStats is, per supplier with a confirmed invoice (archived ones marked), what its
// confirmed invoices made and cost (filament/suppliers.py stats): spend is their lines'
// allocated_cost, of every kind but personal; Received is the units, or the lots' quantity, per kind;
// the grams are the filament spools'. Sorted by the grams used, most first, then by name.
func SupplierStats(ctx context.Context, pool *pgxpool.Pool) ([]wire.SupplierStats, error) {
	var out []wire.SupplierStats
	err := readOnly(ctx, pool, func(tx pgx.Tx) error {
		var err error
		out, err = collect(ctx, tx, func(row pgx.Row) (wire.SupplierStats, error) {
			s := wire.SupplierStats{Received: []wire.KindReceived{}}
			err := row.Scan(&s.SupplierID, &s.SupplierName, &s.Archived, &s.SpoolCount, &s.RemainingG, &s.Spend)
			return s, err
		}, statsSQL)
		if err != nil {
			return err
		}
		by := map[string]*wire.SupplierStats{}
		for i := range out {
			by[out[i].SupplierID] = &out[i]
		}
		rows, err := tx.Query(ctx, receivedSQL)
		if err != nil {
			return err
		}
		for rows.Next() {
			var supplier string
			var k wire.KindReceived
			if err := rows.Scan(&supplier, &k.KindID, &k.Qty); err != nil {
				rows.Close()
				return err
			}
			if s := by[supplier]; s != nil {
				s.Received = append(s.Received, k)
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		used, err := consumedBySupplier(ctx, tx)
		if err != nil {
			return err
		}
		for supplier, grams := range used {
			if s := by[supplier]; s != nil {
				s.ConsumedG = grams
			}
		}
		return nil
	})
	slices.SortFunc(out, func(a, b wire.SupplierStats) int {
		switch {
		case a.ConsumedG != b.ConsumedG:
			if a.ConsumedG > b.ConsumedG {
				return -1
			}
			return 1
		case strings.ToUpper(a.SupplierName) != strings.ToUpper(b.SupplierName):
			return strings.Compare(strings.ToUpper(a.SupplierName), strings.ToUpper(b.SupplierName))
		}
		return strings.Compare(a.SupplierID, b.SupplierID)
	})
	return out, err
}

const confirmedSpools = `FROM filament_spools sp JOIN invoice_lines l ON l.id = sp.invoice_line_id
    JOIN invoices i ON i.id = l.invoice_id WHERE i.status = 'confirmed'`

var statsSQL = `SELECT s.id::text, s.name, s.archived_at IS NOT NULL,
    (SELECT count(*) ` + confirmedSpools + ` AND i.supplier_id = s.id)::int,
    coalesce((SELECT sum(sp.grams_left) ` + confirmedSpools + ` AND i.supplier_id = s.id
        AND sp.archived_at IS NULL), 0)::float8,
    coalesce((SELECT trim_scale(sum(l.allocated_cost)) FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
        WHERE i.supplier_id = s.id AND i.status = 'confirmed' AND l.kind <> 'personal'), 0)::text
FROM suppliers s
WHERE EXISTS (SELECT 1 FROM invoices i WHERE i.supplier_id = s.id AND i.status = 'confirmed')`

// receivedSQL is what each supplier's confirmed lines received, per kind: one per unit,
// a lot's received quantity.
const receivedSQL = `SELECT i.supplier_id::text, it.kind_id, trim_scale(sum(r.qty))::text
FROM (
    SELECT invoice_line_id AS line, item_id, 1::numeric AS qty FROM stock_units WHERE invoice_line_id IS NOT NULL
    UNION ALL
    SELECT invoice_line_id, item_id, received_qty FROM stock_lots WHERE invoice_line_id IS NOT NULL
) r
JOIN invoice_lines li ON li.id = r.line
JOIN invoices i ON i.id = li.invoice_id AND i.status = 'confirmed'
JOIN items it ON it.id = r.item_id
GROUP BY 1, 2 ORDER BY 1, 2`

// plateEvent is a print_started or print_ended event of a spool (filament/ledger.py
// plate_events).
type plateEvent struct {
	kind    string
	deltaG  *float64
	refKind *string
	refID   *string
	data    map[string]any
}

// consumedBySupplier is the grams each supplier's confirmed spools used: the sum of each
// spool's plates (filament/metrics.py plates, each plate counted once).
func consumedBySupplier(ctx context.Context, tx pgx.Tx) (map[string]float64, error) {
	rows, err := tx.Query(ctx, `SELECT i.supplier_id::text, e.spool_id::text, e.kind, e.delta_g, e.ref_kind, e.ref_id, e.data
		FROM filament_spools sp
		JOIN invoice_lines l ON l.id = sp.invoice_line_id
		JOIN invoices i ON i.id = l.invoice_id
		JOIN filament_spool_events e ON e.spool_id = sp.id AND e.kind IN ('print_started', 'print_ended')
		WHERE i.status = 'confirmed'
		ORDER BY e.spool_id, e.at, e.seq`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type spool struct {
		supplier string
		events   []plateEvent
	}
	var order []string
	spools := map[string]*spool{}
	for rows.Next() {
		var supplier, id string
		var e plateEvent
		var data []byte
		if err := rows.Scan(&supplier, &id, &e.kind, &e.deltaG, &e.refKind, &e.refID, &data); err != nil {
			return nil, err
		}
		if len(data) > 0 {
			if err := json.Unmarshal(data, &e.data); err != nil {
				return nil, err
			}
		}
		if spools[id] == nil {
			spools[id] = &spool{supplier: supplier}
			order = append(order, id)
		}
		spools[id].events = append(spools[id].events, e)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := map[string]float64{}
	for _, id := range order {
		s := spools[id]
		out[s.supplier] += plateGrams(s.events)
	}
	return out, nil
}

const (
	printRun = "print_run"
	bbUsage  = "bb_usage"
)

// jobOf is filament/ledger.py job_of: data.job, else for a print_run event the subtask in
// its ref_id (run/subtask/slot).
func jobOf(e plateEvent) (string, bool) {
	if job, ok := e.data["job"].(string); ok {
		return job, true
	}
	if deref(e.refKind) == printRun && deref(e.refID) != "" {
		if parts := strings.Split(*e.refID, "/"); len(parts) >= 3 {
			return strings.Join(parts[1:len(parts)-1], "/"), true
		}
	}
	return "", false
}

// plateGrams is the sum of filament/metrics.py plates' grams over one spool's events,
// oldest first: a Bambuddy usage end counts; a ScadBuddy end counts unless Bambuddy booked
// its job too (ledger.py pairs), its basis is covered (skipped) or not_applied (0 g).
func plateGrams(events []plateEvent) float64 {
	used := map[string]bool{}
	for _, e := range events {
		if deref(e.refKind) == bbUsage && e.kind == "print_ended" {
			if job, ok := jobOf(e); ok {
				used[job] = true
			}
		}
	}
	paired := map[string]bool{}
	for _, e := range events {
		if deref(e.refKind) == printRun {
			if job, ok := jobOf(e); ok && used[job] {
				paired[job] = true
			}
		}
	}
	total := 0.0
	for _, e := range events {
		if e.kind != "print_ended" {
			continue
		}
		grams := 0.0
		if e.deltaG != nil && *e.deltaG != 0 {
			grams = -*e.deltaG
		}
		switch deref(e.refKind) {
		case bbUsage:
			total += grams
		case printRun:
			if job, ok := jobOf(e); ok && paired[job] {
				continue
			}
			switch e.data["basis"] {
			case "covered":
				continue
			case "not_applied":
				grams = 0
			}
			total += grams
		}
	}
	return total
}
