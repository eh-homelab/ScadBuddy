package receiving

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/tagreads"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// The area over Postgres (#8778): the scan's start, its consumer and its view, through the
// devices routes a phone posts to and the area's own routes. Review Focus 1 and 2 by name.

func TestMain(m *testing.M) { testdb.Main(m) }

// memBlobs is the blob store in memory, keeping each blob's kind as the store's index does.
type memBlobs struct {
	mu      sync.Mutex
	objects map[string][]byte
	kinds   map[string]string
}

func (m *memBlobs) Put(_ context.Context, kind, _ string, body []byte) (blobstore.Committed, error) {
	sum := sha256.Sum256(body)
	sha := hex.EncodeToString(sum[:])
	key := kind + "-" + sha
	m.mu.Lock()
	m.objects[key], m.kinds[key] = append([]byte(nil), body...), kind
	m.mu.Unlock()
	return blobstore.Committed{Key: key, SHA256: sha, Size: int64(len(body))}, nil
}

func (m *memBlobs) OpenKey(_ context.Context, key string) (io.ReadCloser, blobstore.Ref, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	body, ok := m.objects[key]
	if !ok {
		return nil, blobstore.Ref{}, blobstore.ErrBlobNotFound
	}
	return io.NopCloser(bytes.NewReader(body)), blobstore.Ref{Kind: m.kinds[key], Size: int64(len(body))}, nil
}

type harness struct {
	t    *testing.T
	pool *pgxpool.Pool
	url  string
	dev  *devices.Store
	// people is each session cookie's principal (person), and agent the agent service's
	// credential (runner), which startScan uses for a run's start.
	people map[string]string
	agent  string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	return newHarnessOn(t, testdb.New(t))
}

// newHarnessOn serves the devices routes, with the area as their stream consumer, and the
// area's routes, over pool.
func newHarnessOn(t *testing.T, pool *pgxpool.Pool) *harness {
	t.Helper()
	blobs := &memBlobs{objects: map[string][]byte{}, kinds: map[string]string{}}
	dev := devices.New(pool, testKeys(t), blobs, nil)
	dev.Poll = 20 * time.Millisecond
	dev.After = func(time.Duration, func()) {}
	scans := &Store{Pool: pool, Devices: dev, Poll: 20 * time.Millisecond,
		Reads: &tagreads.Reads{Pool: pool, Blobs: blobs, Devices: dev}}
	dev.Stream = scans
	gate := auth.NewGate(&auth.Resolver{Pool: pool}, auth.Observe, nil)
	mux := http.NewServeMux()
	for _, p := range append(dev.Public(), scans.Public()...) {
		mux.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
	}
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return &harness{t: t, pool: pool, url: server.URL, dev: dev, people: map[string]string{}}
}

func testKeys(t *testing.T) *seal.Keys {
	t.Helper()
	path := t.TempDir() + "/kek"
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	if err := os.WriteFile(path, []byte(base64.StdEncoding.EncodeToString(key)), 0o600); err != nil {
		t.Fatal(err)
	}
	keys, err := seal.LoadKeys(func(name string) string {
		if name == seal.Variable {
			return path
		}
		return ""
	})
	if err != nil || keys == nil {
		t.Fatalf("no KEK: %v", err)
	}
	return keys
}

func (h *harness) sql(query string, args ...any) string {
	h.t.Helper()
	var out string
	if err := h.pool.QueryRow(context.Background(), query, args...).Scan(&out); err != nil {
		h.t.Fatalf("%s: %v", query, err)
	}
	return out
}

func (h *harness) count(query string, args ...any) int {
	h.t.Helper()
	var n int
	if err := h.pool.QueryRow(context.Background(), query, args...).Scan(&n); err != nil {
		h.t.Fatalf("%s: %v", query, err)
	}
	return n
}

// person is a signed-in person's session cookie.
func (h *harness) person(principal string) string {
	h.t.Helper()
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	token := base64.RawURLEncoding.EncodeToString(b)
	h.sql(`INSERT INTO auth_sessions (id_hash, principal, issuer, subject, kind, created_at, last_seen_at,
		idle_expires_at, absolute_expires_at) VALUES (sha256($1::bytea), $2, 'i', $2, 'login', now(), now(),
		now() + interval '1 day', now() + interval '2 days') RETURNING principal`, []byte(token), principal)
	cookie := "__Host-scadbuddy_session=" + token
	h.people[cookie] = principal
	return cookie
}

// runner is the agent service's credential, which a flow run's start sends (plan Ruling F-3).
func (h *harness) runner() string {
	h.t.Helper()
	if h.agent == "" {
		h.agent = h.service("agent", "api")
	}
	return h.agent
}

type answer struct {
	status int
	body   map[string]any
	raw    string
}

func (h *harness) do(method, path, who, body string) answer {
	h.t.Helper()
	out, err := h.try(method, path, who, body)
	if err != nil {
		h.t.Fatal(err)
	}
	return out
}

