package tagreads

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

// #8271: the read history routes.

func TestOnlyAReadsOwnActorSeesItsPhotoAndPlace(t *testing.T) {
	ann := "ann"
	anonymous := "anonymous"
	agent := "service:agent"
	for name, c := range map[string]struct {
		caller auth.Caller
		actor  *string
		sees   bool
	}{
		"the actor":              {auth.Caller{Kind: auth.KindPerson, Principal: "ann"}, &ann, true},
		"the actor's token":      {auth.Caller{Kind: auth.KindToken, Principal: "ann"}, &ann, true},
		"another person":         {auth.Caller{Kind: auth.KindPerson, Principal: "bob"}, &ann, false},
		"a service":              {auth.Caller{Kind: auth.KindService, Service: &auth.Service{Caller: "agent"}}, &ann, false},
		"a service's own read":   {auth.Caller{Kind: auth.KindService, Service: &auth.Service{Caller: "agent"}}, &agent, false},
		"auth off, an anonymous": {auth.Caller{}, &anonymous, true},
		"auth off, a person's":   {auth.Caller{}, &ann, false},
		"no actor":               {auth.Caller{Kind: auth.KindPerson, Principal: "ann"}, nil, false},
	} {
		if got := mayView(c.caller, c.actor); got != c.sees {
			t.Errorf("%s: %v", name, got)
		}
	}
}

func TestAListsLimitIsBounded(t *testing.T) {
	for v, want := range map[string]int{"": readsDefault, "1": 1, "200": readsMax} {
		if got, err := limitOf(v); err != nil || got != want {
			t.Errorf("%q: %d %v", v, got, err)
		}
	}
	for _, v := range []string{"0", "201", "x", "-1"} {
		if _, err := limitOf(v); err == nil {
			t.Errorf("%q was taken", v)
		}
	}
}

// The history's routes mount on one mux beside the read's own route.
func TestTheHistoryRoutesMountBesideTheRead(t *testing.T) {
	s := &Reads{}
	mux := http.NewServeMux()
	for _, p := range append(s.Public()[Area], s.History()...) {
		mux.Handle(p.Pattern, p.Handler)
	}
	for _, path := range []string{"/api/v1/filament/tags/x/reads", "/api/v1/filament/tag-reads/x",
		"/api/v1/filament/tag-reads/x/image", "/api/v1/filament/tag-reads/x/dump"} {
		if _, pattern := mux.Handler(httptest.NewRequest(http.MethodGet, path, nil)); pattern == "" {
			t.Errorf("GET %s has no route", path)
		}
	}
}

// history serves the history routes as h.who, and answers each GET's status and body.
func (h *harness) history() func(path string) (int, []byte, http.Header) {
	h.t.Helper()
	mux := http.NewServeMux()
	for _, p := range h.reads.History() {
		handler := p.Handler
		mux.Handle(p.Pattern, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if h.who.Kind != "" {
				r = r.WithContext(auth.WithCaller(r.Context(), h.who))
			}
			handler.ServeHTTP(w, r)
		}))
	}
	api := httptest.NewServer(mux)
	h.t.Cleanup(api.Close)
	return func(path string) (int, []byte, http.Header) {
		h.t.Helper()
		res, err := http.Get(api.URL + path)
		if err != nil {
			h.t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, body, res.Header
	}
}

func decodeJSON(t *testing.T, body []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("%s: %v", body, err)
	}
	return out
}

