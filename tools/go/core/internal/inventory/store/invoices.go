package store

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/assistantcost"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/money"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// Invoices (#9006 K3, plan Task 5; filament/invoices.py InvoiceStore): a header and its
// lines. A draft is edited freely; every write to one ends in recompute, which spreads the
// receipt's tax and shipping over the lines (package money) in the same transaction, so a
// reader never sees a line total that disagrees with the header. A confirmed invoice is
// frozen but for its note and its file. No trigger keeps updated_at: each write here sets
// it. The confirm is plan Task 8.

const (
	invoiceNoteMax = 2000
	runIDMax       = 128
	skuTextMax     = 128
	fileTextMax    = 1024
	// fileHolder is the blob_refs holder of an invoice's file (invoices.py _HOLDER).
	fileHolder = "filament_invoice"
)

func invoiceNotFound(id string) error {
	return &Refused{Status: 404, Code: "invoice_not_found", Detail: fmt.Sprintf("no invoice %s", id)}
}

func invoiceConfirmed() error {
	return &Refused{Status: 409, Code: "invoice_confirmed",
		Detail: "a confirmed invoice cannot be changed; edit its stock instead"}
}

func invoiceExists(existing string) error {
	return &Refused{Status: 409, Code: "invoice_exists", Detail: "the supplier has an invoice with that number",
		Fields: map[string]any{"existing_invoice_id": existing}}
}

func importRunChanged(detail string) error {
	return &Refused{Status: 409, Code: "import_run_changed", Detail: detail}
}

// badRef is invoices.py InvoiceRefError: a supplier, item or offer the write names is not
// there, or cannot be used.
func badRef(format string, args ...any) error {
	return &Refused{Status: 422, Code: "bad_invoice_ref", Detail: fmt.Sprintf(format, args...)}
}

// outOfRange is invoices.py _LINE_BOUNDS: a check of the columns refused what a line or the
// recompute wrote.
func outOfRange() error {
	return &Refused{Status: 422, Code: "invoice_out_of_range",
		Detail: "a line is out of range: its total or the invoice total"}
}

// adoptCheck is the CHECK of invoice_lines: a line adopts at most the units it received.
// A row written under the billed bound can break it. The CHECK then stays NOT VALID and
// refuses every update of that row.
const adoptCheck = "invoice_lines_adopt_ids"

// overAdoptedSQL finds the lines that break adoptCheck.
const overAdoptedSQL = `cardinality(adopt_ids) > coalesce(received_units, quantity * pack_size)`

// isAdoptCheck is true for a refusal by adoptCheck.
func isAdoptCheck(err error) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == "23514" && pg.ConstraintName == adoptCheck
}

// unnamedOverAdopted is the detail of overAdopted when the caller cannot name the line.
// A person reads it, so it holds no SQL. The API logs each such line at start
// (backend render/pg_store.py validate_adopt_check).
const unnamedOverAdopted = "The API's start-up log names each such line."

// overAdopted is a line that adopts more stock rows than it received, so no update of it
// can pass adoptCheck. lineID is empty when the caller cannot name the line.
func overAdopted(lineID string) error {
	if lineID == "" {
		return &Refused{Status: 409, Code: "invoice_line_over_adopted", Detail: unnamedOverAdopted}
	}
	return &Refused{Status: 409, Code: "invoice_line_over_adopted",
		Detail: fmt.Sprintf("line %s adopts more stock rows than it received, so it cannot change", lineID),
		Fields: map[string]any{"line_id": lineID}}
}

// rangeErr is overAdopted for adoptCheck, outOfRange for another check or a numeric
// overflow, else err.
func rangeErr(err error) error {
	if isAdoptCheck(err) {
		return overAdopted("")
	}
	if isCode(err, "23514") || isCode(err, "22003") {
		return outOfRange()
	}
	return err
}

// lineRangeErr is rangeErr for an update of the line lineID.
func lineRangeErr(err error, lineID string) error {
	if isAdoptCheck(err) {
		return overAdopted(lineID)
	}
	return rangeErr(err)
}