// try is do for a goroutine: testing forbids Fatal off the test goroutine, so it returns the error.
func (h *harness) try(method, path, who, body string) (answer, error) {
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, h.url+path, reader)
	if err != nil {
		return answer{}, err
	}
	req.Header.Set(auth.RequestHeader, "1")
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	switch {
	case strings.HasPrefix(who, "__Host-"):
		req.Header.Set("Cookie", who)
	case who != "":
		req.Header.Set("Authorization", "Bearer "+who)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return answer{}, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	out := answer{status: res.StatusCode, raw: string(raw)}
	_ = json.Unmarshal(raw, &out.body)
	return out, nil
}

func expect[T comparable](t *testing.T, got, want T) {
	t.Helper()
	if got != want {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func expectStatus(t *testing.T, a answer, want int) {
	t.Helper()
	if a.status != want {
		t.Fatalf("status %d, want %d: %s", a.status, want, a.raw)
	}
}

// paired is a device paired to a person: its id and token.
type paired struct{ id, token string }

func (h *harness) pair(who string) paired {
	h.t.Helper()
	got := h.do("POST", "/api/v1/devices/pairings", who, "")
	expectStatus(h.t, got, 200)
	codeURL := got.body["code_url"].(string)
	claimed := h.do("POST", codeURL[strings.Index(codeURL, "/api/"):], "",
		`{"name":"Pixel","model":"Pixel 9","app_version":"1.4.0","capabilities":["nfc.read","nfc.write","code.scan","camera.capture"]}`)
	expectStatus(h.t, claimed, 200)
	// The claim puts the app in front, so the device is callable.
	return paired{id: claimed.body["device_id"].(string), token: claimed.body["token"].(string)}
}

// invoice is a supplier's invoice of the SKUs, one line each at position i+1 (positions count
// from 1, as store/invoice_lines.go writeLines writes them), quantity 1 each
// unless quantities says otherwise; status draft with the import claim run, or confirmed.
func (h *harness) invoice(status, run string, skus ...string) string {
	h.t.Helper()
	var claim any
	if run != "" {
		claim = run
	}
	id := h.sql(`WITH s AS (INSERT INTO suppliers (name) VALUES ('Shop ' || gen_random_uuid()) RETURNING id)
		INSERT INTO invoices (supplier_id, invoice_date, currency, subtotal, total, status, import_run_id, number)
		SELECT id, '2026-12-01', 'USD', 10, 10, $1, $2, 'INV-1' FROM s RETURNING id::text`, status, claim)
	for i, sku := range skus {
		h.sql(`INSERT INTO invoice_lines (invoice_id, position, description, sku, quantity, unit_price, line_subtotal,
			line_tax, line_total, allocated_cost) VALUES ($1::uuid, $2, 'Filament', $3, 1, 10, 10, 0, 10, 10)
			RETURNING id::text`, id, i+1, sku)
	}
	return id
}

const (
	pla    = "A00-N0-1.75-1000-SPL"
	run    = "0b7f6a4e-5d3c-4b2a-9e1f-123456789abc"
	other  = "1b7f6a4e-5d3c-4b2a-9e1f-123456789abc"
	trayA  = "0000000000000000000000000000AAAA"
	trayB  = "0000000000000000000000000000BEEF"
	single = "/api/v1/inventory/receive-scans/"
)

// startScan starts a scan of the invoice on the device and answers its body: by the run, as the
// agent service for the person who (runner, plan Ruling F-3), else as who.
func (h *harness) startScan(who, invoice string, d paired, runID string) answer {
	h.t.Helper()
	if runID != "" {
		return h.startFor(h.runner(), h.people[who], invoice, d, runID)
	}
	return h.do("POST", "/api/v1/inventory/invoices/"+invoice+"/receive-scans", who, `{"device_id":"`+d.id+`"}`)
}

func (h *harness) mustStart(who, invoice string, d paired, runID string) (scan, call string) {
	h.t.Helper()
	got := h.startScan(who, invoice, d, runID)
	expectStatus(h.t, got, 201)
	return got.body["scan_id"].(string), got.body["call_id"].(string)
}

// dumpOf is the owner's phone dump as a tag of uid (8 hex digits) with the tray UID and the
// variant, without the blocks drop names.
func dumpOf(t *testing.T, uid, tray, variant string, drop ...int) string {
	t.Helper()
	raw, err := os.ReadFile("../bambutag/testdata/dc999be3.txt")
	if err != nil {
		t.Fatal(err)
	}
	type block struct {
		Index   int    `json:"index"`
		DataHex string `json:"data_hex"`
	}
	d := struct {
		UID     string            `json:"uid"`
		Tech    string            `json:"tech"`
		Blocks  []block           `json:"blocks"`
		Records []json.RawMessage `json:"records"`
	}{UID: uid, Tech: "mifare_classic", Blocks: []block{}, Records: []json.RawMessage{}}
	for _, pair := range strings.Fields(string(raw)) {
		index, data, _ := strings.Cut(pair, ":")
		i, _ := strconv.Atoi(index)
		if slices.Contains(drop, i) {
			continue
		}
		switch i {
		case 0:
			data = strings.ToLower(uid) + data[8:]
		case 1:
			v := make([]byte, 8)
			copy(v, variant)
			data = hex.EncodeToString(v) + data[16:]
		case 9:
			data = strings.ToLower(tray)
		}
		d.Blocks = append(d.Blocks, block{Index: i, DataHex: data})
	}
	out, _ := json.Marshal(d)
	return string(out)
}

// tap uploads the dump for the stream call and posts its read to call-read.
func (h *harness) tap(d paired, call, uid, dump string) answer {
	h.t.Helper()
	up := h.do("POST", "/api/v1/devices/uploads?call="+call+"&kind=tag_dump", d.token, dump)
	expectStatus(h.t, up, 200)
	return h.post(d, call, up.body["key"].(string), uid)
}

func (h *harness) post(d paired, call, key, uid string) answer {
	h.t.Helper()
	out, err := h.tryPost(d, call, key, uid)
	if err != nil {
		h.t.Fatal(err)
	}
	return out
}

// tryPost is post for a goroutine; see try.
func (h *harness) tryPost(d paired, call, key, uid string) (answer, error) {
	return h.try("POST", "/api/v1/devices/call-read?call="+call, d.token,
		`{"read":{"blob_key":"`+key+`","uid":"`+uid+`","tech":"mifare_classic","complete":true,"missing_blocks":[]}}`)
}

func say(a answer) string {
	s, _ := a.body["say"].(map[string]any)
	text, _ := s["text"].(string)
	return text
}

// done ends the stream call from the phone.
func (h *harness) done(d paired, call string) {
	h.t.Helper()
	got := h.do("POST", "/api/v1/devices/calls/"+call+"/result", d.token, `{"outcome":"done","result":{"reads":0}}`)
	expectStatus(h.t, got, 200)
}

func (h *harness) scan(who, id string) answer {
	h.t.Helper()
	got := h.do("GET", single+id, who, "")
	expectStatus(h.t, got, 200)
	return got
}

func reads(a answer) []map[string]any {
	var out []map[string]any
	for _, r := range a.body["reads"].([]any) {
		out = append(out, r.(map[string]any))
	}
	return out
}

func TestAScanStartsAStreamCallOnTheStartersDevice(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla, "FAT003")
	got := h.startScan(me, inv, d, run)
	expectStatus(t, got, 201)
	expect(t, got.body["mode"], any("draft"))
	expect(t, got.body["expected"], any(float64(1)))
	call := got.body["call_id"].(string)
	expect(t, h.sql(`SELECT method || ' ' || caller_kind || ' ' || caller || ' ' || timeout_s || ' ' || (args ->> 'title')
		|| ' ' || (args ->> 'stream') FROM device_calls WHERE id = $1::uuid`, call),
		"nfc.read flow user:i#me 1800 Receive invoice INV-1 true")
	expect(t, h.sql(`SELECT call_id::text FROM receive_scans WHERE id = $1::uuid`, got.body["scan_id"]), call)
	// Another person's device is refused as the devices route refuses it, with the area's code.
	bob := h.person("user:i#bob")
	theirs := h.pair(bob)
	theirsInv := h.invoice("draft", other, pla)
	refused := h.startScan(me, theirsInv, theirs, other)
	expectStatus(t, refused, 403)
	expect(t, refused.body["reason"], any("not_your_device"))
	expect(t, refused.body["code"], any("not_your_device"))
	expect(t, h.count(`SELECT count(*) FROM receive_scans WHERE invoice_id = $1::uuid`, theirsInv), 0)
}

func TestADraftNeedsTheRunsClaim(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", other, pla)
	for _, runID := range []string{run, ""} {
		got := h.startScan(me, inv, d, runID)
		expectStatus(t, got, 409)
		expect(t, got.body["code"], any("not_claimed"))
	}
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 0)
}

