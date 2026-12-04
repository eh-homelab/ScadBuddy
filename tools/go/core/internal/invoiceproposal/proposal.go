// Package invoiceproposal is core's invoice proposal (#8774, area invoice-proposals): what an
// invoice's PDF says, as lines a draft can take, without writing anything.
//
//	POST /api/v1/inventory/invoices/{invoice_id}/proposal {colours?: {"<code>": {name, rgba}}}
//
// It reads the invoice's file and its blob's SHA-256, runs the intake worker's activity
// invoice_text_read through internal/libraryrun (one attempt, on the customer-files queue,
// run id invoice-text:<sha256>, so two proposals of one file share a run), parses the text
// with internal/invoiceparse, looks up each Bambu colour code once through Python's colour
// route (colours.go), and answers each line with the InvoiceLineInput that a PUT of the
// draft's lines takes. A text that cannot be read or parsed is outcome "unread" with its
// reason, a 200, so the caller can fall back to the assistant. Python has no handler for this
// route: without the area the request goes on to Python, which answers 404.
package invoiceproposal

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/invoiceparse"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

const (
	// Area is the area's name in SCADBUDDY_CORE_AREAS.
	Area = "invoice-proposals"

	proposalPath = "/api/v1/inventory/invoices/{invoice_id}/proposal"

	// textActivity is intake_worker/invoice_wire.py INVOICE_TEXT_ACTIVITY.
	textActivity = "invoice_text_read"
	// textTimeout is the text read's start-to-close timeout; the route waits it plus
	// libraryrun.WaitMargin. The flow calls this route as a tool, and
	// workflows/flow_tools.py _TOOL_TIMEOUT (120 s) ends that call: the route's wait must
	// end before it.
	textTimeout = 90 * time.Second

	// bodyMax bounds the body, a few colours at most.
	bodyMax = 64 << 10
	// colourNameMax is models.py Name's bound, which a spool type's colour_name takes.
	colourNameMax = 128
	// coloursMax bounds the colours a body gives: a type takes 1 colour and up to 16 more.
	coloursMax = 17
)

// The answer's outcomes.
const (
	outcomeRead   = "read"
	outcomeUnread = "unread"
)

// failureReasons is the reason of each failure type of the text read: the activity's own
// types (intake_worker/invoice_wire.py INVOICE_TEXT_FAILURES) and libraryrun.TimeoutFailure
// keep their spelling (test-fixtures/inventory/invoice-text-wire.json reasons). Any other
// type is otherReason.
var failureReasons = map[string]string{
	"not_a_pdf":               "not_a_pdf",
	"encrypted":               "encrypted",
	"no_text":                 "no_text",
	"too_many_pages":          "too_many_pages",
	"too_much_text":           "too_much_text",
	"unreadable":              "unreadable",
	"file_changed":            "file_changed",
	"store_not_s3":            "store_not_s3",
	"invoice_files_unserved":  "invoice_files_unserved",
	libraryrun.TimeoutFailure: "temporal_timeout",
}

const otherReason = "unreadable"

// The reasons the route gives before the read.
const (
	reasonNoFile  = "invoice_file_not_found"
	reasonNotAPDF = "not_a_pdf"
	pdfMediaType  = "application/pdf"
)

// statusConfirmed is a confirmed invoice's status (wire.Invoice.Status).
const statusConfirmed = "confirmed"

// reasonOf is the reason of a failure type.
func reasonOf(failureType string) string {
	if r, ok := failureReasons[failureType]; ok {
		return r
	}
	return otherReason
}

// Header is the invoice's own facts, as invoiceparse.Header. ShippingTax is the tax on
// shipping, which no line prints (Tax less the lines' taxes).
type Header struct {
	Number      string `json:"number"`
	InvoiceDate string `json:"invoice_date"`
	Currency    string `json:"currency"`
	Subtotal    string `json:"subtotal"`
	Shipping    string `json:"shipping"`
	ShippingTax string `json:"shipping_tax"`
	Tax         string `json:"tax"`
	Total       string `json:"total"`
}