// moneyOf is purchasing_models.py Money: 0 or more, at most four places, below 10^8.
func moneyOf(field string, d wire.Decimal) (*big.Rat, error) {
	r, ok := new(big.Rat).SetString(string(d))
	if !ok || strings.ContainsAny(string(d), "/eE") || r.Sign() < 0 || r.Cmp(moneyLimit) >= 0 ||
		!new(big.Rat).Mul(r, big.NewRat(10000, 1)).IsInt() {
		return nil, badInput("%s is an amount of 0 or more, below 100000000, with at most four places: %s", field, d)
	}
	return r, nil
}

// money4 is r as a numeric(12,4) parameter.
func money4(r *big.Rat) string { return r.FloatString(4) }

// sku is purchasing_models.py Sku: stripped, 1 to 128 characters.
func sku(field string, s *string) (*string, error) {
	if s == nil {
		return nil, nil
	}
	v, err := stripped(field, *s, skuTextMax)
	return &v, err
}

func dateOf(field, s string) error {
	if _, err := time.Parse(time.DateOnly, s); err != nil {
		return badInput("%s is a date, YYYY-MM-DD: %q", field, s)
	}
	return nil
}

// receivedDateOf is dateOf for a line's or an owed receive's received_at, refused here
// when the receive would refuse it (receivedNotFuture on the day's midnight UTC, as
// Confirmer.receive books it), so the 422 names the field where it is entered (#11018).
func receivedDateOf(s string) error {
	if err := dateOf("received_at", s); err != nil {
		return err
	}
	at, _ := time.Parse(time.DateOnly, s)
	return receivedNotFuture(&at)
}

func currencyOf(s string) error {
	if !currencyText.MatchString(s) {
		return badInput("currency is three capital letters: %q", s)
	}
	return nil
}

// liveSupplier holds the supplier until commit: bad_invoice_ref for none or an archived one.
func liveSupplier(ctx context.Context, tx pgx.Tx, id string) error {
	if !uuidText.MatchString(id) {
		return badRef("no such supplier: %s", id)
	}
	err := lockSupplier(ctx, tx, id)
	var refused *Refused
	if errors.As(err, &refused) {
		if refused.Code == "supplier_archived" {
			return badRef("the supplier is archived: restore it or pick another")
		}
		return badRef("no such supplier: %s", id)
	}
	return err
}

// invoiceHead is invoices.py _lock: the header, FOR UPDATE.
type invoiceHead struct {
	supplierID, status string
	importRunID        *string
}

func lockInvoice(ctx context.Context, tx pgx.Tx, id string) (invoiceHead, error) {
	var h invoiceHead
	if !uuidText.MatchString(id) {
		return h, invoiceNotFound(id)
	}
	err := tx.QueryRow(ctx, `SELECT supplier_id::text, status, import_run_id FROM invoices WHERE id = $1::uuid FOR UPDATE`, id).
		Scan(&h.supplierID, &h.status, &h.importRunID)
	if errors.Is(err, pgx.ErrNoRows) {
		return h, invoiceNotFound(id)
	}
	return h, err
}

// -- reads -------------------------------------------------------------------------------

// invoiceSelect reads a header with its lines' total, its line count and the spools its
// lines made (archived ones too, as the supplier stats count them).
const invoiceSelect = `SELECT i.id::text, i.created_at, i.updated_at, i.supplier_id::text, i.number,
    i.invoice_date::text, i.currency, i.subtotal::text, i.shipping::text, i.tax::text, i.total::text, i.status,
    i.import_run_id, i.confirmed_at, i.note, i.file_name, i.file_media_type, i.file_size,
    coalesce((SELECT sum(l.line_total) FROM invoice_lines l WHERE l.invoice_id = i.id), 0)::text,
    (SELECT count(*) FROM invoice_lines l WHERE l.invoice_id = i.id)::int,
    (SELECT count(*) FROM filament_spools s JOIN invoice_lines l ON l.id = s.invoice_line_id
        WHERE l.invoice_id = i.id)::int
FROM invoices i`