func TestAConfirmedInvoiceWithNothingOwedIsNothingToReceive(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("confirmed", "", pla)
	got := h.startScan(me, inv, d, "")
	expectStatus(t, got, 409)
	expect(t, got.body["code"], any("nothing_to_receive"))
	// A line that owes units makes it an owed scan, which expects the owed units.
	h.sql(`UPDATE invoice_lines SET quantity = 3, received_units = 1, owed_units = 2 WHERE invoice_id = $1::uuid
		RETURNING id::text`, inv)
	owed := h.startScan(me, inv, d, "")
	expectStatus(t, owed, 201)
	expect(t, owed.body["mode"], any("owed"))
	expect(t, owed.body["expected"], any(float64(2)))
	// A draft of lines with no variant has nothing to scan for.
	none := h.invoice("draft", run, "FAT003")
	got = h.startScan(me, none, d, run)
	expectStatus(t, got, 409)
	expect(t, got.body["code"], any("nothing_to_receive"))
}

func TestASecondOpenScanIsScanOpen(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	first, call := h.mustStart(me, inv, d, run)
	got := h.startScan(me, inv, d, run)
	expectStatus(t, got, 409)
	expect(t, got.body["code"], any("scan_open"))
	expect(t, got.body["scan_id"], any(first))
	// The refusal comes in the call's own transaction (plan Ruling T3-14): it rolls the call back.
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 1)
	// Once its call has ended, a new scan starts.
	h.done(d, call)
	h.mustStart(me, inv, d, run)
	expect(t, h.sql(`SELECT outcome FROM receive_scans WHERE id = $1::uuid`, first), "done")
}