// LineInput is a line as PUT …/lines takes it (wire.InvoiceLineInput): the list price as
// unit_price, the printed subtotal and tax (so tax_basis stays line), and, for a filament
// line with a colour, the spool type it proposes.
type LineInput struct {
	Description  string             `json:"description"`
	SKU          string             `json:"sku"`
	Quantity     int                `json:"quantity"`
	UnitPrice    string             `json:"unit_price"`
	LineSubtotal string             `json:"line_subtotal"`
	LineTax      string             `json:"line_tax"`
	ColourCode   *string            `json:"colour_code"`
	Kind         string             `json:"kind"`
	PackSize     string             `json:"pack_size"`
	ProposedItem *wire.ProposedItem `json:"proposed_item"`
}

// Line is one parsed line: what the invoice prints, what core read of it, and the line to
// write.
type Line struct {
	Position     int       `json:"position"`
	SKU          string    `json:"sku"`
	Description  string    `json:"description"`
	Quantity     int       `json:"quantity"`
	ListPrice    string    `json:"list_price"`
	Discount     string    `json:"discount"`
	LineSubtotal string    `json:"line_subtotal"`
	LineTax      string    `json:"line_tax"`
	Gift         bool      `json:"gift"`
	Filament     bool      `json:"filament"`
	VariantID    *string   `json:"variant_id"`
	Refill       bool      `json:"refill"`
	ColourCode   *string   `json:"colour_code"`
	Colour       *Colour   `json:"colour"`
	Line         LineInput `json:"line"`
}

// Answer is the proposal. A read text has its parser, supplier, header and lines; an unread
// one its reason and detail.
type Answer struct {
	Outcome      string  `json:"outcome"`
	Reason       *string `json:"reason"`
	Detail       *string `json:"detail"`
	Parser       *string `json:"parser"`
	SupplierName *string `json:"supplier_name"`
	Header       *Header `json:"header"`
	Lines        []Line  `json:"lines"`
}

func unread(reason, detail string) Answer {
	return Answer{Outcome: outcomeUnread, Reason: &reason, Detail: &detail, Lines: []Line{}}
}

// Source is what the route reads of the store.
type Source interface {
	// Invoice is the invoice: a *problem.Refused invoice_not_found for none.
	Invoice(ctx context.Context, id string) (wire.InvoiceDetail, error)
	// File is the invoice's file: a *problem.Refused invoice_file_not_found for none.
	File(ctx context.Context, id string) (wire.InvoiceFile, error)
	// SHA256 is the SHA-256 of the blob under key; found is false when no blob row has it.
	SHA256(ctx context.Context, key string) (sha string, found bool, err error)
	// SpoolTypeKind is the item kind a proposed spool type's item is of, "" for none.
	SpoolTypeKind(ctx context.Context) (string, error)
}

// StoreSource is the Source over the inventory store and the blob index.
type StoreSource struct {
	Pool  *pgxpool.Pool
	Blobs *blobstore.Blobs
}

func (s StoreSource) Invoice(ctx context.Context, id string) (wire.InvoiceDetail, error) {
	return store.InvoiceGet(ctx, s.Pool, id)
}

func (s StoreSource) File(ctx context.Context, id string) (wire.InvoiceFile, error) {
	return store.InvoiceFileGet(ctx, s.Pool, id)
}

func (s StoreSource) SHA256(ctx context.Context, key string) (string, bool, error) {
	ref, found, err := s.Blobs.Ref(ctx, key)
	return ref.SHA256, found, err
}

func (s StoreSource) SpoolTypeKind(ctx context.Context) (string, error) {
	return store.SpoolTypeKind(ctx, s.Pool)
}

