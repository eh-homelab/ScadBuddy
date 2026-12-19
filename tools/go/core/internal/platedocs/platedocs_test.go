package platedocs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

const (
	sha     = "aa11bb22cc33dd44ee55ff66aa11bb22cc33dd44ee55ff66aa11bb22cc33dd44"
	docKey  = DocumentKeyPrefix + sha
	meshOne = "plate_mesh-1111"
	meshTwo = "plate_mesh-2222"
)

var document = `{"version":1,"plates":[{"id":"pl1","objects":["o1"]}],"objects":{},` +
	`"parts":{"o1.p1":{"mesh":{"name":"` + meshOne + `","mediaType":"model/3mf"}},` +
	`"o1.p2":{"mesh":{"name":"` + meshTwo + `","mediaType":"model/3mf"}},` +
	`"o2.p1":{"mesh":{"name":"` + meshOne + `","mediaType":"model/3mf"}}}}`

type fakeSources struct{}

func (fakeSources) OutputSHA(_ context.Context, id string) (string, bool, error) {
	switch id {
	case "out-1":
		return sha, true, nil
	case "no-model":
		return "", true, nil
	}
	return "", false, nil
}

func (fakeSources) LibrarySHA(_ context.Context, id int64) (string, bool, error) {
	if id == 1000000007 {
		return sha, true, nil
	}
	return "", false, nil
}

// fakeBlobs is a blob store of rows by key; touched records each Touch.
type fakeBlobs struct {
	mu      sync.Mutex
	rows    map[string][]byte
	touched [][]string
	err     error
	// open, when set, is the stream Open answers for every key.
	open io.Reader
}

func (b *fakeBlobs) Read(_ context.Context, key string, limit int64) ([]byte, bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.err != nil {
		return nil, false, b.err
	}
	data, found := b.rows[key]
	if int64(len(data)) > limit {
		return nil, false, ErrTooLarge
	}
	return data, found, nil
}

func (b *fakeBlobs) Open(ctx context.Context, key string, limit int64) (io.ReadCloser, int64, bool, error) {
	data, found, err := b.Read(ctx, key, limit)
	if err != nil || !found {
		return nil, 0, found, err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.open != nil {
		return io.NopCloser(b.open), int64(len(data)), true, nil
	}
	return io.NopCloser(bytes.NewReader(data)), int64(len(data)), true, nil
}

func (b *fakeBlobs) Touch(_ context.Context, keys []string) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.touched = append(b.touched, slices.Clone(keys))
	n := 0
	for _, k := range keys {
		if _, found := b.rows[k]; found {
			n++
		}
	}
	return n, nil
}

func (b *fakeBlobs) keep() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.rows[docKey] = []byte(document)
	b.rows[meshOne] = []byte("m1")
	b.rows[meshTwo] = []byte("m2")
}

// fakeStarter records each write, and answers with answer (nil: the activity keeps the
// document and answers its key).
type fakeStarter struct {
	mu     sync.Mutex
	writes []libraryrun.Write
	blobs  *fakeBlobs
	answer func(libraryrun.Write) (json.RawMessage, error)
}

func (f *fakeStarter) Run(_ context.Context, w libraryrun.Write) (json.RawMessage, error) {
	f.mu.Lock()
	f.writes = append(f.writes, w)
	answer := f.answer
	f.mu.Unlock()
	if answer != nil {
		return answer(w)
	}
	f.blobs.keep()
	return json.RawMessage(`{"key":"` + docKey + `"}`), nil
}