// Plan Ruling T7-7: two runs never share a scan. Another run's start, or one with no run, is
// scan_held with no scan id; the holding run's retried start is scan_open with the id.
func TestAnotherRunsStartIsScanHeld(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("confirmed", "", pla)
	h.sql(`UPDATE invoice_lines SET quantity = 3, received_units = 1, owed_units = 2 WHERE invoice_id = $1::uuid
		RETURNING id::text`, inv)
	first, _ := h.mustStart(me, inv, d, run)
	for _, runID := range []string{other, ""} {
		got := h.startScan(me, inv, d, runID)
		expectStatus(t, got, 409)
		expect(t, got.body["code"], any("scan_held"))
		if _, has := got.body["scan_id"]; has {
			t.Fatalf("scan_held names the scan: %v", got.body)
		}
	}
	again := h.startScan(me, inv, d, run)
	expectStatus(t, again, 409)
	expect(t, again.body["code"], any("scan_open"))
	expect(t, again.body["scan_id"], any(first))
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 1)
}

func TestOpenRefusalIsScanOpenOnlyForTheSameRun(t *testing.T) {
	same, upper, theirs := run, strings.ToUpper(run), other
	cases := []struct {
		holder, caller *string
		code           string
	}{
		{&same, &same, "scan_open"},
		{&upper, &same, "scan_open"},
		{&same, &theirs, "scan_held"},
		{nil, &same, "scan_held"},
		{&same, nil, "scan_held"},
		{nil, nil, "scan_held"},
	}
	for _, c := range cases {
		p := openRefusal("scan-1", c.holder, c.caller)
		var code any
		var id any
		for _, f := range p.Extensions {
			switch f.Key {
			case "code":
				code = f.Value
			case "scan_id":
				id = f.Value
			}
		}
		if code != c.code || p.Status != 409 || (c.code == "scan_held") != (id == nil) {
			t.Errorf("holder %v caller %v: %d %v %v", c.holder, c.caller, p.Status, code, id)
		}
	}
}

func TestTheSameTagTwiceIsARepeat(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, "A00-K0-1.75-1000-SPL", pla)
	scan, call := h.mustStart(me, inv, d, run)
	first := h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))
	expectStatus(t, first, 200)
	expect(t, say(first), "Matched: line 2")
	// The same tag read again (other bytes: this read missed a signature block) is a repeat.
	again := h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0", 62))
	expectStatus(t, again, 200)
	expect(t, say(again), "Already read: line 2")
	expect(t, h.count(`SELECT count(*) FROM receive_reads WHERE invoice_id = $1::uuid`, inv), 1)
	v := h.scan(me, scan)
	expect(t, v.body["scan"].(map[string]any)["repeats"], any(float64(1)))
	expect(t, v.body["tally"].(map[string]any)["matched"], any(float64(1)))
	expect(t, v.body["tally"].(map[string]any)["expected"], any(float64(2)))
}

// Plan Ruling T1-4: the phone posts a read again after a lost reply; the area answers that
// read as it kept it, never "Already read".
func TestARetriedReadIsAnsweredAsItWasKept(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	_, call := h.mustStart(me, inv, d, run)
	up := h.do("POST", "/api/v1/devices/uploads?call="+call+"&kind=tag_dump", d.token,
		dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))
	expectStatus(t, up, 200)
	key := up.body["key"].(string)
	first, retry := h.post(d, call, key, "A1B2C3D4"), h.post(d, call, key, "A1B2C3D4")
	expectStatus(t, retry, 200)
	expect(t, retry.body["read_id"], first.body["read_id"])
	expect(t, say(first), "Matched: line 1")
	expect(t, say(retry), "Matched: line 1")
	expect(t, h.count(`SELECT count(*) FROM receive_reads`), 1)
	expect(t, h.count(`SELECT repeats FROM receive_scans`), 0)
}

// Plan Ruling T1-4 under a concurrent retry: the phone's retry overlaps its first post, so both
// reach the consumer with one read. Each is answered as the read was kept, and no repeat is
// counted.
func TestConcurrentPostsOfOneReadAreAnsweredAsItWasKept(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	_, call := h.mustStart(me, inv, d, run)
	up := h.do("POST", "/api/v1/devices/uploads?call="+call+"&kind=tag_dump", d.token,
		dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))
	expectStatus(t, up, 200)
	body := `{"read":{"blob_key":"` + up.body["key"].(string) +
		`","uid":"A1B2C3D4","tech":"mifare_classic","complete":true,"missing_blocks":[]}}`
	const posts = 4
	texts := make([]string, posts)
	failures := make([]string, posts)
	var wg sync.WaitGroup
	for i := range posts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, err := http.NewRequest("POST", h.url+"/api/v1/devices/call-read?call="+call, strings.NewReader(body))
			if err != nil {
				failures[i] = err.Error()
				return
			}
			req.Header.Set(auth.RequestHeader, "1")
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+d.token)
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				failures[i] = err.Error()
				return
			}
			defer res.Body.Close()
			raw, _ := io.ReadAll(res.Body)
			var got map[string]any
			_ = json.Unmarshal(raw, &got)
			if res.StatusCode != 200 {
				failures[i] = strconv.Itoa(res.StatusCode) + " " + string(raw)
			}
			texts[i] = say(answer{body: got})
		}()
	}
	wg.Wait()
	for i := range posts {
		if failures[i] != "" {
			t.Fatalf("post %d: %s", i, failures[i])
		}
		expect(t, texts[i], "Matched: line 1")
	}
	expect(t, h.count(`SELECT count(*) FROM receive_reads`), 1)
	expect(t, h.count(`SELECT repeats FROM receive_scans`), 0)
}

