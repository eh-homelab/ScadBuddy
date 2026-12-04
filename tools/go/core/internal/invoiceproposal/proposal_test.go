package invoiceproposal

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

const (
	invoiceID = "ab740000-0000-4000-8000-000000000001"
	fileSHA   = "49661b7394dafed144fbb5c988ecf28b958daaaf947d965bada5eedd675361e9"
	fileKey   = "invoices/fixture.pdf"
)

// source is a Source of one invoice.
type source struct {
	status    string
	file      *wire.InvoiceFile
	sha       string
	kind      string
	kindReads int
}

func draft() *source {
	return &source{status: "draft", sha: fileSHA, kind: "filament",
		file: &wire.InvoiceFile{Key: fileKey, Name: "invoice.pdf", MediaType: "application/pdf", Size: 2048}}
}

func (s *source) Invoice(_ context.Context, id string) (wire.InvoiceDetail, error) {
	if id != invoiceID {
		return wire.InvoiceDetail{}, &problem.Refused{Status: 404, Code: "invoice_not_found", Detail: "invoice " + id + " not found"}
	}
	return wire.InvoiceDetail{Invoice: wire.Invoice{ID: id, Status: s.status}}, nil
}

func (s *source) File(_ context.Context, id string) (wire.InvoiceFile, error) {
	if s.file == nil {
		return wire.InvoiceFile{}, &problem.Refused{Status: 404, Code: "invoice_file_not_found", Detail: "invoice " + id + " has no file"}
	}
	return *s.file, nil
}

func (s *source) SHA256(_ context.Context, key string) (string, bool, error) {
	if key != fileKey || s.sha == "" {
		return "", false, nil
	}
	return s.sha, true, nil
}

func (s *source) SpoolTypeKind(context.Context) (string, error) {
	s.kindReads++
	return s.kind, nil
}

// starter answers the text read: pages, or err.
type starter struct {
	pages  []string
	err    error
	writes []libraryrun.Write
}

func (s *starter) Run(_ context.Context, w libraryrun.Write) (json.RawMessage, error) {
	s.writes = append(s.writes, w)
	if s.err != nil {
		return nil, s.err
	}
	return json.Marshal(map[string]any{"pages": s.pages})
}

// table is a Colours over a small colour table, counting its lookups.
type table struct {
	colours map[string]Colour
	err     error
	looked  map[string]int
}

func (t *table) Colour(_ *http.Request, code string) (*Colour, error) {
	if t.looked == nil {
		t.looked = map[string]int{}
	}
	t.looked[code]++
	if t.err != nil {
		return nil, t.err
	}
	c, ok := t.colours[code]
	if !ok {
		return nil, nil
	}
	return &c, nil
}

func ptr(s string) *string { return &s }

// fixtureColours are made-up entries of the fixture's colour codes, but 35501.
func fixtureColours() *table {
	return &table{colours: map[string]Colour{
		"13600": {Name: "Cobalt Blue Metallic", RGBA: []string{"#39699EFF"}, FilaType: ptr("PLA Metal"), FilaID: ptr("GFA02")},
		"10100": {Name: "Jade White", RGBA: []string{"#FFFFFFFF"}, FilaType: ptr("PLA Basic"), FilaID: ptr("GFA00")},
		"13205": {Name: "Candy Red", RGBA: []string{"#D02727FF"}, FilaType: ptr("PLA Silk"), FilaID: ptr("GFA06")},
		"13405": {Name: "Gold", RGBA: []string{"#F4A925FF", "#E5B03DFF"}, FilaType: ptr("PLA Silk"), FilaID: ptr("GFA06")},
		"10602": {Name: "Blue Grey", RGBA: []string{"#5B6579FF"}, FilaType: ptr("PLA Basic"), FilaID: ptr("GFA00")},
	}}
}

