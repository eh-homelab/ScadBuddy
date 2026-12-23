package find

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

func TestMain(m *testing.M) { testdb.Main(m) }

const (
	ean    = "6975337032946"
	gtin14 = "06975337032946"
)

// shop is a database with things to find.
type shop struct {
	t    *testing.T
	pool *pgxpool.Pool
}

func newShop(t *testing.T) *shop { return &shop{t: t, pool: testdb.New(t)} }

func (s *shop) one(sql string, args ...any) string {
	s.t.Helper()
	var out string
	if err := s.pool.QueryRow(context.Background(), sql, args...).Scan(&out); err != nil {
		s.t.Fatal(err)
	}
	return out
}

func (s *shop) exec(sql string, args ...any) {
	s.t.Helper()
	if _, err := s.pool.Exec(context.Background(), sql, args...); err != nil {
		s.t.Fatal(err)
	}
}

// spoolType is a new PLA type's id.
func (s *shop) spoolType(code, colour string) string {
	s.t.Helper()
	return s.one(`INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)
		SELECT $1, id, '#64748BFF', 1000, $2 FROM filament_materials WHERE name = 'PLA' RETURNING id::text`, code, colour)
}

// spool is a new spool of a type: its id and code.
func (s *shop) spool(typeID string) (id, code string) {
	s.t.Helper()
	id = s.one(`INSERT INTO filament_spools (material_id, type_id)
		SELECT material_id, id FROM filament_spool_types WHERE id = $1::uuid RETURNING id::text`, typeID)
	return id, s.one(`SELECT 'S-' || number FROM filament_spools WHERE id = $1::uuid`, id)
}

func (s *shop) property(kind, ref, key, value string) {
	s.t.Helper()
	s.exec(`WITH e AS (INSERT INTO entities (kind, ref) VALUES ($1, $2)
		ON CONFLICT (kind, ref) DO UPDATE SET ref = excluded.ref RETURNING id)
		INSERT INTO entity_properties (entity_id, key, value, updated_by)
		SELECT id, $3, $4::jsonb, '{"kind": "browser"}' FROM e`, kind, ref, key, value)
}

func (s *shop) find(req Request) Reply {
	s.t.Helper()
	reply, err := Runner{Pool: s.pool}.Find(s.t.Context(), req)
	if err != nil {
		s.t.Fatal(err)
	}
	return reply
}

// forKinds is a scan field's request: its kinds and the codes read.
func forKinds(kinds []any, texts ...string) Request {
	req := Request{Definition: TaskScan, Overrides: map[string]map[string]any{"filter": {"kinds": kinds}}}
	for _, text := range texts {
		req.Codes = append(req.Codes, Code{Format: "ean_13", Text: text})
	}
	return req
}

func reason(t *testing.T, err error) string {
	t.Helper()
	var p *httpx.Problem
	if !errors.As(err, &p) {
		t.Fatalf("no problem: %v", err)
	}
	for _, f := range p.Extensions {
		if f.Key == "reason" {
			return fmt.Sprint(f.Value)
		}
	}
	return ""
}

func refs(hits []Hit) string {
	out := []string{}
	for _, h := range hits {
		out = append(out, h.Code)
	}
	return strings.Join(out, " ")
}

// The owner's report (2026-11-29): an EAN on a spool type finds that type's spools.
func TestAnEANFindsTheTypesSpools(t *testing.T) {
	s := newShop(t)
	typeID := s.spoolType("10101", "Blue Gray")
	s.property("spool_type", typeID, "gtin", `["`+gtin14+`"]`)
	_, first := s.spool(typeID)
	_, second := s.spool(typeID)
	got := s.find(forKinds(strs("spool"), ean))
	expect(t, len(got.Groups), 1)
	expect(t, got.Groups[0].Code.Text, ean)
	expect(t, len(got.Groups[0].Sections), 1)
	sec := got.Groups[0].Sections[0]
	expect(t, sec.Kind, "spool")
	expect(t, sec.Count, 2)
	expect(t, refs(sec.Hits), second+" "+first)
	hit := sec.Hits[0]
	expect(t, hit.Strength, ExactField)
	expect(t, hit.Match.Field, "gtin")
	expect(t, hit.Match.Label, "type GTIN")
	expect(t, hit.Match.Value, gtin14)
	expect(t, hit.Match.Spans[0], [2]int{1, 14})
	expect(t, hit.Fits, true)
	expect(t, *hit.Swatch, "#64748BFF")
	if got.Accept != nil {
		t.Fatal("one of two spools answered")
	}
}