// Plan Ruling T3-6: an owed scan matches only the lines that owe units, so a tag of a line that
// owes nothing is on no line.
func TestAnOwedScanReadsALineThatOwesNothingAsNoLine(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("confirmed", "", pla, "A00-K0-1.75-1000-SPL")
	h.sql(`UPDATE invoice_lines SET quantity = 3, received_units = 1, owed_units = 2 WHERE invoice_id = $1::uuid
		AND position = 1 RETURNING id::text`, inv)
	got := h.startScan(me, inv, d, "")
	expectStatus(t, got, 201)
	expect(t, got.body["mode"], any("owed"))
	call := got.body["call_id"].(string)
	none := h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-K0"))
	expectStatus(t, none, 200)
	expect(t, say(none), "Not on this invoice")
	owed := h.tap(d, call, "AABBCCDD", dumpOf(t, "AABBCCDD", trayB, "A00-N0"))
	expect(t, say(owed), "Matched: line 1")
	expect(t, h.count(`SELECT cardinality(lines) FROM receive_reads WHERE tray_uid = $1`, trayA), 0)
}

// Plan Ruling T3-19: a scan whose call retention deleted ends as its reads say: done with a
// read, gone (state failed) with none.
func TestAScanWhoseCallIsGoneEndsAsItsReadsSay(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	scan, call := h.mustStart(me, inv, d, run)
	h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))
	h.sql(`DELETE FROM device_calls WHERE id = $1::uuid RETURNING id::text`, call)
	s := h.scan(me, scan).body["scan"].(map[string]any)
	expect(t, s["state"], any("ended"))
	expect(t, s["call_outcome"], any("done"))
	empty, call := h.mustStart(me, inv, d, run)
	h.sql(`DELETE FROM device_calls WHERE id = $1::uuid RETURNING id::text`, call)
	s = h.scan(me, empty).body["scan"].(map[string]any)
	expect(t, s["state"], any("failed"))
	expect(t, s["call_outcome"], any("gone"))
}

func TestTheOtherSideOfASpoolIsARepeat(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	_, call := h.mustStart(me, inv, d, run)
	expect(t, say(h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))), "Matched: line 1")
	other := h.tap(d, call, "AABBCCDD", dumpOf(t, "AABBCCDD", trayA, "A00-N0"))
	expectStatus(t, other, 200)
	expect(t, say(other), "Already read: line 1")
	expect(t, h.count(`SELECT count(*) FROM receive_reads`), 1)
	// The tag gains the second UID (tagreads).
	expect(t, h.count(`SELECT count(DISTINCT u.tag_id) FROM filament_tag_uids u WHERE u.uid IN
		('A1B2C3D400000100', 'AABBCCDD00000100')`), 1)
	expect(t, h.count(`SELECT count(*) FROM filament_tag_uids u JOIN filament_tags t ON t.id = u.tag_id
		WHERE t.tray_uuid = $1`, trayA), 2)
}

func TestAReadWithoutBlockNineAsksForAnotherTap(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	scan, call := h.mustStart(me, inv, d, run)
	cut := h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0", 9))
	expectStatus(t, cut, 200)
	expect(t, say(cut), "Tap it again")
	expect(t, h.count(`SELECT count(*) FROM receive_reads`), 0)
	expect(t, h.count(`SELECT partials FROM receive_scans WHERE id = $1::uuid`, scan), 1)
	// The next tap of the same tag matches.
	expect(t, say(h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))), "Matched: line 1")
	expect(t, h.count(`SELECT count(*) FROM receive_reads`), 1)
}

func TestANonBambuTagIsNotBambu(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	scan, call := h.mustStart(me, inv, d, run)
	ntag := `{"uid":"04A1B2C3D4E5F6","tech":"nfca","blocks":[],"records":[]}`
	up := h.do("POST", "/api/v1/devices/uploads?call="+call+"&kind=tag_dump", d.token, ntag)
	expectStatus(t, up, 200)
	got := h.post(d, call, up.body["key"].(string), "04A1B2C3D4E5F6")
	expectStatus(t, got, 200)
	expect(t, say(got), "Not a Bambu tag")
	// A MIFARE Classic tag whose block 9 holds nothing is not a Bambu tag either.
	blank := h.tap(d, call, "11223344", dumpOf(t, "11223344", strings.Repeat("0", 32), "A00-N0"))
	expect(t, say(blank), "Not a Bambu tag")
	expect(t, h.count(`SELECT not_bambu FROM receive_scans WHERE id = $1::uuid`, scan), 2)
	expect(t, h.count(`SELECT count(*) FROM receive_reads`), 0)
}