func readFile(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func fixturePages(t *testing.T) []string {
	return []string{string(readFile(t, "../invoiceparse/testdata/bambulab-filament.txt"))}
}

// propose posts body to the route of p and decodes the answer into out.
func propose(t *testing.T, p *Proposer, id, body string, out any) *httptest.ResponseRecorder {
	t.Helper()
	mux := http.NewServeMux()
	for _, route := range p.Public() {
		mux.Handle(route.Pattern, route.Handler)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/inventory/invoices/"+id+"/proposal", strings.NewReader(body))
	mux.ServeHTTP(rec, req)
	if out != nil {
		if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
			t.Fatalf("%d %s: %v", rec.Code, rec.Body, err)
		}
	}
	return rec
}

func proposed(t *testing.T, p *Proposer, body string) Answer {
	t.Helper()
	var a Answer
	if rec := propose(t, p, invoiceID, body, &a); rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	return a
}

// goldenOf is Task 3's golden of the fixture (invoiceparse/testdata).
type goldenOf struct {
	Parser   string `json:"parser"`
	Supplier string `json:"supplier"`
	Header   Header `json:"header"`
	Lines    []struct {
		SKU          string  `json:"sku"`
		ColourCode   *string `json:"colour_code"`
		Quantity     int     `json:"quantity"`
		ListPrice    string  `json:"list_price"`
		Discount     string  `json:"discount"`
		LineSubtotal string  `json:"line_subtotal"`
		LineTax      string  `json:"line_tax"`
		Gift         bool    `json:"gift"`
	} `json:"lines"`
}

func fixtureGolden(t *testing.T) goldenOf {
	var g goldenOf
	if err := json.Unmarshal(readFile(t, "../invoiceparse/testdata/bambulab-filament.golden.json"), &g); err != nil {
		t.Fatal(err)
	}
	return g
}

// TestAProposalOfTheFixtureHasTheGoldenLines: the proposal of the fixture's text answers Task
// 3's golden header (shipping_tax too, Ruling T4-1) and lines, and runs the text read once,
// with its id, input and timeout.
func TestAProposalOfTheFixtureHasTheGoldenLines(t *testing.T) {
	texts := &starter{pages: fixturePages(t)}
	a := proposed(t, &Proposer{Source: draft(), Texts: texts, Colours: fixtureColours()}, "")
	g := fixtureGolden(t)
	if a.Outcome != "read" || a.Reason != nil || a.Detail != nil || deref(a.Parser) != g.Parser || deref(a.SupplierName) != g.Supplier {
		t.Fatalf("answer %+v", a)
	}
	if a.Header == nil || *a.Header != g.Header {
		t.Errorf("header = %+v, want %+v", a.Header, g.Header)
	}
	if len(a.Lines) != len(g.Lines) {
		t.Fatalf("%d lines, want %d", len(a.Lines), len(g.Lines))
	}
	for i, want := range g.Lines {
		l := a.Lines[i]
		if l.Position != i+1 || l.SKU != want.SKU || !reflect.DeepEqual(l.ColourCode, want.ColourCode) ||
			l.Quantity != want.Quantity || l.ListPrice != want.ListPrice || l.Discount != want.Discount ||
			l.LineSubtotal != want.LineSubtotal || l.LineTax != want.LineTax || l.Gift != want.Gift {
			t.Errorf("line %d = %+v, want %+v", i+1, l, want)
		}
		in := l.Line
		if in.Description != l.Description || in.SKU != want.SKU || in.Quantity != want.Quantity ||
			in.UnitPrice != want.ListPrice || in.LineSubtotal != want.LineSubtotal || in.LineTax != want.LineTax ||
			!reflect.DeepEqual(in.ColourCode, want.ColourCode) || in.Kind != "stock" || in.PackSize != "1" {
			t.Errorf("line %d's input = %+v", i+1, in)
		}
	}
	if len(texts.writes) != 1 {
		t.Fatalf("%d text reads", len(texts.writes))
	}
	w := texts.writes[0]
	input, _ := json.Marshal(w.Input)
	if w.WorkflowID != "invoice-text:"+fileSHA || w.Activity != "invoice_text_read" || w.Timeout != 90*time.Second ||
		string(input) != `{"invoice_id":"`+invoiceID+`","sha256":"`+fileSHA+`"}` {
		t.Errorf("write = %+v %s", w, input)
	}
	// The route's wait ends before the flow's tool call does (workflows/flow_tools.py
	// _TOOL_TIMEOUT, 120 s).
	if w.Timeout+libraryrun.WaitMargin >= 120*time.Second {
		t.Errorf("the route waits %s", w.Timeout+libraryrun.WaitMargin)
	}
}

// TestAFilamentLineProposesASpoolType: a filament line whose colour the table has proposes a
// spool type of the kind whose special type is filament_spool (spoolTypeFor); each distinct
// code is looked up once, and the kind is read once.
func TestAFilamentLineProposesASpoolType(t *testing.T) {
	src, colours := draft(), fixtureColours()
	a := proposed(t, &Proposer{Source: src, Texts: &starter{pages: fixturePages(t)}, Colours: colours}, "")
	red := a.Lines[2]
	if !red.Filament || deref(red.VariantID) != "A06-R0" || red.Refill || red.Colour == nil || red.Colour.Name != "Candy Red" {
		t.Fatalf("line 3 = %+v", red)
	}
	p := red.Line.ProposedItem
	if p == nil || p.KindID != "filament" {
		t.Fatalf("line 3 proposes %+v", p)
	}
	var st map[string]any
	if err := json.Unmarshal(p.SpoolType, &st); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"code": "BAMBU-LAB-PLA-SILK-PLUS-CANDY-RED", "brand_name": "Bambu Lab", "material_name": "PLA",
		"subtype_name": "Silk", "colour_name": "Candy Red", "rgba": "#D02727FF", "diameter_mm": 1.75,
		"label_weight_g": float64(1000), "properties": map[string]any{"colour_code": "13205"}, "bambu_fila_id": "GFA06",
	}
	if !reflect.DeepEqual(st, want) {
		t.Errorf("spool_type = %v, want %v", st, want)
	}
	gold := a.Lines[3]
	if !gold.Refill || deref(gold.VariantID) != "A06-Y1" {
		t.Errorf("line 4 = %+v", gold)
	}
	var goldType map[string]any
	if err := json.Unmarshal(gold.Line.ProposedItem.SpoolType, &goldType); err != nil {
		t.Fatal(err)
	}
	if goldType["rgba"] != "#F4A925FF" || !reflect.DeepEqual(goldType["extra_colours"], []any{"#E5B03DFF"}) {
		t.Errorf("a two-colour type = %v", goldType)
	}
	for code, n := range colours.looked {
		if n != 1 {
			t.Errorf("code %s looked up %d times", code, n)
		}
	}
	if src.kindReads != 1 {
		t.Errorf("the kind was read %d times", src.kindReads)
	}
}

