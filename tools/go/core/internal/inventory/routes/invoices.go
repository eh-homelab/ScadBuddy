package routes

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	corewire "github.com/eh-homelab/ScadBuddy/tools/go/core/internal/wire"
)

// The invoice reads of K3 (#9006, plan Tasks 5 and 6): invoices, one invoice with its
// lines, and each line's candidates. Each read runs in a read-only transaction of its own.

func invoiceRoutes(r *reads) []crud.Route {
	return []crud.Route{
		{Method: "GET", Path: "/invoices", Handle: wrap(r.invoiceList)},
		{Method: "GET", Path: "/invoices/review", Handle: wrap(r.invoiceReview)},
		{Method: "GET", Path: "/invoices/{invoice_id}", Handle: wrap(r.invoice)},
		{Method: "GET", Path: "/invoices/{invoice_id}/candidates", Handle: wrap(r.candidates)},
		{Method: "POST", Path: "/invoices/{invoice_id}/candidates", Handle: wrap(r.newLineCandidates), MaxBody: newLinesBodyMax},
		{Method: "GET", Path: "/invoices/{invoice_id}/file", Handle: wrap(r.invoiceFile)},
		{Method: "GET", Path: "/invoice-lines/{line_id}/links", Handle: wrap(r.lineLinks)},
		{Method: "GET", Path: "/invoice-lines/{line_id}/invoice", Handle: wrap(r.lineInvoice)},
		{Method: "GET", Path: "/invoice-lines/invoices", Handle: wrap(r.lineInvoices)},
		{Method: "GET", Path: "/entities/{ref}/invoice-lines", Handle: wrap(r.entityLines)},
	}
}

// lineLinks is a line's links (plan Task 11).
func (s *reads) lineLinks(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "line_id")
	if err != nil {
		return nil, err
	}
	var out wire.LineLinkList
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.LineLinks(r.Context(), tx, id)
		return err
	})
	return out, err
}

// lineInvoice is the invoice that holds a line ("Bought on" of a lot or a unit).
func (s *reads) lineInvoice(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "line_id")
	if err != nil {
		return nil, err
	}
	var out wire.InvoiceDetail
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.LineInvoice(r.Context(), tx, id)
		return err
	})
	return out, err
}

// NewLinesMax bounds the lines of one newLineCandidates read. Python's forward
// (purchasing_models.py NewLineCandidatesIn) has the same bound.
const NewLinesMax = 200

// newLinesBodyMax bounds the body of a newLineCandidates read.
const newLinesBodyMax = 1 << 20

// newLineCandidates is the candidates of lines not saved yet (an amend's new lines, #9277),
// a read with a body: {lines}, of 0 to NewLinesMax lines.
func (s *reads) newLineCandidates(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "invoice_id")
	if err != nil {
		return nil, err
	}
	var body wire.CandidateLines
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body"}, Msg: "Input should be a valid JSON object"})
	}
	if len(body.Lines) > NewLinesMax {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "lines"},
			Msg: fmt.Sprintf("List should have at most %d items after validation, not %d", NewLinesMax, len(body.Lines))})
	}
	var out []wire.LineCandidates
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.NewLineCandidates(r.Context(), tx, id, body.Lines)
		return err
	})
	return candidateList{out}, err
}

// LineInvoicesMax bounds the ids of one lineInvoices read. Python's forward
// (api/inventory_purchasing.py LINE_INVOICES_MAX) has the same bound.
const LineInvoicesMax = 200

// lineInvoices is each line's invoice in one read (the "Bought on" column of an item's
// lots). ids is a repeated query parameter of 1 to LineInvoicesMax UUIDs. The answer has
// one entry for each distinct id.
func (s *reads) lineInvoices(r *http.Request, _ crud.Params) (any, error) {
	values := r.URL.Query()["ids"]
	if len(values) == 0 {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "ids"}, Msg: "Field required"})
	}
	if len(values) > LineInvoicesMax {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "ids"},
			Msg: fmt.Sprintf("List should have at most %d items after validation, not %d", LineInvoicesMax, len(values))})
	}
	ids := make([]string, 0, len(values))
	seen := make(map[string]bool, len(values))
	for i, v := range values {
		id, ok := corewire.PyUUID(v)
		if !ok {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "ids", strconv.Itoa(i)},
				Msg: "Input should be a valid UUID, invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-]"})
		}
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	var out wire.LineInvoices
	err := s.within(r, func(tx pgx.Tx) error {
		var err error
		out, err = store.LineInvoices(r.Context(), tx, ids)
		return err
	})
	return out, err
}

// entityLines is the lines an entity kind:ref is linked to, its "bought on" list (plan Task
// 11).
func (s *reads) entityLines(r *http.Request, p crud.Params) (any, error) {
	var out wire.EntityLines
	err := s.within(r, func(tx pgx.Tx) error {
		var err error
		out, err = store.EntityInvoiceLines(r.Context(), tx, p["ref"])
		return err
	})
	return out, err
}

// invoiceFile is the invoice's file with its blob key ({key, name, media_type, size}), for
// the API's file route, which serves the bytes from the blob store (R-K3-9).
func (s *reads) invoiceFile(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "invoice_id")
	if err != nil {
		return nil, err
	}
	var out wire.InvoiceFile
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.InvoiceFileGet(r.Context(), tx, id)
		return err
	})
	return out, err
}

type (
	invoiceList struct {
		Invoices []wire.Invoice `json:"invoices"`
		Total    *int           `json:"total,omitempty"`
	}
	candidateList struct {
		Candidates []wire.LineCandidates `json:"candidates"`
	}
)

func (s *reads) invoiceList(r *http.Request, _ crud.Params) (any, error) {
	supplier, err := queryUUID(r, "supplier_id")
	if err != nil {
		return nil, err
	}
	status := r.URL.Query().Get("status")
	if status != "" && status != "draft" && status != "confirmed" {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "status"}, Msg: "Input should be 'draft' or 'confirmed'"})
	}
	page, err := queryPage(r)
	if err != nil {
		return nil, err
	}
	var out []wire.Invoice
	var total int
	err = s.within(r, func(tx pgx.Tx) error {
		out, total, err = store.Invoices(r.Context(), tx, supplier, status, page)
		return err
	})
	return invoiceList{out, &total}, err
}

// invoiceReview is the back-fill's review (plan Task 10): the confirmed invoices that miss
// lines (store.InvoicesReview).
func (s *reads) invoiceReview(r *http.Request, _ crud.Params) (any, error) {
	var out []wire.Invoice
	err := s.within(r, func(tx pgx.Tx) error {
		var err error
		out, err = store.InvoicesReview(r.Context(), tx)
		return err
	})
	if out == nil {
		out = []wire.Invoice{}
	}
	return invoiceList{Invoices: out}, err
}

func (s *reads) invoice(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "invoice_id")
	if err != nil {
		return nil, err
	}
	var out wire.InvoiceDetail
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.InvoiceGet(r.Context(), tx, id)
		return err
	})
	return out, err
}

func (s *reads) candidates(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "invoice_id")
	if err != nil {
		return nil, err
	}
	var out []wire.LineCandidates
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.Candidates(r.Context(), tx, id)
		return err
	})
	return candidateList{out}, err
}