// The only spool of the type answers; an archived one is listed after it and does not block it.
func TestTheOnlyLiveSpoolOfATypeAnswers(t *testing.T) {
	s := newShop(t)
	typeID := s.spoolType("10101", "Blue Gray")
	s.property("spool_type", typeID, "gtin", `["`+ean+`"]`)
	live, code := s.spool(typeID)
	old, oldCode := s.spool(typeID)
	s.exec(`UPDATE filament_spools SET archived_at = now() WHERE id = $1::uuid`, old)
	got := s.find(forKinds(strs("spool"), ean))
	expect(t, refs(got.Groups[0].Sections[0].Hits), code+" "+oldCode)
	expect(t, got.Groups[0].Sections[0].Hits[1].Archived, true)
	expect(t, got.Accept.Ref, "spool:"+live)
	s.exec(`UPDATE filament_spools SET archived_at = now() WHERE id = $1::uuid`, live)
	if got := s.find(forKinds(strs("spool"), ean)); got.Accept != nil {
		t.Fatal("an archived spool answered")
	}
}

// A type with no spool is shown, so the person sees what the code is; it is no answer.
func TestATypeWithNoSpoolIsShownFolded(t *testing.T) {
	s := newShop(t)
	typeID := s.spoolType("10101", "Blue Gray")
	s.property("spool_type", typeID, "gtin", `["`+ean+`"]`)
	got := s.find(forKinds(strs("spool"), ean))
	sec := got.Groups[0].Sections[0]
	expect(t, sec.Kind, "spool_type")
	expect(t, sec.Folded, true)
	expect(t, sec.Hits[0].Fits, false)
	expect(t, sec.Hits[0].Match.Label, "GTIN")
	if len(got.Groups[0].Sections) != 1 || got.Accept != nil {
		t.Fatalf("%+v", got)
	}
}

func TestALabelsCodeAnswersAndOneThatNamesNothingIsNotSearched(t *testing.T) {
	s := newShop(t)
	id, code := s.spool(s.spoolType("10101", "S-999 Gray"))
	got := s.find(forKinds(strs("spool"), code))
	expect(t, got.Accept.Ref, "spool:"+id)
	expect(t, got.Groups[0].Sections[0].Hits[0].Strength, ExactCode)
	none := s.find(forKinds(strs("spool"), "S-999"))
	expect(t, len(none.Groups), 1)
	expect(t, len(none.Groups[0].Sections), 0)
}

func TestEachCodeHasItsGroupOnce(t *testing.T) {
	s := newShop(t)
	typeID := s.spoolType("10101", "Blue Gray")
	s.property("spool_type", typeID, "gtin", `["`+gtin14+`"]`)
	_, code := s.spool(typeID)
	s.spool(typeID)
	expect(t, len(s.find(forKinds(strs("spool"), code, " "+code)).Groups), 1)
	got := s.find(forKinds(strs("spool"), code, ean, "bad\x00code", ""))
	expect(t, len(got.Groups), 2)
	if got.Accept != nil {
		t.Fatal("one of two spools answered")
	}
}

// codes.Resolve answers none where two things share a value; the finder lists both.
func TestTwoThingsWithOneValueAreBothFound(t *testing.T) {
	s := newShop(t)
	typeID := s.spoolType("10101", "Blue Gray")
	for range 2 {
		id, _ := s.spool(typeID)
		s.property("spool", id, "lot_number", `"LOT 123"`)
	}
	sec := s.find(forKinds(strs("spool"), "lot 123")).Groups[0].Sections[0]
	expect(t, sec.Count, 2)
	expect(t, sec.Hits[0].Strength, ExactField)
	expect(t, sec.Hits[0].Match.Label, "lot number")
}