func TestATagsReadsAreListedNewestFirstAndOneReadHasItsFields(t *testing.T) {
	h := newHarness(t)
	h.who = auth.Caller{Kind: auth.KindPerson, Principal: "ann"}
	get := h.history()
	ctx := context.Background()
	photo := []byte("\xff\xd8\xff\xd9 a tap's photo")
	stored, err := h.reads.Blobs.Put(ctx, imageKind, "image/jpeg", photo)
	if err != nil {
		t.Fatal(err)
	}
	first := mifareRead(uidA, block0A+" "+shared)
	first["image"] = map[string]any{"key": stored.Key, "media_type": "image/jpeg"}
	first["location"] = map[string]any{"lat": 51.5, "lon": -0.12, "accuracy_m": 8.0, "at": time.Now().UTC().Format(time.RFC3339)}
	if status, answer := h.post(first); status != http.StatusOK {
		t.Fatal(status, answer)
	}
	if status, answer := h.post(mifareRead(uidB, block0B+" "+shared)); status != http.StatusOK {
		t.Fatal(status, answer)
	}
	tag := h.tagOf(uidA + "00000100")

	status, body, _ := get("/api/v1/filament/tags/" + tag + "/reads")
	if status != http.StatusOK {
		t.Fatal(status, string(body))
	}
	reads := decodeJSON(t, body)["reads"].([]any)
	if len(reads) != 2 {
		t.Fatalf("%d reads", len(reads))
	}
	newest, older := reads[0].(map[string]any), reads[1].(map[string]any)
	if newest["uid"] != uidB+"00000100" || older["uid"] != uidA+"00000100" {
		t.Errorf("not newest first: %v, %v", newest["uid"], older["uid"])
	}
	if _, ok := older["decoded"]; ok {
		t.Error("the list carries decoded")
	}
	if older["source"] != "app" || older["actor"] != "ann" || older["withheld"] != false || older["dump_key"] == nil {
		t.Errorf("older read: %v", older)
	}
	if img := older["image"].(map[string]any); img["key"] != stored.Key || img["media_type"] != "image/jpeg" {
		t.Errorf("image %v", img)
	}
	if at := older["location"].(map[string]any); at["lat"] != 51.5 || at["lon"] != -0.12 || at["accuracy_m"] != 8.0 {
		t.Errorf("location %v", at)
	}

	// Paged: the reads older than the newest.
	status, body, _ = get("/api/v1/filament/tags/" + tag + "/reads?limit=1&before=" + newest["id"].(string))
	if page := decodeJSON(t, body)["reads"].([]any); status != http.StatusOK || len(page) != 1 || page[0].(map[string]any)["id"] != older["id"] {
		t.Errorf("page: %d %s", status, body)
	}

	// #9530: a before that names a read of another tag lists nothing.
	other := h.readWithDecoded(h.newTag(), "")
	status, body, _ = get("/api/v1/filament/tags/" + tag + "/reads?before=" + other)
	if page := decodeJSON(t, body)["reads"].([]any); status != http.StatusOK || len(page) != 0 {
		t.Errorf("before another tag's read: %d %s", status, body)
	}

	// One read: its decoded fields too.
	id := older["id"].(string)
	status, body, _ = get("/api/v1/filament/tag-reads/" + id)
	one := decodeJSON(t, body)
	if decoded, ok := one["decoded"].(map[string]any); status != http.StatusOK || !ok || decoded["material_id"] != "GFA17" {
		t.Errorf("one read: %d %s", status, body)
	}

	// Its photo, with its media type.
	status, body, header := get("/api/v1/filament/tag-reads/" + id + "/image")
	if status != http.StatusOK || string(body) != string(photo) || header.Get("Content-Type") != "image/jpeg" ||
		header.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("image: %d %q %v", status, body, header)
	}
	// #9530: who may see the photo depends on who is signed in, so no cache keeps it.
	if got := header.Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("image Cache-Control %q", got)
	}

	// Its raw dump: the UID and the data blocks, never a key trailer.
	status, body, header = get("/api/v1/filament/tag-reads/" + id + "/dump")
	dump := decodeJSON(t, body)
	if status != http.StatusOK || header.Get("Content-Type") != mediaType || dump["format"] != dumpFormat || dump["uid"] != uidA {
		t.Errorf("dump: %d %s", status, body)
	}
	for _, b := range dump["blocks"].([]any) {
		if index := int(b.(map[string]any)["index"].(float64)); index%4 == 3 {
			t.Errorf("block %d is a key trailer", index)
		}
	}
}

func TestAnotherPersonSeesNoPhotoOrPlaceOfARead(t *testing.T) {
	h := newHarness(t)
	h.who = auth.Caller{Kind: auth.KindPerson, Principal: "ann"}
	get := h.history()
	body := mifareRead(uidA, block0A+" "+shared)
	body["location"] = map[string]any{"lat": 1.0, "lon": 2.0, "at": time.Now().UTC().Format(time.RFC3339)}
	if status, answer := h.post(body); status != http.StatusOK {
		t.Fatal(status, answer)
	}
	tag := h.tagOf(uidA + "00000100")
	h.who = auth.Caller{Kind: auth.KindPerson, Principal: "bob"}
	_, raw, _ := get("/api/v1/filament/tags/" + tag + "/reads")
	read := decodeJSON(t, raw)["reads"].([]any)[0].(map[string]any)
	if read["location"] != nil || read["image"] != nil || read["withheld"] != true {
		t.Errorf("bob sees %v", read)
	}
	if status, _, _ := get("/api/v1/filament/tag-reads/" + read["id"].(string) + "/image"); status != http.StatusNotFound {
		t.Errorf("bob's image: %d", status)
	}
	h.who = auth.Caller{Kind: auth.KindService, Service: &auth.Service{Caller: "agent"}}
	_, raw, _ = get("/api/v1/filament/tag-reads/" + read["id"].(string))
	if seen := decodeJSON(t, raw); seen["location"] != nil || seen["image"] != nil || seen["withheld"] != true {
		t.Errorf("a service sees %v", seen)
	}
	if status, _, _ := get("/api/v1/filament/tag-reads/" + read["id"].(string) + "/image"); status != http.StatusNotFound {
		t.Errorf("a service's image: %d", status)
	}
}