// Plan Ruling T1-4 for the reads that keep no row (#9879): the phone's retry of a not_bambu, a
// partial or a repeat read posts the same blob again, and each counter moves once. The partial's
// tag read is recorded once.
func TestARetriedCountedReadIsCountedOnce(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	scan, call := h.mustStart(me, inv, d, run)
	upload := func(dump string) string {
		up := h.do("POST", "/api/v1/devices/uploads?call="+call+"&kind=tag_dump", d.token, dump)
		expectStatus(t, up, 200)
		return up.body["key"].(string)
	}
	twice := func(key, uid, want string) {
		t.Helper()
		first, retry := h.post(d, call, key, uid), h.post(d, call, key, uid)
		expectStatus(t, first, 200)
		expectStatus(t, retry, 200)
		expect(t, retry.body["read_id"], first.body["read_id"])
		expect(t, say(first), want)
		expect(t, say(retry), want)
	}
	twice(upload(`{"uid":"04A1B2C3D4E5F6","tech":"nfca","blocks":[],"records":[]}`), "04A1B2C3D4E5F6", "Not a Bambu tag")
	cut := upload(dumpOf(t, "A1B2C3D4", trayA, "A00-N0", 9))
	twice(cut, "A1B2C3D4", "Tap it again")
	expect(t, h.count(`SELECT count(*) FROM filament_tag_reads r JOIN device_reads d ON d.id = r.device_read_id
		WHERE d.blob_key = $1`, cut), 1)
	expect(t, say(h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))), "Matched: line 1")
	twice(upload(dumpOf(t, "AABBCCDD", trayA, "A00-N0")), "AABBCCDD", "Already read: line 1")
	s := h.scan(me, scan).body["scan"].(map[string]any)
	expect(t, s["not_bambu"], any(float64(1)))
	expect(t, s["partials"], any(float64(1)))
	expect(t, s["repeats"], any(float64(1)))
}

// Plan Ruling F-3 (#9879): a person who names a run is 400 run_id_not_allowed, starts no call
// and holds no scan; the agent service, for that person and that run, still starts it.
func TestAPersonCannotNameARun(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	got := h.do("POST", "/api/v1/inventory/invoices/"+inv+"/receive-scans", me,
		`{"device_id":"`+d.id+`","run_id":"`+run+`"}`)
	expectStatus(t, got, 400)
	expect(t, got.body["code"], any("run_id_not_allowed"))
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 0)
	expect(t, h.count(`SELECT count(*) FROM receive_scans`), 0)
	started := h.startFor(h.runner(), "user:i#me", inv, d, run)
	expectStatus(t, started, 201)
	expect(t, started.body["mode"], any("draft"))
}

// A service with no on_behalf_of names no person, so devices' CallerOf refuses it (422 on the
// field) before start's run_id gate: it starts no call, holds no scan, and a run_id does not
// get it past.
func TestABareServiceCannotNameARun(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	got := h.do("POST", "/api/v1/inventory/invoices/"+inv+"/receive-scans", h.runner(),
		`{"device_id":"`+d.id+`","run_id":"`+run+`"}`)
	expectStatus(t, got, 422)
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 0)
	expect(t, h.count(`SELECT count(*) FROM receive_scans`), 0)
}

// Plan Ruling T1-4 under a concurrent retry of a read that keeps no row (#9881): two posts of
// one not_bambu blob, released together, move the counter once and are answered alike.
func TestConcurrentRetriesOfACountedReadCountOnce(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	scan, call := h.mustStart(me, inv, d, run)
	up := h.do("POST", "/api/v1/devices/uploads?call="+call+"&kind=tag_dump", d.token,
		`{"uid":"04A1B2C3D4E5F6","tech":"nfca","blocks":[],"records":[]}`)
	expectStatus(t, up, 200)
	key := up.body["key"].(string)
	const posts = 2
	answers := make([]answer, posts)
	errs := make([]error, posts)
	release := make(chan struct{})
	var wg sync.WaitGroup
	for i := range posts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-release
			answers[i], errs[i] = h.tryPost(d, call, key, "04A1B2C3D4E5F6")
		}()
	}
	close(release)
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, a := range answers {
		expectStatus(t, a, 200)
		expect(t, say(a), "Not a Bambu tag")
		expect(t, a.body["read_id"], answers[0].body["read_id"])
	}
	s := h.scan(me, scan).body["scan"].(map[string]any)
	expect(t, s["not_bambu"], any(float64(1)))
}