func TestTypedTextSaysWhyItMatched(t *testing.T) {
	s := newShop(t)
	_, code := s.spool(s.spoolType("10101", "Blue Gray"))
	pick := func(q string) Reply {
		return s.find(Request{Definition: Pick, Query: q, Overrides: map[string]map[string]any{"filter": {"kinds": strs("spool")}}})
	}
	for q, want := range map[string]struct {
		strength Strength
		span     [2]int
	}{
		"gray":      {Text, [2]int{5, 9}},
		"BLUE":      {Prefix, [2]int{0, 4}},
		"blue gray": {ExactField, [2]int{0, 9}},
	} {
		got := pick(q)
		if got.Groups[0].Code != nil || len(got.Groups[0].Sections) != 1 {
			t.Fatalf("%q: %+v", q, got)
		}
		hit := got.Groups[0].Sections[0].Hits[0]
		expect(t, hit.Code, code)
		expect(t, hit.Strength, want.strength)
		expect(t, hit.Match.Label, "colour")
		expect(t, hit.Match.Spans[0], want.span)
		if got.Accept != nil {
			t.Fatal("a picker answered by itself")
		}
	}
	// Words of several columns match the whole name; a LIKE wildcard is a plain character.
	expect(t, pick("pla blue").Groups[0].Sections[0].Hits[0].Match.Field, "name")
	expect(t, len(pick("%%%").Groups[0].Sections), 0)
	// Too short to search for: it would find nearly every spool.
	expect(t, len(pick("gr").Groups[0].Sections), 0)
}

func TestAnItemsPropertyHasItsParentKindsLabel(t *testing.T) {
	s := newShop(t)
	s.exec(`INSERT INTO item_kinds (id, name, tracking, attribute_schema) VALUES ('ftop', 'Top', 'lot',
		'{"type": "object", "properties": {"sku": {"type": "string", "title": "SKU"}}}')`)
	s.exec(`INSERT INTO item_kinds (id, name, tracking, parent_id) VALUES ('fsub', 'Sub', 'lot', 'ftop')`)
	id := s.one(`INSERT INTO items (kind_id, name) VALUES ('fsub', 'Magnet 6x3') RETURNING id::text`)
	s.property("item", id, "sku", `"MAG-63-N52"`)
	got := s.find(forKinds(strs("item"), "mag-63-n52"))
	expect(t, got.Accept.Ref, "item:"+id)
	expect(t, got.Groups[0].Sections[0].Hits[0].Match.Label, "SKU")
	expect(t, got.Groups[0].Sections[0].Hits[0].Title, "Magnet 6x3")
}

// An item kind's id is a text, not a uuid. An archived one is listed after the live ones.
func TestItemKindsAreFoundByTheirTextIds(t *testing.T) {
	s := newShop(t)
	s.exec(`INSERT INTO item_kinds (id, name, tracking, archived_at) VALUES
		('zinc_old', 'Zinc bolts, old', 'lot', now()), ('zinc_new', 'Zinc bolts', 'lot', NULL)`)
	req := Request{Definition: Pick, Query: "zinc", Overrides: map[string]map[string]any{"filter": {"kinds": strs("item_kind")}}}
	hits := s.find(req).Groups[0].Sections[0].Hits
	expect(t, len(hits), 2)
	expect(t, hits[0].Ref, "item_kind:zinc_new")
	expect(t, hits[1].Archived, true)
	// A query that Postgres cannot hold finds nothing, with no empty group.
	req.Query = "zi\x00nc"
	expect(t, len(s.find(req).Groups), 0)
}

// A type's own item has the type's id (#9006): it counts once, as the type.
func TestATypesOwnItemCountsOnce(t *testing.T) {
	s := newShop(t)
	s.spoolType("10101", "Blue Gray")
	kinds := []string{}
	for _, sec := range s.find(Request{Definition: Pick, Query: "blue gray"}).Groups[0].Sections {
		kinds = append(kinds, sec.Kind)
	}
	expect(t, strings.Join(kinds, " "), "spool_type")
}