func TestTheHistoryRefusals(t *testing.T) {
	h := newHarness(t)
	get := h.history()
	none := "00000000-0000-4000-8000-000000000000"
	for path, want := range map[string]struct {
		status int
		code   string
	}{
		"/api/v1/filament/tags/" + none + "/reads":         {http.StatusNotFound, "tag_not_found"},
		"/api/v1/filament/tags/x/reads":                    {http.StatusNotFound, "tag_not_found"},
		"/api/v1/filament/tag-reads/" + none:               {http.StatusNotFound, "tag_read_not_found"},
		"/api/v1/filament/tag-reads/x/image":               {http.StatusNotFound, "tag_read_not_found"},
		"/api/v1/filament/tag-reads/" + none + "/dump":     {http.StatusNotFound, "tag_read_not_found"},
		"/api/v1/filament/tags/" + none + "/reads?limit=0": {http.StatusUnprocessableEntity, ""},
	} {
		status, body, _ := get(path)
		if status != want.status || (want.code != "" && !strings.Contains(string(body), `"code":"`+want.code+`"`)) {
			t.Errorf("%s: %d %s", path, status, body)
		}
	}
	// An NDEF read has no dump, and a read with no photo no image.
	h.py.answer = `{"tag":{"id":"` + h.newTag() + `"},"spool":null,"decoded":null,"draft":null,"resolved":null,"next":"bind_or_create"}`
	status, answer := h.post(map[string]any{"uid": "04AABBCCDDEEFF", "records": []any{}})
	if status != http.StatusOK {
		t.Fatal(status, answer)
	}
	id := answer["tag_read_id"].(string)
	for path, code := range map[string]string{"/dump": "no_dump", "/image": "no_image"} {
		if status, body, _ := get("/api/v1/filament/tag-reads/" + id + path); status != http.StatusNotFound ||
			!strings.Contains(string(body), `"code":"`+code+`"`) {
			t.Errorf("%s: %d %s", path, status, body)
		}
	}
}

// newTag makes an NDEF tag and answers its id.
func (h *harness) newTag() string {
	h.t.Helper()
	// A tag needs a uid or a tray UUID (filament_tags' check); each test tag has its own.
	return h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', 'TEST-' || gen_random_uuid()::text) RETURNING id::text").(string)
}

// readWithDecoded adds a read row of tag with decoded (a JSON string, or "" for none).
func (h *harness) readWithDecoded(tag, decoded string) string {
	h.t.Helper()
	var d any
	if decoded != "" {
		d = decoded
	}
	return h.one(`INSERT INTO filament_tag_reads (tag_id, source, records, decoded)
 VALUES ($1::uuid, 'phone', '[{"record_type":"text"}]'::jsonb, $2::jsonb) RETURNING id::text`, tag, d).(string)
}

func TestOneReadNamesItsTagKindAndTheSpoolThatHoldsIt(t *testing.T) {
	h := newHarness(t)
	status, answer := h.post(mifareRead(uidA, block0A+" "+shared))
	if status != http.StatusOK {
		t.Fatal(status, answer)
	}
	read := answer["tag_read_id"].(string)
	tag := h.tagOf(uidA + "00000100")
	spool := h.spool(nil)
	number := h.one("SELECT number::bigint FROM filament_spools WHERE id = $1::uuid", spool).(int64)
	h.exec("INSERT INTO filament_tag_bindings (tag_id, spool_id) VALUES ($1::uuid, $2::uuid)", tag, spool)
	status, body, _ := h.history()("/api/v1/filament/tag-reads/" + read)
	got := decodeJSON(t, body)
	if status != http.StatusOK || got["tag_kind"] != "bambu_mifare" || got["bambu"] != true || got["records"] != nil {
		t.Fatalf("%d %s", status, body)
	}
	held, ok := got["spool"].(map[string]any)
	if !ok || held["id"] != spool || int64(held["number"].(float64)) != number {
		t.Errorf("spool %v, want %v number %d", got["spool"], spool, number)
	}
}

