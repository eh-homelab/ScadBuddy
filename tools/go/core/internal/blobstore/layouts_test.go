package blobstore

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// printer is the print worker's credential, which keeps and reads layouts (#10278).
const printer = "print:crud.blobs"

// keepLayout PUTs body as the layout of name with credential, named by claimed, body's
// SHA-256 when empty.
func (h *harness) keepLayout(name, credential string, body []byte, claimed string) (int, map[string]any) {
	h.t.Helper()
	if claimed == "" {
		claimed = sum(body)
	}
	req, _ := http.NewRequest(http.MethodPut, h.api+"/layouts/"+name, bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+credential)
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set(LayoutSHA256Header, claimed)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

// readLayout GETs the layout of name with credential: the status, the body and the headers.
func (h *harness) readLayout(name, credential string) (int, []byte, http.Header) {
	h.t.Helper()
	req, _ := http.NewRequest(http.MethodGet, h.api+"/layouts/"+name, nil)
	req.Header.Set("Authorization", "Bearer "+credential)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	// A read that core ends short is an error here, with what arrived before it.
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, body, res.Header
}

func problemReason(body []byte) any {
	var out map[string]any
	_ = json.Unmarshal(body, &out)
	return out["reason"]
}

func TestAPrintWorkersLayoutIsKeptAndReadByItsName(t *testing.T) {
	spool := t.TempDir()
	t.Setenv("TMPDIR", spool)
	h := newHarness(t)
	body := bytes.Repeat([]byte("a laid-out 3MF "), 200_000) // about 3 MiB
	name := sum([]byte("the file, its repaired file, the target and the layout version"))
	if status, got, _ := h.readLayout(name, printer); status != 404 || problemReason(got) != "layout_not_found" {
		t.Fatal("before any keep:", status, string(got))
	}
	for range 2 {
		// A keep sent again answers the same, and PUTs the object once.
		status, got := h.keepLayout(name, printer, body, "")
		if status != http.StatusOK || got["sha256"] != sum(body) || got["size"] != float64(len(body)) {
			t.Fatal(status, got)
		}
	}
	if h.s3.puts != 1 {
		t.Fatalf("%d PUTs to the store", h.s3.puts)
	}
	if stored, ok := h.object("t/layout/" + sum(body)); !ok || !bytes.Equal(stored, body) {
		t.Fatalf("the content object is %d bytes", len(stored))
	}
	r := row(t, h.pool, LayoutKey(name))
	if r["kind"] != LayoutKind || r["backend_id"] != "t/layout/"+sum(body) || r["verified"] != true {
		t.Fatal(r)
	}
	// The body went through a spooled file, which is gone.
	if left, _ := os.ReadDir(spool); len(left) != 0 {
		t.Fatalf("spooled files stayed: %v", left)
	}
	if _, err := h.pool.Exec(context.Background(),
		"UPDATE store_blobs SET touched_at = now() - interval '1 day' WHERE key = $1", LayoutKey(name)); err != nil {
		t.Fatal(err)
	}
	status, read, headers := h.readLayout(name, printer)
	if status != http.StatusOK || !bytes.Equal(read, body) {
		t.Fatalf("%d, %d bytes", status, len(read))
	}
	if headers.Get(LayoutSHA256Header) != sum(body) || headers.Get("Content-Length") != strconv.Itoa(len(body)) ||
		headers.Get("X-ScadBuddy-Crud") == "" {
		t.Fatal(headers)
	}
	// The read says the layout is wanted now: the content sweep counts its grace from here.
	if !h.touchedRecently(LayoutKey(name)) {
		t.Fatal("the read did not touch the layout's row")
	}
}

func TestALaterKeepOfOtherBytesStands(t *testing.T) {
	h := newHarness(t)
	name := sum([]byte("one layout, laid out by two workers"))
	first, second := []byte("the first worker's bytes"), []byte("the second worker's bytes!")
	for _, body := range [][]byte{first, second} {
		if status, got := h.keepLayout(name, printer, body, ""); status != http.StatusOK {
			t.Fatal(status, got)
		}
	}
	status, read, headers := h.readLayout(name, printer)
	if status != http.StatusOK || !bytes.Equal(read, second) || headers.Get(LayoutSHA256Header) != sum(second) {
		t.Fatalf("%d %q", status, read)
	}
}

func TestAStoredLayoutThatIsOtherBytesIsNotReadWhole(t *testing.T) {
	h := newHarness(t)
	body := bytes.Repeat([]byte("a laid-out 3MF "), 4096)
	name := sum([]byte("a layout whose object was damaged"))
	if status, got := h.keepLayout(name, printer, body, ""); status != http.StatusOK {
		t.Fatal(status, got)
	}
	damaged := bytes.Clone(body)
	damaged[len(damaged)-1] ^= 1
	h.putObject("t/layout/"+sum(body), damaged)
	// The headers name the row's SHA-256, which the bytes are not: the caller's own check
	// fails, and core ends the answer before its declared length.
	status, read, headers := h.readLayout(name, printer)
	if status == http.StatusOK && headers.Get(LayoutSHA256Header) == sum(read) {
		t.Fatal("a damaged object was served as the layout")
	}
	// An object that is gone is no layout.
	h.dropObject("t/layout/" + sum(body))
	if status, got, _ := h.readLayout(name, printer); status != 404 || problemReason(got) != "layout_not_found" {
		t.Fatal(status, string(got))
	}
}

func TestARefusedLayout(t *testing.T) {
	h := newHarness(t)
	body := []byte("a laid-out 3MF")
	name := sum([]byte("a name"))
	for label, c := range map[string]struct {
		name, credential, claimed string
		status                    int
		reason                    string
	}{
		"kept by the render worker":            {name, render, "", 422, "kind_not_allowed"},
		"kept by another caller":               {name, core, "", 422, "kind_not_allowed"},
		"kept with another scope":              {name, "print:crud.print", "", 403, "out_of_scope"},
		"kept with no credential":              {name, "", "", 401, "no_credential"},
		"bytes that are not the SHA-256 named": {name, printer, sum([]byte("other")), 422, "upload_mismatch"},
		"no SHA-256 named":                     {name, printer, "none", 422, ""},
		"a name that is not 64 hex digits":     {strings.Repeat("z", 64), printer, "", 422, ""},
	} {
		status, got := h.keepLayout(c.name, c.credential, body, c.claimed)
		if status != c.status || (c.reason != "" && got["reason"] != c.reason) {
			t.Errorf("%s: %d %v", label, status, got)
		}
	}
	// Nothing was stored or indexed by a refused keep.
	if h.s3.puts != 0 || h.blobRow(LayoutKey(name)) != nil {
		t.Fatalf("%d PUTs, row %v", h.s3.puts, h.blobRow(LayoutKey(name)))
	}
	if status, got := h.keepLayout(name, printer, body, ""); status != http.StatusOK {
		t.Fatal(status, got)
	}
	for label, c := range map[string]struct {
		name, credential string
		status           int
		reason           string
	}{
		"read by the render worker":        {name, render, 422, "kind_not_allowed"},
		"read by another caller":           {name, core, 422, "kind_not_allowed"},
		"read with another scope":          {name, "print:crud.print", 403, "out_of_scope"},
		"a name with no layout":            {sum([]byte("another name")), printer, 404, "layout_not_found"},
		"a name that is not 64 hex digits": {strings.Repeat("z", 64), printer, 422, ""},
	} {
		status, got, _ := h.readLayout(c.name, c.credential)
		if status != c.status || (c.reason != "" && problemReason(got) != c.reason) {
			t.Errorf("%s: %d %s", label, status, got)
		}
	}
	// A row of another kind under a layout's key is not read as a layout.
	other := []byte("a piece, never a layout")
	piece := sum([]byte("a name a piece took"))
	h.insertRow(LayoutKey(piece), sum(other), "s3", "t/piece/"+sum(other), len(other))
	h.putObject("t/piece/"+sum(other), other)
	if status, got, _ := h.readLayout(piece, printer); status != 404 || problemReason(got) != "layout_not_found" {
		t.Fatal(status, string(got))
	}
	// The print worker's credential begins no presigned upload, of a layout or of the kind
	// any other caller may begin: its pod reaches no presigned URL.
	for _, kind := range []string{LayoutKind, "tag_dump", "piece"} {
		ticket := ask(body)
		ticket["kind"] = kind
		if status, got := h.post("/uploads", printer, ticket); status != 422 || got["reason"] != "kind_not_allowed" {
			t.Fatal(kind, status, got)
		}
	}
}

func TestAKeepWaitsForASpoolSlot(t *testing.T) {
	h := newHarness(t)
	h.blobs.SlotWait = 50 * time.Millisecond
	body := []byte("a laid-out 3MF")
	name := sum([]byte("a layout behind other layouts"))
	// Every slot is taken by a keep that spools its body.
	release := make([]func(), 0, layoutSlots)
	for range layoutSlots {
		free, err := h.blobs.layoutSlot(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		release = append(release, free)
	}
	if status, got := h.keepLayout(name, printer, body, ""); status != 503 || got["reason"] != "store_busy" {
		t.Fatal(status, got)
	}
	if h.s3.puts != 0 || h.blobRow(LayoutKey(name)) != nil {
		t.Fatal("a keep that got no slot stored something")
	}
	release[0]()
	if status, got := h.keepLayout(name, printer, body, ""); status != http.StatusOK {
		t.Fatal(status, got)
	}
	release[1]()
}

func TestAKeepCoreCannotSpoolSaysSo(t *testing.T) {
	h := newHarness(t)
	// No such directory: the spool's file cannot be made.
	t.Setenv("TMPDIR", filepath.Join(t.TempDir(), "gone"))
	name := sum([]byte("a layout core has no room for"))
	status, got := h.keepLayout(name, printer, []byte("a laid-out 3MF"), "")
	// Not store_busy, which a worker sends again at once: no try goes better until core's
	// disk does.
	if status != 503 || got["reason"] != "spool_unavailable" {
		t.Fatal(status, got)
	}
	if h.s3.puts != 0 || h.blobRow(LayoutKey(name)) != nil {
		t.Fatal("a keep that was not spooled stored something")
	}
}

func TestALayoutPastTheLimitIsRefused(t *testing.T) {
	h := newHarness(t)
	// The declared length is refused before a byte is read.
	req, _ := http.NewRequest(http.MethodPut, h.api+"/layouts/"+sum([]byte("too large")), http.NoBody)
	req.ContentLength = layoutMax + 1
	req.Body = io.NopCloser(io.LimitReader(zeros{}, layoutMax+1))
	req.Header.Set("Authorization", "Bearer "+printer)
	req.Header.Set(LayoutSHA256Header, sum(nil))
	res, err := http.DefaultClient.Do(req)
	if err == nil {
		defer res.Body.Close()
		if res.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatal(res.StatusCode)
		}
	}
	// A server may close the connection on a body it refused: either way nothing was stored.
	if h.s3.puts != 0 {
		t.Fatalf("%d PUTs to the store", h.s3.puts)
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}