func TestALoadTaskListsTheOldestPurchaseFirst(t *testing.T) {
	s := newShop(t)
	typeID := s.spoolType("10101", "Blue Gray")
	s.property("spool_type", typeID, "gtin", `["`+ean+`"]`)
	first, old := s.spool(typeID)
	_, young := s.spool(typeID)
	s.exec(`UPDATE stock_units SET received_at = now() - interval '90 days'
		WHERE id = (SELECT unit_id FROM filament_spools WHERE id = $1::uuid)`, first)
	req := Request{Definition: LoadSpool, Codes: []Code{{Format: "ean_13", Text: ean}}}
	sec := s.find(req).Groups[0].Sections[0]
	expect(t, sec.Sort.Current, SortOldestPurchase)
	expect(t, refs(sec.Hits), old+" "+young)
	req.Sort = map[string]string{"spool": SortNewestPurchase}
	expect(t, refs(s.find(req).Groups[0].Sections[0].Hits), young+" "+old)
}

func TestASpoolInASlotSaysSoAndComesFirst(t *testing.T) {
	s := newShop(t)
	typeID := s.spoolType("10101", "Blue Gray")
	loaded, code := s.spool(typeID)
	_, other := s.spool(typeID)
	printer := s.one(`INSERT INTO printers (id, serial, name) VALUES (gen_random_uuid(), 'F1', 'H2C') RETURNING id::text`)
	place := s.one(`INSERT INTO filament_locations (name, kind_id, printer_id, ams_id, tray_id)
		SELECT 'H2C AMS-B slot 2', id, $1::uuid, 1, 1 FROM filament_location_kinds ORDER BY ams DESC LIMIT 1
		RETURNING id::text`, printer)
	s.exec(`UPDATE filament_spools SET location_id = $2::uuid WHERE id = $1::uuid`, loaded, place)
	hits := s.find(Request{Definition: Pick, Overrides: map[string]map[string]any{"filter": {"kinds": strs("spool")}}}).
		Groups[0].Sections[0].Hits
	expect(t, refs(hits), code+" "+other)
	expect(t, hits[0].Badges[0].Text, "In AMS-B slot 2 now")
}

// An empty query lists the asked kind, a page at a time. A read that holds no code never lists.
func TestAnEmptyQueryListsByPage(t *testing.T) {
	s := newShop(t)
	typeID := s.spoolType("10101", "Blue Gray")
	for range pageMax + 1 {
		s.spool(typeID)
	}
	req := Request{Definition: Pick, Overrides: map[string]map[string]any{"filter": {"kinds": strs("spool")}}}
	first := s.find(req)
	expect(t, first.Groups[0].Sections[0].Count, pageMax+1)
	expect(t, len(first.Groups[0].Sections[0].Hits), pageMax)
	req.Cursor = first.Cursor
	last := s.find(req)
	expect(t, len(last.Groups[0].Sections[0].Hits), 1)
	if last.Cursor != nil {
		t.Fatal("a cursor after the last page")
	}
	blank := Runner{Pool: s.pool, Photo: func(context.Context, string) ([]CodeRef, error) { return nil, nil }}
	got, err := blank.Find(t.Context(), Request{Definition: TaskScan, Reads: []Read{{Kind: scanImage, Blob: "scan_image-1"}}})
	if err != nil || len(got.Groups) != 0 {
		t.Fatalf("a photo with no code: %+v %v", got, err)
	}
}

// Where the server read a photo, its codes count and the client's own decode does not.
func TestTheServersDecodeWins(t *testing.T) {
	s := newShop(t)
	_, code := s.spool(s.spoolType("10101", "Blue Gray"))
	r := Runner{Pool: s.pool, Photo: func(context.Context, string) ([]CodeRef, error) {
		return []CodeRef{{Format: "qr_code", Text: code}}, nil
	}}
	got, err := r.Find(t.Context(), Request{Definition: TaskScan, Reads: []Read{{Kind: scanImage, Blob: "scan_image-1"}},
		Codes: []Code{{Text: "S-7777", Local: true}}})
	if err != nil {
		t.Fatal(err)
	}
	expect(t, len(got.Groups), 1)
	expect(t, got.Groups[0].Code.Text, code)
}