// spoolOn is a spool on a line of another invoice, bound to the tag of the UID.
func (h *harness) spoolOn(uid string) string {
	h.t.Helper()
	line := h.sql(`SELECT l.id::text FROM invoice_lines l WHERE l.invoice_id = $1::uuid`, h.invoice("confirmed", "", pla))
	typeID := h.sql(`WITH m AS (INSERT INTO filament_materials (name) VALUES ('PLA ' || gen_random_uuid()) RETURNING id)
		INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)
		SELECT 'T' || left(gen_random_uuid()::text, 8), id, '#000000FF', 1000, 'Black' FROM m RETURNING id::text`)
	spool := h.sql(`INSERT INTO filament_spools (type_id, grams_left, invoice_line_id) VALUES ($1::uuid, 1000, $2::uuid)
		RETURNING id::text`, typeID, line)
	h.sql(`INSERT INTO filament_tag_bindings (tag_id, spool_id) SELECT tag_id, $2::uuid FROM filament_tag_uids
		WHERE uid = $1 RETURNING id::text`, uid, spool)
	return spool
}

func TestAHolderOnAnInvoiceLineIsReceivedBefore(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	first := h.invoice("draft", run, pla)
	_, call := h.mustStart(me, first, d, run)
	expect(t, say(h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))), "Matched: line 1")
	h.done(d, call)
	spool := h.spoolOn("A1B2C3D400000100")
	second := h.invoice("draft", other, pla)
	scan, call := h.mustStart(me, second, d, other)
	got := h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))
	expect(t, say(got), "Received before")
	v := h.scan(me, scan)
	rs := reads(v)
	if len(rs) != 1 {
		t.Fatalf("%v", rs)
	}
	holder := rs[0]["holder"].(map[string]any)
	expect(t, holder["spool_id"], any(spool))
	expect(t, holder["received"], any(true))
	expect(t, v.body["tally"].(map[string]any)["matched"], any(float64(0)))
}

func TestAnAnswerSetsTheChoice(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, "A00-W1-1.75-1000-SPL", "A00-W1-1.75-1000-SPLFREE")
	_, call := h.mustStart(me, inv, d, run)
	got := h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-W1"))
	expectStatus(t, got, 200)
	ask := got.body["ask"].(map[string]any)
	expect(t, ask["options"].([]any)[1], any("Refill (line 2)"))
	readID := got.body["read_id"].(string)
	answered := h.do("POST", "/api/v1/devices/call-answer?call="+call, d.token,
		`{"read_id":"`+readID+`","ask_id":"`+ask["id"].(string)+`","option":1}`)
	expectStatus(t, answered, 204)
	expect(t, h.count(`SELECT choice FROM receive_reads WHERE device_read_id = $1::uuid`, readID), 2)
}

func TestTheViewListsEveryReadOfTheInvoice(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla, pla)
	_, call := h.mustStart(me, inv, d, run)
	h.tap(d, call, "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))
	h.done(d, call)
	scan, call := h.mustStart(me, inv, d, run)
	got := h.tap(d, call, "AABBCCDD", dumpOf(t, "AABBCCDD", trayB, "A00-N0"))
	expect(t, say(got), "Matched: line 1 or 2")
	v := h.scan(me, scan)
	rs := reads(v)
	if len(rs) != 2 || rs[0]["tray_uid"] != trayA || rs[1]["tray_uid"] != trayB || rs[0]["seq"] != float64(1) {
		t.Fatalf("%v", rs)
	}
	expect(t, rs[0]["variant_id"], any("A00-N0"))
	expect(t, rs[0]["holder"], any(nil))
	expect(t, v.body["tally"].(map[string]any)["matched"], any(float64(2)))
	expect(t, v.body["scan"].(map[string]any)["state"], any("scanning"))
}

func TestWaitHoldsUntilTheCallEnds(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	scan, call := h.mustStart(me, inv, d, run)
	ended := make(chan error, 1)
	go func() {
		time.Sleep(time.Second)
		_, err := h.try("POST", "/api/v1/devices/calls/"+call+"/result", d.token, `{"outcome":"done","result":{"reads":0}}`)
		ended <- err
	}()
	began := time.Now()
	got := h.do("GET", single+scan+"?wait_s=5", me, "")
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
	expectStatus(t, got, 200)
	if took := time.Since(began); took >= 5*time.Second {
		t.Fatalf("the wait took %s", took)
	}
	s := got.body["scan"].(map[string]any)
	expect(t, s["state"], any("ended"))
	expect(t, s["call_outcome"], any("done"))
	if s["ended_at"] == nil {
		t.Fatalf("%v", s)
	}
	tooLong := h.do("GET", single+scan+"?wait_s=101", me, "")
	expectStatus(t, tooLong, 422)
	expect(t, tooLong.body["code"], any("receive_scan_invalid"))
}

// Plan Ruling T3-1: a request that does not match a route's shape carries a code too.
func TestABadRequestCarriesTheInvalidCode(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	for _, body := range []string{`{"device_id":"` + d.id + `","run_id":"` + run + `","timeout_s":0}`,
		`{"device_id":"` + d.id + `","run_id":"` + run + `","on_behalf_of":"user:i#bob"}`, `{"run_id":"` + run + `"}`} {
		got := h.do("POST", "/api/v1/inventory/invoices/"+inv+"/receive-scans", me, body)
		expectStatus(t, got, 422)
		expect(t, got.body["code"], any("receive_scan_invalid"))
	}
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 0)
}