func scanInvoice(row pgx.Row) (wire.Invoice, error) {
	var v wire.Invoice
	var name, media *string
	var size *int64
	var lineSum string
	err := row.Scan(&v.ID, &v.CreatedAt, &v.UpdatedAt, &v.SupplierID, &v.Number, &v.InvoiceDate, &v.Currency,
		&v.Subtotal, &v.Shipping, &v.Tax, &v.Total, &v.Status, &v.ImportRunID, &v.ConfirmedAt, &v.Note,
		&name, &media, &size, &lineSum, &v.LineCount, &v.SpoolCount)
	if err != nil {
		return v, err
	}
	if name != nil {
		v.File = &wire.FileRef{Name: *name, MediaType: deref(media), Size: *size}
	}
	diff := money.Difference(numeric(v.Total), []*big.Rat{numeric(lineSum)}, numeric(v.Shipping))
	v.Difference = money.String(diff)
	v.Reconciles = abs(diff).Cmp(money.Tolerance) <= 0
	v.MinorExponent = assistantcost.MinorExponent(v.Currency)
	return v, nil
}

// Invoices is invoices.py list: newest invoice_date first, filtered by supplier and status
// when they are not "", one page of them, and how many the filters select, page.After aside.
func Invoices(ctx context.Context, q Querier, supplierID, status string, page Page) ([]wire.Invoice, int, error) {
	where := ` WHERE ($1 = '' OR i.supplier_id::text = $1) AND ($2 = '' OR i.status = $2)`
	args := []any{supplierID, status}
	var total int
	if err := q.QueryRow(ctx, `SELECT count(*) FROM invoices i`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	if page.After != "" {
		if err := afterThere(ctx, q, "invoices", "invoice", page.After); err != nil {
			return nil, 0, err
		}
		// The order is (invoice_date, created_at) descending, then id ascending.
		args = append(args, page.After)
		at := `(SELECT invoice_date, created_at FROM invoices WHERE id = $3::uuid)`
		where += ` AND ((i.invoice_date, i.created_at) < ` + at +
			` OR ((i.invoice_date, i.created_at) = ` + at + ` AND i.id > $3::uuid))`
	}
	limit, args := page.limited(args)
	out, err := collect(ctx, q, scanInvoice, invoiceSelect+where+`
		ORDER BY i.invoice_date DESC, i.created_at DESC, i.id`+limit, args...)
	return out, total, err
}

// InvoiceGet is the invoice with its lines: invoice_not_found.
func InvoiceGet(ctx context.Context, q Querier, id string) (wire.InvoiceDetail, error) {
	if !uuidText.MatchString(id) {
		return wire.InvoiceDetail{}, invoiceNotFound(id)
	}
	head, err := scanInvoice(q.QueryRow(ctx, invoiceSelect+` WHERE i.id = $1::uuid`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.InvoiceDetail{}, invoiceNotFound(id)
	}
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	lines, err := invoiceLines(ctx, q, id)
	return wire.InvoiceDetail{Invoice: head, Lines: lines}, err
}

// -- writes ------------------------------------------------------------------------------

// invoiceHeader is a checked InvoiceInput's header.
type invoiceHeader struct {
	number                         *string
	subtotal, shipping, tax, total *big.Rat
}

func checkHeader(in wire.InvoiceInput) (invoiceHeader, error) {
	var h invoiceHeader
	var err error
	if h.number, err = sku("number", in.Number); err != nil {
		return h, err
	}
	if err := firstErr(dateOf("invoice_date", in.InvoiceDate), currencyOf(in.Currency),
		checkText("note", deref(in.Note), invoiceNoteMax), checkText("import_run_id", deref(in.ImportRunID), runIDMax)); err != nil {
		return h, err
	}
	zero := wire.Decimal("0")
	if in.Shipping == nil {
		in.Shipping = &zero
	}
	if in.Tax == nil {
		in.Tax = &zero
	}
	for _, m := range []struct {
		field string
		d     wire.Decimal
		to    **big.Rat
	}{{"subtotal", in.Subtotal, &h.subtotal}, {"shipping", *in.Shipping, &h.shipping}, {"tax", *in.Tax, &h.tax},
		{"total", in.Total, &h.total}} {
		if *m.to, err = moneyOf(m.field, m.d); err != nil {
			return h, err
		}
	}
	return h, nil
}

// invoiceByRun is the invoice of the import run, if one has it.
func invoiceByRun(ctx context.Context, tx pgx.Tx, run string) (string, bool, error) {
	var id string
	err := tx.QueryRow(ctx, `SELECT id::text FROM invoices WHERE import_run_id = $1`, run).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	return id, err == nil, err
}

// numberTaken is invoices.py _taken: the other invoice of the supplier with the number.
func numberTaken(ctx context.Context, tx pgx.Tx, supplierID string, number *string, own string) (string, bool, error) {
	if number == nil {
		return "", false, nil
	}
	var id string
	err := tx.QueryRow(ctx, `SELECT id::text FROM invoices WHERE supplier_id = $1::uuid AND upper(number) = upper($2)
		AND id::text IS DISTINCT FROM $3`, supplierID, *number, own).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	return id, err == nil, err
}

// CreateInvoice is invoices.py create: 201 and the new draft, or 200 and the invoice that
// already has the import run (a retry of the import). bad_invoice_ref for a missing or
// archived supplier, invoice_exists (with existing_invoice_id) for a number the supplier
// has, and the line refusals of ReplaceLines.
func CreateInvoice(ctx context.Context, tx pgx.Tx, in wire.InvoiceInput) (int, wire.InvoiceDetail, error) {
	h, err := checkHeader(in)
	if err != nil {
		return 0, wire.InvoiceDetail{}, err
	}
	found := func() (int, wire.InvoiceDetail, error) {
		id, ok, err := invoiceByRun(ctx, tx, *in.ImportRunID)
		if err != nil || !ok {
			return 0, wire.InvoiceDetail{}, err
		}
		d, err := InvoiceGet(ctx, tx, id)
		return 200, d, err
	}
	if in.ImportRunID != nil {
		if status, d, err := found(); err != nil || status != 0 {
			return status, d, err
		}
	}
	if err := liveSupplier(ctx, tx, in.SupplierID); err != nil {
		return 0, wire.InvoiceDetail{}, err
	}
	lines, err := checkLines(ctx, tx, in.SupplierID, in.Lines)
	if err != nil {
		return 0, wire.InvoiceDetail{}, err
	}
	// A savepoint, so a unique violation leaves the transaction usable to find who holds
	// the run or the number.
	sp, err := tx.Begin(ctx)
	if err != nil {
		return 0, wire.InvoiceDetail{}, err
	}
	var id string
	err = sp.QueryRow(ctx, `INSERT INTO invoices (supplier_id, number, invoice_date, currency, subtotal, shipping, tax,
		total, note, import_run_id) VALUES ($1::uuid, $2, $3::date, $4, $5::numeric, $6::numeric, $7::numeric, $8::numeric,
		$9, $10) RETURNING id::text`, in.SupplierID, h.number, in.InvoiceDate, in.Currency, money4(h.subtotal),
		money4(h.shipping), money4(h.tax), money4(h.total), in.Note, in.ImportRunID).Scan(&id)
	if isUnique(err) {
		if err := sp.Rollback(ctx); err != nil {
			return 0, wire.InvoiceDetail{}, err
		}
		// Postgres names the first index that fails, which may be the number's: a retry of
		// a numbered invoice meets both. The run id wins.
		if in.ImportRunID != nil {
			if status, d, err := found(); err != nil || status != 0 {
				return status, d, err
			}
		}
		taken, ok, terr := numberTaken(ctx, tx, in.SupplierID, h.number, "")
		if terr != nil {
			return 0, wire.InvoiceDetail{}, terr
		}
		if ok {
			return 0, wire.InvoiceDetail{}, invoiceExists(taken)
		}
		return 0, wire.InvoiceDetail{}, err
	}
	if err != nil {
		return 0, wire.InvoiceDetail{}, rangeErr(err)
	}
	if err := sp.Commit(ctx); err != nil {
		return 0, wire.InvoiceDetail{}, err
	}
	if err := writeLines(ctx, tx, id, lines); err != nil {
		return 0, wire.InvoiceDetail{}, err
	}
	d, err := InvoiceGet(ctx, tx, id)
	return 201, d, err
}

// UpdateInvoice is invoices.py update: invoice_not_found, invoice_confirmed (a confirmed
// invoice takes a note only), import_run_changed (if_import_run_id is not the invoice's
// run, or another invoice holds the new one), invoice_exists, bad_invoice_ref. A move to
// another supplier drops the lines' offers, which are the old supplier's (confirm finds an
// offer by SKU).
func UpdateInvoice(ctx context.Context, tx pgx.Tx, id string, p wire.InvoicePatch) (wire.InvoiceDetail, error) {
	for name, o := range map[string]bool{"supplier_id": p.SupplierID.Set && p.SupplierID.Value == nil,
		"invoice_date": p.InvoiceDate.Set && p.InvoiceDate.Value == nil, "currency": p.Currency.Set && p.Currency.Value == nil,
		"subtotal": p.Subtotal.Set && p.Subtotal.Value == nil, "shipping": p.Shipping.Set && p.Shipping.Value == nil,
		"tax": p.Tax.Set && p.Tax.Value == nil, "total": p.Total.Set && p.Total.Value == nil} {
		if o {
			return wire.InvoiceDetail{}, badInput("%s cannot be null", name)
		}
	}
	sets, args := []string{}, []any{}
	set := func(column, cast string, v any) {
		args = append(args, v)
		sets = append(sets, fmt.Sprintf("%s = $%d%s", column, len(args), cast))
	}
	if p.SupplierID.Set {
		if !uuidText.MatchString(*p.SupplierID.Value) {
			return wire.InvoiceDetail{}, badInput("supplier_id is not a UUID")
		}
		set("supplier_id", "::uuid", *p.SupplierID.Value)
	}
	var number *string
	if p.Number.Set {
		var err error
		if number, err = sku("number", p.Number.Value); err != nil {
			return wire.InvoiceDetail{}, err
		}
		set("number", "", number)
	}
	if p.InvoiceDate.Set {
		if err := dateOf("invoice_date", *p.InvoiceDate.Value); err != nil {
			return wire.InvoiceDetail{}, err
		}
		set("invoice_date", "::date", *p.InvoiceDate.Value)
	}
	if p.Currency.Set {
		if err := currencyOf(*p.Currency.Value); err != nil {
			return wire.InvoiceDetail{}, err
		}
		set("currency", "", *p.Currency.Value)
	}
	for _, m := range []struct {
		column string
		o      wire.Opt[wire.Decimal]
	}{{"subtotal", p.Subtotal}, {"shipping", p.Shipping}, {"tax", p.Tax}, {"total", p.Total}} {
		if m.o.Set {
			r, err := moneyOf(m.column, *m.o.Value)
			if err != nil {
				return wire.InvoiceDetail{}, err
			}
			set(m.column, "::numeric", money4(r))
		}
	}
	if p.Note.Set {
		if err := checkText("note", deref(p.Note.Value), invoiceNoteMax); err != nil {
			return wire.InvoiceDetail{}, err
		}
		set("note", "", p.Note.Value)
	}
	if p.ImportRunID.Set {
		if err := checkText("import_run_id", deref(p.ImportRunID.Value), runIDMax); err != nil {
			return wire.InvoiceDetail{}, err
		}
		set("import_run_id", "", p.ImportRunID.Value)
	}
	if err := checkText("if_import_run_id", deref(p.IfImportRunID.Value), runIDMax); err != nil {
		return wire.InvoiceDetail{}, err
	}
	head, err := lockInvoice(ctx, tx, id)
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	onlyNote := len(sets) == 0 || len(sets) == 1 && p.Note.Set
	if head.status == "confirmed" && (!onlyNote || p.IfImportRunID.Set) {
		return wire.InvoiceDetail{}, invoiceConfirmed()
	}
	sameRun := (head.importRunID == nil) == (p.IfImportRunID.Value == nil) &&
		deref(head.importRunID) == deref(p.IfImportRunID.Value)
	if p.IfImportRunID.Set && !sameRun {
		return wire.InvoiceDetail{}, importRunChanged("the invoice's import run changed since it was read")
	}
	if len(sets) == 0 {
		return InvoiceGet(ctx, tx, id)
	}
	supplierID := head.supplierID
	if p.SupplierID.Set && *p.SupplierID.Value != head.supplierID {
		supplierID = *p.SupplierID.Value
		if err := liveSupplier(ctx, tx, supplierID); err != nil {
			return wire.InvoiceDetail{}, err
		}
		if err := unlinkOffers(ctx, tx, id); err != nil {
			return wire.InvoiceDetail{}, err
		}
	}
	sp, err := tx.Begin(ctx)
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	args = append(args, id)
	_, err = sp.Exec(ctx, fmt.Sprintf(`UPDATE invoices SET %s, updated_at = now() WHERE id = $%d::uuid`,
		strings.Join(sets, ", "), len(args)), args...)
	if isUnique(err) {
		if err := sp.Rollback(ctx); err != nil {
			return wire.InvoiceDetail{}, err
		}
		if !p.Number.Set {
			if err := tx.QueryRow(ctx, `SELECT number FROM invoices WHERE id = $1::uuid`, id).Scan(&number); err != nil {
				return wire.InvoiceDetail{}, err
			}
		}
		taken, ok, terr := numberTaken(ctx, tx, supplierID, number, id)
		if terr != nil {
			return wire.InvoiceDetail{}, terr
		}
		if ok {
			return wire.InvoiceDetail{}, invoiceExists(taken)
		}
		if p.ImportRunID.Value != nil {
			return wire.InvoiceDetail{}, importRunChanged("another invoice already holds that import run")
		}
		return wire.InvoiceDetail{}, err
	}
	if err != nil {
		return wire.InvoiceDetail{}, rangeErr(err)
	}
	if err := sp.Commit(ctx); err != nil {
		return wire.InvoiceDetail{}, err
	}
	if head.status == "draft" {
		if err := recompute(ctx, tx, id); err != nil {
			return wire.InvoiceDetail{}, err
		}
	}
	return InvoiceGet(ctx, tx, id)
}

// ReplaceLines is invoices.py replace_lines: every line of the draft, then recompute.
// invoice_not_found, invoice_confirmed, bad_invoice_ref, bad_proposed_item, mixed_line_tax,
// invoice_math, invoice_out_of_range.
func ReplaceLines(ctx context.Context, tx pgx.Tx, id string, in []wire.InvoiceLineInput) (wire.InvoiceDetail, error) {
	head, err := lockInvoice(ctx, tx, id)
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	if head.status == "confirmed" {
		return wire.InvoiceDetail{}, invoiceConfirmed()
	}
	lines, err := checkLines(ctx, tx, head.supplierID, in)
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	if err := writeLines(ctx, tx, id, lines); err != nil {
		return wire.InvoiceDetail{}, err
	}
	return InvoiceGet(ctx, tx, id)
}

// DeleteInvoice is invoices.py delete: a draft only, with its file's hold. It answers the
// draft as it was. invoice_not_found, invoice_confirmed.
func DeleteInvoice(ctx context.Context, tx pgx.Tx, id string) (wire.InvoiceDetail, error) {
	head, err := lockInvoice(ctx, tx, id)
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	if head.status == "confirmed" {
		return wire.InvoiceDetail{}, invoiceConfirmed()
	}
	gone, err := InvoiceGet(ctx, tx, id)
	if err != nil {
		return gone, err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM blob_refs WHERE holder_kind = $1 AND holder_id = $2`, fileHolder, id); err != nil {
		return gone, err
	}
	_, err = tx.Exec(ctx, `DELETE FROM invoices WHERE id = $1::uuid`, id)
	return gone, err
}

// InvoiceFileGet is the invoice's file with its blob key, which the API serves from the
// blob store (R-K3-9): invoice_not_found, or invoice_file_not_found for an invoice with no
// file.
func InvoiceFileGet(ctx context.Context, q Querier, id string) (wire.InvoiceFile, error) {
	if !uuidText.MatchString(id) {
		return wire.InvoiceFile{}, invoiceNotFound(id)
	}
	var key, name, media *string
	var size *int64
	err := q.QueryRow(ctx, `SELECT file_key, file_name, file_media_type, file_size
		FROM invoices WHERE id = $1::uuid`, id).Scan(&key, &name, &media, &size)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.InvoiceFile{}, invoiceNotFound(id)
	}
	if err != nil {
		return wire.InvoiceFile{}, err
	}
	if key == nil || name == nil || media == nil || size == nil {
		return wire.InvoiceFile{}, &Refused{Status: 404, Code: "invoice_file_not_found",
			Detail: fmt.Sprintf("invoice %s has no file", id)}
	}
	return wire.InvoiceFile{Key: *key, Name: *name, MediaType: *media, Size: *size}, nil
}

// SetInvoiceFile is invoices.py set_file: key is the invoice's file, replacing a previous
// one; the old hold goes and the new one comes in this transaction. A confirmed invoice
// takes a file too. invoice_not_found.
func SetInvoiceFile(ctx context.Context, tx pgx.Tx, id string, f wire.InvoiceFile) (wire.FileRef, error) {
	for field, v := range map[string]string{"key": f.Key, "name": f.Name, "media_type": f.MediaType} {
		if v == "" {
			return wire.FileRef{}, badInput("%s is not empty", field)
		}
		if err := checkText(field, v, fileTextMax); err != nil {
			return wire.FileRef{}, err
		}
	}
	if f.Size < 0 {
		return wire.FileRef{}, badInput("size is 0 or more")
	}
	if _, err := lockInvoice(ctx, tx, id); err != nil {
		return wire.FileRef{}, err
	}
	for _, s := range []struct {
		sql  string
		args []any
	}{
		{`DELETE FROM blob_refs WHERE holder_kind = $1 AND holder_id = $2`, []any{fileHolder, id}},
		{`INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES ($1, $2, $3)`, []any{f.Key, fileHolder, id}},
		{`UPDATE invoices SET file_key = $1, file_name = $2, file_media_type = $3, file_size = $4, updated_at = now()
			WHERE id = $5::uuid`, []any{f.Key, f.Name, f.MediaType, f.Size, id}},
	} {
		if _, err := tx.Exec(ctx, s.sql, s.args...); err != nil {
			return wire.FileRef{}, err
		}
	}
	return wire.FileRef{Name: f.Name, MediaType: f.MediaType, Size: f.Size}, nil
}

// unlinkOffers drops the offer of each line of the invoice. A line that adopts more than it
// received refuses the update; the answer then names the first such line.
func unlinkOffers(ctx context.Context, tx pgx.Tx, invoiceID string) error {
	sp, err := tx.Begin(ctx)
	if err != nil {
		return err
	}
	_, err = sp.Exec(ctx, `UPDATE invoice_lines SET offer_id = NULL, updated_at = now() WHERE invoice_id = $1::uuid`, invoiceID)
	if err == nil {
		return sp.Commit(ctx)
	}
	if !isAdoptCheck(err) {
		return err
	}
	if err := sp.Rollback(ctx); err != nil {
		return err
	}
	var line string
	err = tx.QueryRow(ctx, `SELECT id::text FROM invoice_lines WHERE invoice_id = $1::uuid AND `+overAdoptedSQL+`
		ORDER BY position LIMIT 1`, invoiceID).Scan(&line)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	return overAdopted(line)
}