// Proposer serves the route. Texts runs the text read; a nil Texts (a core with no
// Temporal) answers 503 proposal_not_configured.
type Proposer struct {
	Source  Source
	Texts   libraryrun.Starter
	Colours Colours
}

// Public is the area's route. newRouter serves it behind the one person-auth gate.
func (p *Proposer) Public() []auth.Public {
	return []auth.Public{{
		Pattern: "POST " + proposalPath,
		Route:   auth.Route{Class: "api", Template: proposalPath},
		Handler: http.HandlerFunc(p.propose),
	}}
}

// The route's own problem codes.
const (
	codeInvoiceNotFound = "invoice_not_found"
	// codeConfirmed is the inventory's code for a confirmed invoice (routes/problems.go Codes).
	codeConfirmed     = "invoice_confirmed"
	codeBadInput      = "bad_input"
	codePending       = "proposal_pending"
	codeNotConfigured = "proposal_not_configured"
	codeColourTable   = "colour_table_missing"
)

var problems = map[string]struct {
	status int
	detail string
}{
	codeInvoiceNotFound: {http.StatusNotFound, "That invoice does not exist."},
	codeConfirmed:       {http.StatusConflict, "That invoice is confirmed: a proposal is for a draft."},
	codeBadInput:        {http.StatusUnprocessableEntity, "The body is not a proposal's body."},
	codePending:         {http.StatusServiceUnavailable, "The invoice's text read did not answer in time, and it may still run. Ask again: the new request joins it."},
	codeNotConfigured:   {http.StatusServiceUnavailable, "The invoice proposal needs Temporal, and this server has no address for it."},
	codeColourTable:     {http.StatusServiceUnavailable, "The API's image has no Bambu colour table."},
}

func writeCode(w http.ResponseWriter, r *http.Request, code, detail string) {
	p := problems[code]
	if detail == "" {
		detail = p.detail
	}
	httpx.WriteProblem(w, r, &httpx.Problem{Status: p.status, Detail: detail,
		Extensions: []httpx.Field{{Key: "code", Value: code}}})
}

func writeAnswer(w http.ResponseWriter, r *http.Request, a Answer) {
	if err := httpx.WriteJSON(w, a); err != nil {
		httpx.WriteProblem(w, r, crud.ProblemOf(r, err))
	}
}

func (p *Proposer) propose(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	ctx := r.Context()
	id := strings.ToLower(r.PathValue("invoice_id"))
	if !crud.IsUUID(id) {
		writeCode(w, r, codeInvoiceNotFound, "")
		return
	}
	given, bad := bodyColours(w, r)
	if bad != "" {
		writeCode(w, r, codeBadInput, bad)
		return
	}
	invoice, err := p.Source.Invoice(ctx, id)
	if err != nil {
		p.failed(w, r, err)
		return
	}
	if invoice.Status == statusConfirmed {
		writeCode(w, r, codeConfirmed, "")
		return
	}
	file, err := p.Source.File(ctx, id)
	var refused *problem.Refused
	switch {
	case errors.As(err, &refused) && refused.Code == reasonNoFile:
		writeAnswer(w, r, unread(reasonNoFile, refused.Detail))
		return
	case err != nil:
		p.failed(w, r, err)
		return
	}
	if media, _, err := mime.ParseMediaType(file.MediaType); err != nil || media != pdfMediaType {
		writeAnswer(w, r, unread(reasonNotAPDF, "the invoice's file is "+file.MediaType+", not a PDF"))
		return
	}
	sha, found, err := p.Source.SHA256(ctx, file.Key)
	if err != nil {
		p.failed(w, r, err)
		return
	}
	if !found {
		writeAnswer(w, r, unread(reasonNoFile, "the invoice's file is not in the store"))
		return
	}
	if p.Texts == nil {
		writeCode(w, r, codeNotConfigured, "")
		return
	}
	pages, answered := p.text(w, r, id, sha)
	if !answered {
		return
	}
	parsed, err := invoiceparse.Parse(pages)
	var notRead *invoiceparse.Unread
	switch {
	case errors.As(err, &notRead):
		writeAnswer(w, r, unread(notRead.Reason, notRead.Detail))
		return
	case err != nil:
		p.failed(w, r, err)
		return
	}
	answer, err := p.answer(r, parsed, given)
	switch {
	case errors.Is(err, errColourTableMissing):
		writeCode(w, r, codeColourTable, "")
	case err != nil:
		p.failed(w, r, err)
	default:
		writeAnswer(w, r, answer)
	}
}