func TestAnotherPersonCannotReadTheScan(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	scan, _ := h.mustStart(me, inv, d, run)
	got := h.do("GET", single+scan, h.person("user:i#bob"), "")
	expectStatus(t, got, 404)
	expect(t, got.body["code"], any("scan_not_found"))
	expectStatus(t, h.do("GET", single+"not-a-uuid", me, ""), 404)
}

// service is a service credential of caller with scopes, as devices' harness makes one.
func (h *harness) service(caller string, scopes ...string) string {
	h.t.Helper()
	id, secret := make([]byte, 8), make([]byte, 32)
	_, _ = rand.Read(id)
	_, _ = rand.Read(secret)
	token := "sbsvc_" + hex.EncodeToString(id) + "." + base64.RawURLEncoding.EncodeToString(secret)
	h.sql(`INSERT INTO service_credentials (id, caller, scopes, secret_hash, expires_at, proof)
		VALUES ($1, $2, $3, sha256($4::bytea), now() + interval '15 minutes', 'inprocess') RETURNING id`,
		hex.EncodeToString(id), caller, scopes, []byte(token))
	return token
}

// startFor starts a scan of the invoice as the delegate for the person who, by the run.
func (h *harness) startFor(delegate, who, invoice string, d paired, runID string) answer {
	h.t.Helper()
	return h.do("POST", "/api/v1/inventory/invoices/"+invoice+"/receive-scans", delegate,
		`{"device_id":"`+d.id+`","run_id":"`+runID+`","on_behalf_of":"`+who+`"}`)
}

// Plan Ruling T3-21: the agent service starts a flow run's scan for the person (the call is a
// flow's) and reads it back the same way, as the run's receive_scan_start and receive_scan_get
// do; the person reads it too.
func TestTheAgentReadsTheRunsScanItStarted(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	agent := h.service("agent", "api")
	got := h.startFor(agent, "user:i#me", inv, d, run)
	expectStatus(t, got, 201)
	scan, call := got.body["scan_id"].(string), got.body["call_id"].(string)
	expect(t, h.sql(`SELECT caller_kind FROM device_calls WHERE id = $1::uuid`, call), "flow")
	expect(t, h.sql(`SELECT caller_kind FROM receive_scans WHERE id = $1::uuid`, scan), "assistant")
	read := h.do("GET", single+scan+"?on_behalf_of=user:i%23me", agent, "")
	expectStatus(t, read, 200)
	expect(t, read.body["scan"].(map[string]any)["id"], any(scan))
	expectStatus(t, h.do("GET", single+scan, me, ""), 200)
}

// Plan Rulings T3-20 and T3-21: a delegate reads only a scan it started as its own kind for the
// person it names: not one it names another person for, and not another delegate kind's.
func TestAnotherDelegateCannotReadTheScan(t *testing.T) {
	h := newHarness(t)
	me := h.person("user:i#me")
	d := h.pair(me)
	inv := h.invoice("draft", run, pla)
	agent := h.service("agent", "api")
	got := h.startFor(agent, "user:i#me", inv, d, run)
	expectStatus(t, got, 201)
	scan := got.body["scan_id"].(string)
	for _, c := range []struct{ who, viewer string }{
		{"user:i%23bob", agent},
		{"user:i%23me", h.service("projects", "flow.host")},
	} {
		read := h.do("GET", single+scan+"?on_behalf_of="+c.who, c.viewer, "")
		expectStatus(t, read, 404)
		expect(t, read.body["code"], any("scan_not_found"))
	}
}

// A core that starts before the API has applied Migration answers the area's routes 503 and
// still serves every other stream call: the consumer owns none (plan Ruling 19).
func TestReceiveScansBeforeTheirMigration(t *testing.T) {
	pool, rest := testdb.Migrated(t, Migration)
	h := newHarnessOn(t, pool)
	me := h.person("user:i#me")
	d := h.pair(me)
	got := h.do("POST", "/api/v1/inventory/invoices/"+run+"/receive-scans", me, `{"device_id":"`+d.id+`"}`)
	expectStatus(t, got, 503)
	expect(t, got.body["code"], any("receive_scans_unavailable"))
	got = h.do("GET", single+run, me, "")
	expectStatus(t, got, 503)
	started := h.do("POST", "/api/v1/devices/"+d.id+"/calls", me, `{"method":"nfc.read","args":{"stream":true}}`)
	expectStatus(t, started, 202)
	read := h.tap(d, started.body["call_id"].(string), "A1B2C3D4", dumpOf(t, "A1B2C3D4", trayA, "A00-N0"))
	expectStatus(t, read, 200)
	expect(t, say(read), "Read")
	rest()
	inv := h.invoice("draft", run, pla)
	_, call := h.mustStart(me, inv, d, run)
	expect(t, say(h.tap(d, call, "AABBCCDD", dumpOf(t, "AABBCCDD", trayB, "A00-N0"))), "Matched: line 1")
}
