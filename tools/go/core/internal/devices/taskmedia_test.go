package devices

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

// pngBytes is the head of a PNG: enough for the sniff.
var pngBytes = []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")

func (h *harness) send(method, path, token, contentType string, body []byte) answer {
	h.t.Helper()
	req, err := http.NewRequest(method, h.pods[0].url+path, strings.NewReader(string(body)))
	if err != nil {
		h.t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", contentType)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	out := answer{status: res.StatusCode, raw: string(raw), header: res.Header}
	_ = json.Unmarshal(raw, &out.body)
	return out
}

func TestTaskPhotoBecomesAnAttachment(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t1", "", "", "open", 10, `{"type":"object","properties":{"p":{"type":"string","x-sb-widget":"photo"}}}`)
	py := h.python(200, `{"id":"a-1","entity":"task:t1"}`)
	got := h.send("POST", "/api/v1/devices/task-photo?id=t1", d.token, "image/png", pngBytes)
	expectStatus(t, got, 200)
	expect(t, got.body["attachment_id"], any("a-1"))
	if len(py.requests) != 1 {
		t.Fatalf("%d requests to Python", len(py.requests))
	}
	req := py.requests[0]
	expect(t, req.URL.Path, "/api/v1/entities/task:t1/attachments")
	if req.Header.Get("Idempotency-Key") == "" {
		t.Fatalf("headers %v", req.Header)
	}
	// The photo route's own label: an answer's assertion is no photo's.
	key := h.store.Keys.Derive(AssertionKeyInfo)
	expect(t, req.Header.Get(AssertionHeader), Assertion(key, RoutePhoto, d.id, "t1", owner,
		h.clock.now().Add(AssertionTTL)))
	if req.Header.Get("Authorization") != "" {
		t.Fatal("Python got the device token")
	}
	_, params, err := mime.ParseMediaType(req.Header.Get("Content-Type"))
	if err != nil {
		t.Fatal(err)
	}
	form, err := multipart.NewReader(strings.NewReader(py.bodies[0]), params["boundary"]).ReadForm(1 << 20)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, form.Value["role"][0], "answer")
	file, _ := form.File["file"][0].Open()
	sent, _ := io.ReadAll(file)
	expect(t, string(sent), string(pngBytes))
	// The same photo again is the same request to Python.
	h.send("POST", "/api/v1/devices/task-photo?id=t1", d.token, "image/png", pngBytes)
	expect(t, py.requests[1].Header.Get("Idempotency-Key"), req.Header.Get("Idempotency-Key"))
}

func TestTaskPhotoRefusesAText(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t1", "", "", "open", 10, "")
	py := h.python(200, `{}`)
	got := h.send("POST", "/api/v1/devices/task-photo?id=t1", d.token, "text/plain", []byte("hello"))
	expectStatus(t, got, 422)
	expect(t, got.body["reason"], any("not_a_photo"))
	if len(py.requests) != 0 {
		t.Fatal("a text went to Python")
	}
}

// spoolTask is a task asking for a spool's scan, expecting kinds, and the spool's id.
func (h *harness) spoolTask(kinds string) string {
	h.t.Helper()
	h.task("t1", "", "", "open", 10, `{"type":"object","properties":{"s":{"type":"string",
		"x-sb-widget":"scan","expects":{"kinds":`+kinds+`}}}}`)
	var spool string
	if err := h.pool.QueryRow(context.Background(), `INSERT INTO filament_spools (material_id)
		SELECT id FROM filament_materials LIMIT 1 RETURNING id::text`).Scan(&spool); err != nil {
		h.t.Fatal(err)
	}
	return spool
}

func labelTag(spool string) string {
	return `{"tag":{"uid":"04A1B2C3D4E5F6","tech":"ndef","blocks":[],"records":[{"record_type":"text",
		"encoding":"utf-8","lang":"en","data_hex":"` + hex.EncodeToString([]byte("scadbuddy:spool:"+spool)) + `"}]}}`
}