// TestAFilaTypeSplitsIntoMaterialAndSubtype: the first word is the material, the rest the
// subtype; "Basic" is no subtype.
func TestAFilaTypeSplitsIntoMaterialAndSubtype(t *testing.T) {
	for label, want := range map[string][2]string{
		"PLA Silk": {"PLA", "Silk"}, "PLA Basic": {"PLA", ""}, "PLA Translucent": {"PLA", "Translucent"},
		"PETG HF": {"PETG", "HF"}, "PLA Silk+": {"PLA", "Silk+"}, "ABS": {"ABS", ""},
	} {
		material, subtype := materialAndSubtype(label)
		if material != want[0] || subtype != want[1] {
			t.Errorf("%q: %q, %q; want %q, %q", label, material, subtype, want[0], want[1])
		}
	}
	basic := spoolTypeFor(fixtureLine(t, 1), fixtureColours().colours["10100"])
	var st map[string]any
	if err := json.Unmarshal(basic, &st); err != nil {
		t.Fatal(err)
	}
	if _, has := st["subtype_name"]; has || st["material_name"] != "PLA" || st["code"] != "BAMBU-LAB-PLA-BASIC-JADE-WHITE" {
		t.Errorf("a Basic type = %v", st)
	}
}

// TestAnUnknownColourLeavesTheLineWithoutAType: a code the table does not have is no colour
// and no proposed item.
func TestAnUnknownColourLeavesTheLineWithoutAType(t *testing.T) {
	a := proposed(t, &Proposer{Source: draft(), Texts: &starter{pages: fixturePages(t)}, Colours: fixtureColours()}, "")
	gift := a.Lines[5]
	if deref(gift.ColourCode) != "35501" || gift.Colour != nil || gift.Line.ProposedItem != nil {
		t.Errorf("line 6 = %+v", gift)
	}
	var raw map[string]any
	rec := propose(t, &Proposer{Source: draft(), Texts: &starter{pages: fixturePages(t)}, Colours: fixtureColours()}, invoiceID, "", &raw)
	line := raw["lines"].([]any)[5].(map[string]any)
	if v, ok := line["colour"]; !ok || v != nil {
		t.Errorf("%s: colour is %v", rec.Body, v)
	}
	if v, ok := line["line"].(map[string]any)["proposed_item"]; !ok || v != nil {
		t.Errorf("proposed_item is %v", v)
	}
}