// textInput is the text read's input (invoice_wire.py InvoiceTextAsk).
func textInput(invoiceID, sha string) jsonv.Object {
	return jsonv.Object{{Key: "invoice_id", Value: invoiceID}, {Key: "sha256", Value: sha}}
}

// pagesOf decodes the text read's result (invoice_wire.py InvoiceText): every page's text.
func pagesOf(raw json.RawMessage) ([]string, error) {
	var out struct {
		Pages []string `json:"pages"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&out); err != nil {
		return nil, err
	}
	if len(out.Pages) == 0 {
		return nil, errors.New("the text read answered no page")
	}
	return out.Pages, nil
}

// text runs the text read of the file sha and gives its pages. When it answered the request
// itself (an unread outcome, a 503 or a 500) answered is false.
func (p *Proposer) text(w http.ResponseWriter, r *http.Request, invoiceID, sha string) (pages []string, answered bool) {
	write := libraryrun.Write{WorkflowID: "invoice-text:" + sha, Activity: textActivity,
		Input: textInput(invoiceID, sha), Timeout: textTimeout}
	ctx, cancel := context.WithTimeout(r.Context(), textTimeout+libraryrun.WaitMargin)
	defer cancel()
	result, err := p.Texts.Run(ctx, write)
	var f *libraryrun.Failure
	switch {
	case errors.As(err, &f):
		writeAnswer(w, r, unread(reasonOf(f.Type), f.Message))
		return nil, false
	case err != nil:
		slog.WarnContext(r.Context(), "an invoice's text read did not answer", "workflow_id", write.WorkflowID, "error", err.Error())
		writeCode(w, r, codePending, "")
		return nil, false
	}
	pages, err = pagesOf(result)
	if err != nil {
		slog.ErrorContext(r.Context(), "an invoice's text read answered what core cannot read", "bytes", len(result), "error", err.Error())
		httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "The invoice's text read failed."})
		return nil, false
	}
	return pages, true
}

// answer is the read outcome of parsed: each line, with the colour of each distinct colour
// code of a filament line looked up once (a colour given in the body first).
func (p *Proposer) answer(r *http.Request, parsed invoiceparse.Parsed, given map[string]Colour) (Answer, error) {
	ctx := r.Context()
	h := parsed.Header
	a := Answer{Outcome: outcomeRead, Parser: &parsed.Parser, SupplierName: &parsed.SupplierName,
		Header: &Header{Number: h.Number, InvoiceDate: h.InvoiceDate, Currency: h.Currency, Subtotal: h.Subtotal,
			Shipping: h.Shipping, ShippingTax: h.ShippingTax, Tax: h.Tax, Total: h.Total},
		Lines: make([]Line, 0, len(parsed.Lines))}
	colours := map[string]*Colour{}
	kind, kindRead := "", false
	for _, pl := range parsed.Lines {
		variant, refill, filament := invoiceparse.VariantID(pl.SKU)
		line := Line{Position: pl.Position, SKU: pl.SKU, Description: pl.Description, Quantity: pl.Quantity,
			ListPrice: pl.ListPrice, Discount: pl.Discount, LineSubtotal: pl.LineSubtotal, LineTax: pl.LineTax,
			Gift: pl.Gift, Filament: filament, Refill: refill, ColourCode: pl.ColourCode,
			Line: LineInput{Description: pl.Description, SKU: pl.SKU, Quantity: pl.Quantity, UnitPrice: pl.ListPrice,
				LineSubtotal: pl.LineSubtotal, LineTax: pl.LineTax, ColourCode: pl.ColourCode, Kind: "stock", PackSize: "1"}}
		if filament {
			line.VariantID = &variant
		}
		if filament && pl.ColourCode != nil {
			code := *pl.ColourCode
			c, looked := colours[code]
			if !looked {
				if g, ok := given[code]; ok {
					c = &g
				} else {
					var err error
					if c, err = p.Colours.Colour(r, code); err != nil {
						return Answer{}, err
					}
				}
				colours[code] = c
			}
			line.Colour = c
			if c != nil {
				if !kindRead {
					var err error
					if kind, err = p.Source.SpoolTypeKind(ctx); err != nil {
						return Answer{}, err
					}
					kindRead = true
				}
				if kind != "" {
					line.Line.ProposedItem = &wire.ProposedItem{KindID: kind, SpoolType: spoolTypeFor(pl, *c)}
				}
			}
		}
		a.Lines = append(a.Lines, line)
	}
	return a, nil
}

// failed answers a store refusal as its problem, and any other error as crud answers it.
func (p *Proposer) failed(w http.ResponseWriter, r *http.Request, err error) {
	var refused *problem.Refused
	if errors.As(err, &refused) {
		httpx.WriteProblem(w, r, &httpx.Problem{Status: refused.Status, Detail: refused.Detail,
			Extensions: []httpx.Field{{Key: "code", Value: refused.Code}}})
		return
	}
	httpx.WriteProblem(w, r, crud.ProblemOf(r, err))
}

// hexColour is store's rgbaText (colour.py normalise_rgba's pattern).
var hexColour = regexp.MustCompile(`^#?([0-9A-Fa-f]{6})([0-9A-Fa-f]{2})?$`)

// normalRGBA is colour.py normalise_rgba: #RRGGBBAA in upper case, six digits opaque, as the
// colour table writes a colour. ok is false for any other text.
func normalRGBA(v string) (string, bool) {
	m := hexColour.FindStringSubmatch(v)
	if m == nil {
		return "", false
	}
	alpha := m[2]
	if alpha == "" {
		alpha = "FF"
	}
	return strings.ToUpper("#" + m[1] + alpha), true
}

// bodyColours reads the body's colours: by code, a name and 1 to coloursMax colours
// (RRGGBB or RRGGBBAA hex, with or without #), each given as normalRGBA writes it. An
// empty body gives none. bad is why the body is refused.
func bodyColours(w http.ResponseWriter, r *http.Request) (map[string]Colour, string) {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, bodyMax))
	if err != nil {
		return nil, "the body is not readable, or larger than 64 KiB"
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, ""
	}
	var body struct {
		Colours map[string]struct {
			Name string   `json:"name"`
			RGBA []string `json:"rgba"`
		} `json:"colours"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		return nil, "the body is {colours?: {\"<code>\": {name, rgba}}}: " + err.Error()
	}
	out := map[string]Colour{}
	for code, c := range body.Colours {
		name := strings.TrimSpace(c.Name)
		if name == "" || utf8.RuneCountInString(name) > colourNameMax {
			return nil, "colours." + code + ".name is 1 to 128 characters"
		}
		if len(c.RGBA) == 0 || len(c.RGBA) > coloursMax {
			return nil, "colours." + code + ".rgba is 1 to 17 colours"
		}
		rgba := make([]string, len(c.RGBA))
		for i, v := range c.RGBA {
			var ok bool
			if rgba[i], ok = normalRGBA(v); !ok {
				return nil, "colours." + code + ".rgba: a colour is RRGGBB or RRGGBBAA hex digits, with or without #"
			}
		}
		out[code] = Colour{Name: name, RGBA: rgba}
	}
	return out, ""
}