func serve(blobs Blobs, starter libraryrun.Starter, path string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	for _, p := range Public(fakeSources{}, blobs, starter) {
		mux.Handle(p.Pattern, p.Handler)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

func code(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var problem struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil {
		t.Fatalf("%d %q", rec.Code, rec.Body)
	}
	return problem.Code
}

func TestAKeptDocumentIsServedAndTouchedWithItsMeshes(t *testing.T) {
	blobs := &fakeBlobs{rows: map[string][]byte{}}
	blobs.keep()
	starter := &fakeStarter{blobs: blobs}
	for _, path := range []string{"/api/v1/outputs/out-1/plate-document", "/api/v1/library/files/1000000007/plate-document"} {
		rec := serve(blobs, starter, path)
		if rec.Code != http.StatusOK || rec.Body.String() != document {
			t.Fatalf("%s: %d %q", path, rec.Code, rec.Body)
		}
		if rec.Header().Get("Content-Type") != "application/json" || rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: headers %v", path, rec.Header())
		}
	}
	if len(starter.writes) != 0 {
		t.Errorf("a kept document ran the activity: %v", starter.writes)
	}
	last := blobs.touched[len(blobs.touched)-1]
	if last[0] != docKey || len(last) != 3 || !slices.Contains(last, meshOne) || !slices.Contains(last, meshTwo) {
		t.Errorf("touched %v, want the document and each mesh once", last)
	}
}

// An output saved before documents existed has none: its first read makes it.
func TestAnOlderOutputGetsItsDocumentOnItsFirstRead(t *testing.T) {
	blobs := &fakeBlobs{rows: map[string][]byte{}}
	starter := &fakeStarter{blobs: blobs}
	rec := serve(blobs, starter, "/api/v1/outputs/out-1/plate-document")
	if rec.Code != http.StatusOK || rec.Body.String() != document {
		t.Fatalf("%d %q", rec.Code, rec.Body)
	}
	if len(starter.writes) != 1 {
		t.Fatalf("writes %v", starter.writes)
	}
	w := starter.writes[0]
	if w.Activity != "plate_document_make" || w.Timeout != makeTimeout || w.WorkflowID != "plate-document-v2-"+sha {
		t.Errorf("write %+v", w)
	}
	if got := jsonv.Dumps(w.Input); got != `{"output_id":"out-1"}` {
		t.Errorf("input %s", got)
	}
	// The library's read of the same file joins the same run.
	blobs.rows = map[string][]byte{}
	serve(blobs, starter, "/api/v1/library/files/1000000007/plate-document")
	if w := starter.writes[1]; w.WorkflowID != "plate-document-v2-"+sha || jsonv.Dumps(w.Input) != `{"library_file_id":1000000007}` {
		t.Errorf("library write %+v", w)
	}
}

func TestADocumentWhoseMeshWasSweptIsMadeAgain(t *testing.T) {
	blobs := &fakeBlobs{rows: map[string][]byte{}}
	blobs.keep()
	delete(blobs.rows, meshTwo)
	starter := &fakeStarter{blobs: blobs}
	rec := serve(blobs, starter, "/api/v1/outputs/out-1/plate-document")
	if rec.Code != http.StatusOK || len(starter.writes) != 1 {
		t.Fatalf("%d %q, writes %d", rec.Code, rec.Body, len(starter.writes))
	}
}

func TestTheRoutesProblems(t *testing.T) {
	failure := func(typ string) func(libraryrun.Write) (json.RawMessage, error) {
		return func(libraryrun.Write) (json.RawMessage, error) {
			return nil, &libraryrun.Failure{Type: typ, Message: "the file is not a 3MF package"}
		}
	}
	for _, c := range []struct {
		name, path string
		answer     func(libraryrun.Write) (json.RawMessage, error)
		noStarter  bool
		readErr    error
		status     int
		code       string
	}{
		{name: "no output", path: "/api/v1/outputs/nope/plate-document", status: 404, code: outputNotFound},
		{name: "no model", path: "/api/v1/outputs/no-model/plate-document", status: 409, code: outputHasNoModel},
		{name: "no file", path: "/api/v1/library/files/9/plate-document", status: 404, code: fileNotFound},
		{name: "a bad id", path: "/api/v1/library/files/x/plate-document", status: 404, code: fileNotFound},
		{name: "no Temporal", path: "/api/v1/outputs/out-1/plate-document", noStarter: true, status: 503, code: writesNotConfigured},
		{name: "unreadable", path: "/api/v1/outputs/out-1/plate-document", answer: failure(unreadable3MF), status: 422, code: unreadable3MF},
		{name: "gone meanwhile", path: "/api/v1/outputs/out-1/plate-document", answer: failure(outputNotFound), status: 404, code: outputNotFound},
		{name: "timed out", path: "/api/v1/outputs/out-1/plate-document", answer: failure(libraryrun.TimeoutFailure), status: 503, code: documentPending},
		{name: "no answer", path: "/api/v1/outputs/out-1/plate-document",
			answer: func(libraryrun.Write) (json.RawMessage, error) { return nil, context.DeadlineExceeded }, status: 503, code: documentPending},
		{name: "not S3", path: "/api/v1/outputs/out-1/plate-document", readErr: blobstore.ErrNotConfigured, status: 503, code: storeNotConfigured},
		{name: "no store for the activity", path: "/api/v1/outputs/out-1/plate-document", answer: failure(storeNotConfigured), status: 503, code: storeNotConfigured},
		{name: "the model changed meanwhile", path: "/api/v1/outputs/out-1/plate-document",
			answer: func(libraryrun.Write) (json.RawMessage, error) {
				return json.RawMessage(`{"key":"` + DocumentKeyPrefix + strings.Repeat("b", 64) + `"}`), nil
			}, status: 503, code: documentPending},
		{name: "an answer with no key", path: "/api/v1/outputs/out-1/plate-document",
			answer: func(libraryrun.Write) (json.RawMessage, error) { return json.RawMessage(`{}`), nil }, status: 500},
		{name: "an answer of null", path: "/api/v1/outputs/out-1/plate-document",
			answer: func(libraryrun.Write) (json.RawMessage, error) { return json.RawMessage(`null`), nil }, status: 500},
	} {
		t.Run(c.name, func(t *testing.T) {
			blobs := &fakeBlobs{rows: map[string][]byte{}, err: c.readErr}
			var starter libraryrun.Starter
			if !c.noStarter {
				starter = &fakeStarter{blobs: blobs, answer: c.answer}
			}
			rec := serve(blobs, starter, c.path)
			if rec.Code != c.status || code(t, rec) != c.code {
				t.Errorf("%d %q, want %d %s", rec.Code, rec.Body, c.status, c.code)
			}
		})
	}
}

func TestAnUnknownFailureIsAServerError(t *testing.T) {
	blobs := &fakeBlobs{rows: map[string][]byte{}}
	starter := &fakeStarter{blobs: blobs, answer: func(libraryrun.Write) (json.RawMessage, error) {
		return nil, &libraryrun.Failure{Type: "ValueError", Message: "boom"}
	}}
	rec := serve(blobs, starter, "/api/v1/outputs/out-1/plate-document")
	if rec.Code != http.StatusInternalServerError || strings.Contains(rec.Body.String(), "boom") {
		t.Errorf("%d %q", rec.Code, rec.Body)
	}
}

func TestReadAllRefusesPastItsLimit(t *testing.T) {
	if _, err := readAll(strings.NewReader("12345"), 4); !errors.Is(err, ErrTooLarge) {
		t.Errorf("%v", err)
	}
	if body, err := readAll(strings.NewReader("1234"), 4); err != nil || string(body) != "1234" {
		t.Errorf("%q %v", body, err)
	}
}

func TestAMeshIsServedByItsNameAndTouched(t *testing.T) {
	name := "plate_mesh-" + strings.Repeat("ab", 32)
	blobs := &fakeBlobs{rows: map[string][]byte{name: []byte("PK mesh")}}
	rec := serve(blobs, nil, "/api/v1/plate-meshes/"+name)
	if rec.Code != http.StatusOK || rec.Body.String() != "PK mesh" {
		t.Fatalf("got %d %q", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Type"); got != "model/3mf" {
		t.Errorf("content type %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); !strings.Contains(got, "immutable") {
		t.Errorf("cache control %q", got)
	}
	if want := [][]string{{name}}; !slices.EqualFunc(blobs.touched, want, slices.Equal) {
		t.Errorf("touched %v, want %v", blobs.touched, want)
	}
}

func TestAMeshReadsProblems(t *testing.T) {
	kept := "plate_mesh-" + strings.Repeat("cd", 32)
	cases := []struct {
		name, path string
		blobs      *fakeBlobs
		status     int
		code       string
	}{
		{"not a mesh name", "/api/v1/plate-meshes/plate_document-v2-" + sha, &fakeBlobs{rows: map[string][]byte{docKey: []byte("{}")}}, 404, meshNotFound},
		{"upper case", "/api/v1/plate-meshes/plate_mesh-" + strings.Repeat("AB", 32), &fakeBlobs{}, 404, meshNotFound},
		{"not kept", "/api/v1/plate-meshes/" + kept, &fakeBlobs{}, 404, meshNotFound},
		{"too large", "/api/v1/plate-meshes/" + kept, &fakeBlobs{rows: map[string][]byte{kept: make([]byte, MeshLimit+1)}}, 422, meshTooLarge},
		{"no store", "/api/v1/plate-meshes/" + kept, &fakeBlobs{err: blobstore.ErrNotConfigured}, 503, storeNotConfigured},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := serve(c.blobs, nil, c.path)
			if rec.Code != c.status || code(t, rec) != c.code {
				t.Fatalf("got %d %q, want %d %q", rec.Code, code(t, rec), c.status, c.code)
			}
		})
	}
}

// chunks is a reader that answers each of its chunks, then err.
type chunks struct {
	parts [][]byte
	err   error
}

func (c *chunks) Read(p []byte) (int, error) {
	if len(c.parts) == 0 {
		return 0, c.err
	}
	n := copy(p, c.parts[0])
	c.parts = c.parts[1:]
	return n, nil
}

func TestAMeshCheckedAtItsEndSendsNoneOfItsLastChunkWhenTheCheckFails(t *testing.T) {
	var sent bytes.Buffer
	wrote, err := sendChecked(&sent, &chunks{parts: [][]byte{[]byte("one"), []byte("two")}, err: blobstore.ErrBlobMismatch})
	if !errors.Is(err, blobstore.ErrBlobMismatch) || !wrote || sent.String() != "one" {
		t.Fatalf("sent %q, wrote %v, err %v", sent.String(), wrote, err)
	}
	sent.Reset()
	wrote, err = sendChecked(&sent, &chunks{parts: [][]byte{[]byte("one"), []byte("two")}, err: io.EOF})
	if err != nil || !wrote || sent.String() != "onetwo" {
		t.Fatalf("sent %q, wrote %v, err %v", sent.String(), wrote, err)
	}
}

func TestAMeshThatFailsItsCheckBeforeAByteIsAProblem(t *testing.T) {
	name := "plate_mesh-" + strings.Repeat("ef", 32)
	blobs := &fakeBlobs{rows: map[string][]byte{name: []byte("m")}, open: &chunks{err: blobstore.ErrBlobMismatch}}
	rec := serve(blobs, nil, "/api/v1/plate-meshes/"+name)
	if rec.Code != http.StatusInternalServerError || rec.Header().Get("Cache-Control") != "" {
		t.Fatalf("got %d %q, cache %q", rec.Code, rec.Body.String(), rec.Header().Get("Cache-Control"))
	}
}

func TestAMeshThatFailsItsCheckAfterItsFirstChunkIsCutShortOfItsLength(t *testing.T) {
	name := "plate_mesh-" + strings.Repeat("fe", 32)
	blobs := &fakeBlobs{
		rows: map[string][]byte{name: []byte("onetwo")},
		open: &chunks{parts: [][]byte{[]byte("one"), []byte("two")}, err: blobstore.ErrBlobMismatch},
	}
	rec := serve(blobs, nil, "/api/v1/plate-meshes/"+name)
	// The status and headers went with the first chunk; the held last chunk never did, so the
	// body is shorter than its Content-Length and the browser keeps none of it.
	if rec.Code != http.StatusOK || rec.Body.String() != "one" {
		t.Fatalf("got %d %q", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Length"); got != "6" {
		t.Errorf("content length %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); !strings.Contains(got, "immutable") {
		t.Errorf("cache control %q", got)
	}
}