// TestAColourGivenInTheBodyMakesTheType: a colour the body gives for a code makes its type,
// with the material and subtype from the description's product words and no bambu_fila_id;
// the table is not asked for that code. Its colours are #RRGGBBAA in upper case, as a table
// colour's are.
func TestAColourGivenInTheBodyMakesTheType(t *testing.T) {
	colours := fixtureColours()
	body := `{"colours": {"35501": {"name": "Avocado Green", "rgba": ["6b8e23", "#6B8E2380"]}}}`
	a := proposed(t, &Proposer{Source: draft(), Texts: &starter{pages: fixturePages(t)}, Colours: colours}, body)
	gift := a.Lines[5]
	if gift.Colour == nil || gift.Colour.Name != "Avocado Green" || gift.Colour.FilaType != nil || gift.Line.ProposedItem == nil ||
		!reflect.DeepEqual(gift.Colour.RGBA, []string{"#6B8E23FF", "#6B8E2380"}) {
		t.Fatalf("line 6 = %+v", gift)
	}
	var st map[string]any
	if err := json.Unmarshal(gift.Line.ProposedItem.SpoolType, &st); err != nil {
		t.Fatal(err)
	}
	if st["material_name"] != "PETG" || st["subtype_name"] != "Matte" || st["code"] != "BAMBU-LAB-PETG-MATTE-AVOCADO-GREEN" ||
		st["rgba"] != "#6B8E23FF" || !reflect.DeepEqual(st["extra_colours"], []any{"#6B8E2380"}) {
		t.Errorf("spool_type = %v", st)
	}
	if _, has := st["bambu_fila_id"]; has {
		t.Errorf("a body colour's type has bambu_fila_id: %v", st)
	}
	if colours.looked["35501"] != 0 {
		t.Error("the table was asked for a code the body gives")
	}
	for _, bad := range []string{`{"colours": {"1": {"name": "", "rgba": ["#000000"]}}}`,
		`{"colours": {"1": {"name": "X", "rgba": ["red"]}}}`, `{"colours": {"1": {"name": "X", "rgba": []}}}`, `{"other": 1}`} {
		var p map[string]any
		if rec := propose(t, &Proposer{Source: draft(), Texts: &starter{pages: fixturePages(t)}, Colours: colours}, invoiceID, bad, &p); rec.Code != 422 || p["code"] != "bad_input" {
			t.Errorf("%s: %d %s", bad, rec.Code, rec.Body)
		}
	}
}