func TestARequestThatCannotRunIsRefused(t *testing.T) {
	r := Runner{Pool: testdb.New(t)}
	bad := "?"
	for want, req := range map[string]Request{
		"definition_unknown": {Definition: "nope"},
		"override_invalid":   {Definition: Pick, Overrides: map[string]map[string]any{"rank": {"loud": true}}},
		"step_refused":       {Definition: Pick, Codes: []Code{{Text: "S-1"}}},
		"image_not_found":    {Definition: TaskScan, Reads: []Read{{Kind: "tag_dump", Blob: "x"}}},
		"scan_unavailable":   {Definition: TaskScan, Reads: []Read{{Kind: scanImage, Blob: "x"}}},
		"sort_invalid":       {Definition: Pick, Sort: map[string]string{"spool": "loudest"}},
		"group_invalid":      {Definition: Pick, Group: "shape"},
		"cursor_invalid":     {Definition: Pick, Cursor: &bad},
		"too_many_codes":     {Definition: TaskScan, Codes: make([]Code, CodesMax+1)},
	} {
		_, err := r.Find(t.Context(), req)
		expect(t, reason(t, err), want)
	}
}

// Each step has one span with the definition, the handler and the hits; none holds a code's text.
func TestEachStepWritesASpanWithoutCodeText(t *testing.T) {
	s := newShop(t)
	typeID := s.spoolType("10101", "Blue Gray")
	s.property("spool_type", typeID, "gtin", `["`+gtin14+`"]`)
	s.spool(typeID)
	exp := tracetest.NewInMemoryExporter()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exp))
	t.Cleanup(func() { _ = tp.Shutdown(t.Context()) })
	ctx, span := tp.Tracer("test").Start(t.Context(), "request")
	if _, err := (Runner{Pool: s.pool}).Find(ctx, forKinds(strs("spool"), ean)); err != nil {
		t.Fatal(err)
	}
	span.End()
	seen := map[string]int{}
	for _, sp := range exp.GetSpans() {
		if !strings.HasPrefix(sp.Name, "find.") {
			continue
		}
		seen[sp.Name]++
		attrs := map[string]string{}
		for _, kv := range sp.Attributes {
			attrs[string(kv.Key)] = kv.Value.Emit()
			if strings.Contains(kv.Value.Emit(), ean) {
				t.Errorf("%s holds the code's text in %s", sp.Name, kv.Key)
			}
		}
		if attrs["scadbuddy.find.definition"] != TaskScan || attrs["scadbuddy.find.handler"] == "" || attrs["scadbuddy.find.hits"] == "" {
			t.Errorf("%s: %v", sp.Name, attrs)
		}
	}
	for _, step := range StepOrder {
		expect(t, seen["find."+string(step)], 1)
	}
}

func TestTheRouteAnswersAPersonAndRefusesABadBody(t *testing.T) {
	s := newShop(t)
	s.spool(s.spoolType("10101", "Blue Gray"))
	gate := auth.NewGate(&auth.Resolver{Pool: s.pool}, auth.Observe, nil)
	mux := http.NewServeMux()
	for _, p := range (Runner{Pool: s.pool}).Public() {
		mux.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
	}
	h := (&telemetry.Telemetry{}).Server(mux)
	post := func(body string) (int, map[string]any) {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.Header.Set(auth.RequestHeader, "1")
		r.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(w, r)
		var out map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return w.Code, out
	}
	status, body := post(`{"definition":"pick","query":"blue"}`)
	expect(t, status, 200)
	group := body["groups"].([]any)[0].(map[string]any)
	if group["code"] != nil || len(group["sections"].([]any)) == 0 {
		t.Fatalf("%v", body)
	}
	for _, bad := range []string{``, `[]`, `{}`, `{"definition":"pick","nope":1}`, `{"definition":"pick"}{}`} {
		if status, _ := post(bad); status != 422 {
			t.Errorf("%s: %d", bad, status)
		}
	}
	status, body = post(`{"definition":"nope"}`)
	expect(t, status, 422)
	expect(t, body["reason"], any("definition_unknown"))
}

func TestABadgeUsesTheRunnersClock(t *testing.T) {
	s := newShop(t)
	id, _ := s.spool(s.spoolType("10101", "Blue Gray"))
	s.exec(`UPDATE filament_spools SET last_used_at = $2 WHERE id = $1::uuid`, id, noon.Add(-50*time.Hour))
	got, err := Runner{Pool: s.pool, Now: func() time.Time { return noon }}.Find(t.Context(), Request{Definition: Pick, Query: "blue"})
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got.Groups[0].Sections[0].Hits[0].Badges[0].Text, "Used 2 days ago")
}