func TestTaskScanOfASpoolLabel(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	spool := h.spoolTask(`["spool"]`)
	got := h.do("POST", "/api/v1/devices/task-scan?id=t1&field=s", d.token, labelTag(spool))
	expectStatus(t, got, 200)
	expect(t, got.body["code"], any("S-1"))
	expect(t, got.body["fits"], any(true))
	expect(t, got.body["resolved"].(map[string]any)["id"], any(spool))
	expectStatus(t, h.do("POST", "/api/v1/devices/task-scan?id=t1&field=nope", d.token, labelTag(spool)), 422)
}

func TestTaskScanOutsideExpects(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	spool := h.spoolTask(`["location"]`)
	got := h.do("POST", "/api/v1/devices/task-scan?id=t1&field=s", d.token, labelTag(spool))
	expectStatus(t, got, 200)
	expect(t, got.body["code"], any("S-1"))
	expect(t, got.body["fits"], any(false))
	nothing := h.do("POST", "/api/v1/devices/task-scan?id=t1&field=s", d.token,
		`{"tag":{"uid":"04A1B2C3D4E5F6","tech":"ndef","blocks":[],"records":[]}}`)
	expectStatus(t, nothing, 200)
	if nothing.body["code"] != nil || nothing.body["resolved"] != nil || nothing.body["fits"] != false {
		t.Fatalf("an empty tag: %v", nothing.body)
	}
}

func TestTaskImageOnlyForItsContext(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t1", "", "", "open", 10, "")
	h.sql(`UPDATE tasks SET context = '[{"image":{"entity":"task:t1","attachment_id":"a-1"}}]' WHERE id = 't1'`)
	py := h.python(200, string(pngBytes))
	py.mediaType = "image/png"
	py.headers = map[string]string{"X-Content-Type-Options": "nosniff",
		"Content-Disposition": `attachment; filename="p.png"`, "Set-Cookie": "x=1"}
	got := h.do("GET", "/api/v1/devices/task-image?id=t1&attachment=a-1", d.token, "")
	expectStatus(t, got, 200)
	expect(t, got.raw, string(pngBytes))
	expect(t, got.header.Get("Content-Type"), "image/png")
	expect(t, got.header.Get("X-Content-Type-Options"), "nosniff")
	expect(t, got.header.Get("Content-Disposition"), `attachment; filename="p.png"`)
	expect(t, got.header.Get("Set-Cookie"), "")
	expect(t, py.requests[0].URL.Path, "/api/v1/entities/task:t1/attachments/a-1/content")
	key := h.store.Keys.Derive(AssertionKeyInfo)
	expect(t, py.requests[0].Header.Get(AssertionHeader), Assertion(key, RouteImage, d.id, "t1", owner,
		h.clock.now().Add(AssertionTTL)))
	missing := h.do("GET", "/api/v1/devices/task-image?id=t1&attachment=a-2", d.token, "")
	expectStatus(t, missing, 404)
	if len(py.requests) != 1 {
		t.Fatalf("%d requests to Python", len(py.requests))
	}
}

// attachedTask is a task whose photo field p attaches to what its scan field s names (#9003),
// and the spool S-1.
func (h *harness) attachedTask() string {
	h.t.Helper()
	h.task("t1", "", "", "open", 10, `{"type":"object","properties":{
		"s":{"type":"string","x-sb-widget":"scan","expects":{"kinds":["spool"]}},
		"p":{"type":"string","x-sb-widget":"photo","attach_to":{"field":"s"},"role":"label"}}}`)
	var spool string
	if err := h.pool.QueryRow(context.Background(), `INSERT INTO filament_spools (material_id)
		SELECT id FROM filament_materials LIMIT 1 RETURNING id::text`).Scan(&spool); err != nil {
		h.t.Fatal(err)
	}
	return spool
}