// TestAPartLineProposesNoItem: a part's SKU is no filament: no variant, no colour lookup and
// no proposed item, kind stock.
func TestAPartLineProposesNoItem(t *testing.T) {
	colours := fixtureColours()
	pages := []string{string(readFile(t, "../invoiceparse/testdata/bambulab-parts.txt"))}
	a := proposed(t, &Proposer{Source: draft(), Texts: &starter{pages: pages}, Colours: colours}, "")
	var part *Line
	for i := range a.Lines {
		if a.Lines[i].SKU == "SA007" {
			part = &a.Lines[i]
		}
	}
	if part == nil {
		t.Fatalf("no part line in %+v", a.Lines)
	}
	if part.Filament || part.VariantID != nil || part.Colour != nil || part.Line.ProposedItem != nil || part.Line.Kind != "stock" {
		t.Errorf("part = %+v", part)
	}
	if _, asked := colours.looked[""]; asked {
		t.Error("a part was looked up")
	}
}

// TestAGiftLineKeepsItsListPrice: a gift's unit price is its list price, and its subtotal 0.
func TestAGiftLineKeepsItsListPrice(t *testing.T) {
	a := proposed(t, &Proposer{Source: draft(), Texts: &starter{pages: fixturePages(t)}, Colours: fixtureColours()}, "")
	gift := a.Lines[5]
	want := fixtureGolden(t).Lines[5]
	if !gift.Gift || gift.Line.UnitPrice != want.ListPrice || gift.Line.LineSubtotal != "0.00" || want.ListPrice == "0.00" {
		t.Errorf("gift = %+v", gift)
	}
}

// wireVectors is test-fixtures/inventory/invoice-text-wire.json, which the intake worker's
// tests read too.
type wireVectors struct {
	Ask      json.RawMessage `json:"ask"`
	Text     json.RawMessage `json:"text"`
	Failures []struct {
		Type string `json:"type"`
	} `json:"failures"`
	Reasons         map[string]string `json:"reasons"`
	OtherTypeReason string            `json:"other_type_reason"`
}