func TestAReadOfABambuDecodeIsBambuOnAnOtherTag(t *testing.T) {
	h := newHarness(t)
	get := h.history()
	for decoded, want := range map[string]bool{
		`{"guide_commit":"abc"}`:                         true,
		`{"guide_commit":null}`:                          true,
		`{"guide_commit":"abc","format":1}`:              true,
		`{"guide_commit":"abc","bambu":"x","format":[]}`: true,
		`{"format":"ams_report","bambu":true}`:           true,
		`{"format":"ams_report","bambu":false}`:          false,
		`{"format":"ams_report","bambu":"yes"}`:          false,
		`{"format":1,"bambu":true}`:                      false,
		`{"material_id":"GFA17"}`:                        false,
	} {
		read := h.readWithDecoded(h.newTag(), decoded)
		status, body, _ := get("/api/v1/filament/tag-reads/" + read)
		got := decodeJSON(t, body)
		if status != http.StatusOK || got["tag_kind"] != "other" || got["bambu"] != want || (got["records"] == nil) != want {
			t.Errorf("%s: %d %s", decoded, status, body)
		}
	}
}

func TestAnNDEFReadIsNotBambuAndKeepsItsRecords(t *testing.T) {
	h := newHarness(t)
	read := h.readWithDecoded(h.newTag(), "")
	status, body, _ := h.history()("/api/v1/filament/tag-reads/" + read)
	got := decodeJSON(t, body)
	records, _ := got["records"].([]any)
	if status != http.StatusOK || got["bambu"] != false || len(records) != 1 || got["spool"] != nil {
		t.Errorf("%d %s", status, body)
	}
}

func TestTheListRowsCarryNoTagFields(t *testing.T) {
	h := newHarness(t)
	tag := h.newTag()
	h.readWithDecoded(tag, "")
	status, body, _ := h.history()("/api/v1/filament/tags/" + tag + "/reads")
	row := decodeJSON(t, body)["reads"].([]any)[0].(map[string]any)
	for _, key := range []string{"tag_kind", "bambu", "spool"} {
		if _, ok := row[key]; ok || status != http.StatusOK {
			t.Errorf("list row has %s: %d %s", key, status, body)
		}
	}
}

// foldTags folds the tag from into the tag into, as a read that names both sides of a spool does.
func (h *harness) foldTags(from, into string) {
	h.t.Helper()
	ctx := context.Background()
	tx, err := h.pool.Begin(ctx)
	if err != nil {
		h.t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := fold(ctx, tx, from, into); err != nil {
		h.t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		h.t.Fatal(err)
	}
}

// onBetweenReadAndTag sets the betweenReadAndTag hook for the test.
func onBetweenReadAndTag(t *testing.T, hook func()) {
	betweenReadAndTag = hook
	t.Cleanup(func() { betweenReadAndTag = nil })
}

// #9658: a fold between the read and its tag query moves the read to the tag that stays, and
// the answer names that tag.
func TestAFoldBetweenTheReadAndItsTagAnswersTheTagThatStays(t *testing.T) {
	h := newHarness(t)
	from, into := h.newTag(), h.newTag()
	read := h.readWithDecoded(from, "")
	folded := false
	onBetweenReadAndTag(t, func() {
		if !folded {
			folded = true
			h.foldTags(from, into)
		}
	})
	status, body, _ := h.history()("/api/v1/filament/tag-reads/" + read)
	got := decodeJSON(t, body)
	if status != http.StatusOK || got["tag_id"] != into || got["tag_kind"] != "other" {
		t.Fatalf("%d %s, want the read on %s", status, body, into)
	}
}

// #9658: the read is read again once; a tag folded away again is 404 tag_read_not_found, not 500.
func TestATagFoldedAwayTwiceIsNotFound(t *testing.T) {
	h := newHarness(t)
	tags := []string{h.newTag(), h.newTag(), h.newTag()}
	read := h.readWithDecoded(tags[0], "")
	folds := 0
	onBetweenReadAndTag(t, func() {
		if folds < 2 {
			h.foldTags(tags[folds], tags[folds+1])
			folds++
		}
	})
	status, body, _ := h.history()("/api/v1/filament/tag-reads/" + read)
	got := decodeJSON(t, body)
	if status != http.StatusNotFound || got["code"] != "tag_read_not_found" || folds != 2 {
		t.Fatalf("%d %s after %d folds", status, body, folds)
	}
}