func TestTaskPhotoAttachesToTheScannedSpool(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	spool := h.attachedTask()
	py := h.python(200, `{"id":"a-1","entity":"spool:`+spool+`"}`)
	// Until the scan field holds a code the field takes, nothing goes to Python.
	for _, source := range []string{"", "S-999", "L-1"} {
		got := h.send("POST", "/api/v1/devices/task-photo?id=t1&field=p&source="+source, d.token, "image/png", pngBytes)
		expectStatus(t, got, 422)
		expect(t, got.body["reason"], any("attach_source_unresolved"))
	}
	if len(py.requests) != 0 {
		t.Fatal("a photo with no entity went to Python")
	}
	got := h.send("POST", "/api/v1/devices/task-photo?id=t1&field=p&source=s1", d.token, "image/png", pngBytes)
	expectStatus(t, got, 200)
	expect(t, got.body["attachment_id"], any("a-1"))
	req := py.requests[0]
	expect(t, req.URL.Path, "/api/v1/entities/spool:"+spool+"/attachments")
	expect(t, req.URL.RawQuery, "task=t1&source=S-1")
	// The assertion still names the task: Python checks that it attaches here.
	key := h.store.Keys.Derive(AssertionKeyInfo)
	expect(t, req.Header.Get(AssertionHeader), Assertion(key, RoutePhoto, d.id, "t1", owner,
		h.clock.now().Add(AssertionTTL)))
	_, params, _ := mime.ParseMediaType(req.Header.Get("Content-Type"))
	form, err := multipart.NewReader(strings.NewReader(py.bodies[0]), params["boundary"]).ReadForm(1 << 20)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, form.Value["role"][0], "label")
}

func TestTaskPhotoWithOneFieldNeedsNoFieldName(t *testing.T) {
	// An app from before #9003 names no field: the task's one photo field is taken.
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t1", "", "", "open", 10, `{"type":"object","properties":{
		"p":{"type":"string","x-sb-widget":"photo","attach_to":"location:abc"}}}`)
	py := h.python(200, `{"id":"a-1"}`)
	expectStatus(t, h.send("POST", "/api/v1/devices/task-photo?id=t1", d.token, "image/png", pngBytes), 200)
	expect(t, py.requests[0].URL.Path, "/api/v1/entities/location:abc/attachments")
	expect(t, h.send("POST", "/api/v1/devices/task-photo?id=t1&field=nope", d.token, "image/png", pngBytes).
		body["reason"], any("field_not_upload"))
}

func TestTaskPhotoWithNoFieldOfSeveralRefusesAnAttachedOne(t *testing.T) {
	// An app from before #9003 names no field: with two photo fields, one attached, its task
	// photo would fail the answer check, so core says why first.
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t1", "", "", "open", 10, `{"type":"object","properties":{
		"p":{"type":"string","x-sb-widget":"photo","attach_to":"location:abc"},
		"q":{"type":"string","x-sb-widget":"photo"}}}`)
	py := h.python(200, `{"id":"a-1"}`)
	got := h.send("POST", "/api/v1/devices/task-photo?id=t1", d.token, "image/png", pngBytes)
	expectStatus(t, got, 422)
	expect(t, got.body["reason"], any("field_not_upload"))
	if len(py.requests) != 0 {
		t.Fatal("a photo went to Python")
	}
	// Named, the field that keeps its photo on the task still takes one.
	expectStatus(t, h.send("POST", "/api/v1/devices/task-photo?id=t1&field=q", d.token, "image/png", pngBytes), 200)
	expect(t, py.requests[0].URL.Path, "/api/v1/entities/task:t1/attachments")
}

func TestTaskPhotosListsTheEntitysImages(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	spool := h.attachedTask()
	got := h.do("GET", "/api/v1/devices/task-photos?id=t1&field=p&source=S-1", d.token, "")
	expectStatus(t, got, 200)
	expect(t, got.body["entity"], any("spool:"+spool))
	if photos, _ := got.body["photos"].([]any); photos == nil || len(photos) != 0 {
		t.Fatalf("photos %v", got.body["photos"])
	}
	expectStatus(t, h.do("GET", "/api/v1/devices/task-photos?id=t1&field=s&source=S-1", d.token, ""), 422)
	py := h.python(200, string(pngBytes))
	py.mediaType = "image/png"
	image := h.do("GET", "/api/v1/devices/task-image?id=t1&attachment=a-9&field=p&source=S-1", d.token, "")
	expectStatus(t, image, 200)
	expect(t, py.requests[0].URL.Path, "/api/v1/entities/spool:"+spool+"/attachments/a-9/content")
}