func readVectors(t *testing.T) wireVectors {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	var v wireVectors
	raw := readFile(t, filepath.Join(filepath.Dir(file), "../../../../../test-fixtures/inventory/invoice-text-wire.json"))
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// TestTheActivitysFailureIsAnUnreadReason: each failure type of the vectors' table answers
// its reason, and a type the table lacks answers unreadable, each with the failure's message.
func TestTheActivitysFailureIsAnUnreadReason(t *testing.T) {
	v := readVectors(t)
	if !reflect.DeepEqual(failureReasons, v.Reasons) || otherReason != v.OtherTypeReason {
		t.Fatalf("the table %v (other %q) is not the vectors' %v (other %q)", failureReasons, otherReason, v.Reasons, v.OtherTypeReason)
	}
	cases := map[string]string{"a_new_type": v.OtherTypeReason}
	for kind, reason := range v.Reasons {
		cases[kind] = reason
	}
	for kind, reason := range cases {
		texts := &starter{err: &libraryrun.Failure{Type: kind, Message: "the read refused " + kind}}
		a := proposed(t, &Proposer{Source: draft(), Texts: texts, Colours: fixtureColours()}, "")
		if a.Outcome != "unread" || deref(a.Reason) != reason || deref(a.Detail) != "the read refused "+kind ||
			a.Header != nil || len(a.Lines) != 0 {
			t.Errorf("%s: %+v", kind, a)
		}
	}
	// Before the read: no file, a file that is not a PDF, a key with no blob row.
	none := draft()
	none.file = nil
	notPDF := draft()
	notPDF.file.MediaType = "image/png"
	noBlob := draft()
	noBlob.sha = ""
	for _, c := range []struct {
		src  *source
		want string
	}{{none, "invoice_file_not_found"}, {notPDF, "not_a_pdf"}, {noBlob, "invoice_file_not_found"}} {
		texts := &starter{pages: fixturePages(t)}
		a := proposed(t, &Proposer{Source: c.src, Texts: texts, Colours: fixtureColours()}, "")
		if a.Outcome != "unread" || deref(a.Reason) != c.want || len(texts.writes) != 0 {
			t.Errorf("%s: %+v, %d reads", c.want, a, len(texts.writes))
		}
	}
	// A text no parser reads.
	a := proposed(t, &Proposer{Source: draft(), Texts: &starter{pages: []string{"a shopping list"}}, Colours: fixtureColours()}, "")
	if a.Outcome != "unread" || deref(a.Reason) != "no_parser" {
		t.Errorf("an unknown layout: %+v", a)
	}
}

// TestTheActivityBodiesMatchTheWireVectors: the read's input is the vectors' ask, the text
// decodes as a result, and every failure type the activity raises has a reason.
func TestTheActivityBodiesMatchTheWireVectors(t *testing.T) {
	v := readVectors(t)
	var ask struct {
		InvoiceID string `json:"invoice_id"`
		SHA256    string `json:"sha256"`
	}
	if err := json.Unmarshal(v.Ask, &ask); err != nil {
		t.Fatal(err)
	}
	ours, err := json.Marshal(textInput(ask.InvoiceID, ask.SHA256))
	if err != nil {
		t.Fatal(err)
	}
	var mine, theirs any
	if json.Unmarshal(ours, &mine) != nil || json.Unmarshal(v.Ask, &theirs) != nil || !reflect.DeepEqual(mine, theirs) {
		t.Errorf("the input %s is not the vectors' %s", ours, v.Ask)
	}
	pages, err := pagesOf(v.Text)
	if err != nil || len(pages) != 2 || !strings.Contains(pages[1], "A06-R0") {
		t.Errorf("the text decodes as %q, %v", pages, err)
	}
	if _, err := pagesOf(json.RawMessage(`{"pages": ["x"], "more": 1}`)); err == nil {
		t.Error("a result with another field decoded")
	}
	for _, f := range v.Failures {
		if _, ok := failureReasons[f.Type]; !ok {
			t.Errorf("the failure type %q has no reason", f.Type)
		}
	}
	if _, ok := failureReasons[libraryrun.TimeoutFailure]; !ok {
		t.Error("a Temporal timeout has no reason")
	}
}

// TestARunThatDidNotAnswerIs503: an error of the starter that is no activity failure (the
// wait's end, a Temporal out of reach) is 503 proposal_pending; a core with no Temporal is
// 503 proposal_not_configured.
func TestARunThatDidNotAnswerIs503(t *testing.T) {
	var p map[string]any
	rec := propose(t, &Proposer{Source: draft(), Texts: &starter{err: context.DeadlineExceeded}, Colours: fixtureColours()}, invoiceID, "", &p)
	if rec.Code != 503 || p["code"] != "proposal_pending" {
		t.Errorf("%d %s", rec.Code, rec.Body)
	}
	rec = propose(t, &Proposer{Source: draft(), Colours: fixtureColours()}, invoiceID, "", &p)
	if rec.Code != 503 || p["code"] != "proposal_not_configured" {
		t.Errorf("no Temporal: %d %s", rec.Code, rec.Body)
	}
	// A missing colour table is 503 colour_table_missing.
	rec = propose(t, &Proposer{Source: draft(), Texts: &starter{pages: fixturePages(t)}, Colours: &table{err: errColourTableMissing}}, invoiceID, "", &p)
	if rec.Code != 503 || p["code"] != "colour_table_missing" {
		t.Errorf("no colour table: %d %s", rec.Code, rec.Body)
	}
	// Another lookup failure is a 500.
	rec = propose(t, &Proposer{Source: draft(), Texts: &starter{pages: fixturePages(t)}, Colours: &table{err: errors.New("boom")}}, invoiceID, "", &p)
	if rec.Code != 500 {
		t.Errorf("a failed lookup: %d %s", rec.Code, rec.Body)
	}
}

// TestAConfirmedInvoiceIs409: a confirmed invoice is 409 invoice_confirmed (the code
// routes/problems.go Codes gives it, Ruling T4-3) and reads no text; an
// invoice that does not exist is 404 invoice_not_found.
func TestAConfirmedInvoiceIs409(t *testing.T) {
	src, texts := draft(), &starter{pages: fixturePages(t)}
	src.status = "confirmed"
	var p map[string]any
	rec := propose(t, &Proposer{Source: src, Texts: texts, Colours: fixtureColours()}, invoiceID, "", &p)
	if rec.Code != 409 || p["code"] != "invoice_confirmed" || len(texts.writes) != 0 {
		t.Errorf("%d %s, %d reads", rec.Code, rec.Body, len(texts.writes))
	}
	for _, id := range []string{"ab740000-0000-4000-8000-000000000002", "not-a-uuid"} {
		rec = propose(t, &Proposer{Source: draft(), Texts: texts, Colours: fixtureColours()}, id, "", &p)
		if rec.Code != 404 || p["code"] != "invoice_not_found" {
			t.Errorf("%s: %d %s", id, rec.Code, rec.Body)
		}
	}
}

// TestTheColourLookupAsksPythonsRoute: UpstreamColours asks GET colourCodesPath?code= with
// the request's own credentials: 200 is the entry, 404 none, 503 a missing table.
func TestTheColourLookupAsksPythonsRoute(t *testing.T) {
	var asked *http.Request
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = r
		switch r.URL.Query().Get("code") {
		case "13205":
			w.Write([]byte(`{"code": "13205", "name": "Candy Red", "rgba": ["#D02727FF"], "fila_type": "PLA Silk", "fila_id": "GFA06"}`))
		case "99999":
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/inventory/invoices/x/proposal", strings.NewReader("{}"))
	req.Header.Set("Cookie", "session=s")
	req.Header.Set("Idempotency-Key", "k")
	lookup := UpstreamColours{Upstream: upstream}
	c, err := lookup.Colour(req, "13205")
	if err != nil || c == nil || c.Name != "Candy Red" || deref(c.FilaType) != "PLA Silk" || deref(c.FilaID) != "GFA06" {
		t.Fatalf("%+v %v", c, err)
	}
	if asked.Method != http.MethodGet || asked.URL.Path != colourCodesPath || asked.Header.Get("Cookie") != "session=s" ||
		asked.Header.Get("Idempotency-Key") != "" {
		t.Errorf("asked %s %s %v", asked.Method, asked.URL, asked.Header)
	}
	if c, err := lookup.Colour(req, "00000"); c != nil || err != nil {
		t.Errorf("an unknown code: %+v %v", c, err)
	}
	if _, err := lookup.Colour(req, "99999"); !errors.Is(err, errColourTableMissing) {
		t.Errorf("no table: %v", err)
	}
}

// TestNoFilamentSpoolKindProposesNoItem: when no live kind has the special type
// filament_spool, a filament line with a colour keeps its colour and proposes no item.
func TestNoFilamentSpoolKindProposesNoItem(t *testing.T) {
	src := draft()
	src.kind = ""
	a := proposed(t, &Proposer{Source: src, Texts: &starter{pages: fixturePages(t)}, Colours: fixtureColours()}, "")
	red := a.Lines[2]
	if red.Colour == nil || red.Colour.Name != "Candy Red" || red.Line.ProposedItem != nil {
		t.Errorf("line 3 = %+v", red)
	}
	if src.kindReads != 1 {
		t.Errorf("the kind was read %d times", src.kindReads)
	}
}
