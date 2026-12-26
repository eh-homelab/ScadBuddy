package invoicefiles

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/log"
	"go.temporal.io/sdk/worker"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/activities"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// s3 is a store that checks what a presigned URL signs in: each PUT's signed headers and
// its checksum. It answers GET, HEAD and DELETE as S3 does.
type s3 struct {
	mu      sync.Mutex
	objects map[string][]byte
	// puts counts the PUTs it answered 200, by path.
	puts map[string]int
	// failNext, when set, refuses the next PUT of a staging object with 500.
	failNext bool
}

func (f *s3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	q := r.URL.Query()
	if q.Get("X-Amz-Signature") == "" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	switch r.Method {
	case http.MethodPut:
		if f.failNext && strings.Contains(r.URL.Path, "staging") {
			f.failNext = false
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		for _, name := range strings.Split(q.Get("X-Amz-SignedHeaders"), ";") {
			if name != "host" && name != "content-length" && r.Header.Get(name) == "" {
				w.WriteHeader(http.StatusForbidden)
				return
			}
		}
		body, _ := io.ReadAll(r.Body)
		sum := sha256.Sum256(body)
		if want := r.Header.Get("x-amz-checksum-sha256"); want != "" && want != base64.StdEncoding.EncodeToString(sum[:]) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		f.objects[r.URL.Path] = body
		f.puts[r.URL.Path]++
	case http.MethodGet:
		body, ok := f.objects[r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write(body)
	case http.MethodHead:
		if _, ok := f.objects[r.URL.Path]; !ok {
			w.WriteHeader(http.StatusNotFound)
		}
	case http.MethodDelete:
		delete(f.objects, r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	}
}

func (f *s3) staged() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for path := range f.objects {
		if strings.Contains(path, "staging") {
			n++
		}
	}
	return n
}

// uploads is the area over a test database, a store and a Temporal dev server whose worker
// runs the inventory's activities.
type uploads struct {
	t     *testing.T
	pool  *pgxpool.Pool
	blobs *blobstore.Blobs
	store *s3
	api   string
	who   auth.Caller
}

func temporalDevServer(t *testing.T) client.Client {
	t.Helper()
	cli := os.Getenv("SCADBUDDY_TEST_TEMPORAL_DEV_SERVER")
	if cli == "" {
		found, err := exec.LookPath("temporal")
		if err != nil {
			if os.Getenv("GITHUB_ACTIONS") == "true" {
				t.Fatal("the temporal CLI is not on PATH; go-module-ci.yml installs it")
			}
			t.Skip("the temporal CLI is not on PATH")
		}
		cli = found
	}
	free := func() string {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
		return l.Addr().String()
	}
	address := free()
	_, port, _ := net.SplitHostPort(address)
	_, uiPort, _ := net.SplitHostPort(free())
	server := exec.Command(cli, "server", "start-dev", "--headless", "--ip", "127.0.0.1", "--port", port,
		"--ui-port", uiPort, "--namespace", "scadbuddy", "--log-level", "error")
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = server.Process.Kill()
		_ = server.Wait()
	})
	dial := func() (client.Client, error) {
		return client.Dial(client.Options{HostPort: address, Namespace: "scadbuddy",
			Logger: log.NewStructuredLogger(slog.New(slog.DiscardHandler))})
	}
	c, err := dial()
	for deadline := time.Now().Add(30 * time.Second); err != nil; c, err = dial() {
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Cleanup(c.Close)
	return c
}

func newUploads(t *testing.T, c client.Client) *uploads {
	t.Helper()
	return newUploadsWith(t, c, nil)
}

// newUploadsWith is newUploads with set, when not nil, given the area before it serves. With no
// client no worker runs, and set gives the area its Writes.
func newUploadsWith(t *testing.T, c client.Client, set func(*Uploads)) *uploads {
	t.Helper()
	pool := testdb.New(t)
	store := &s3{objects: map[string][]byte{}, puts: map[string]int{}}
	server := httptest.NewServer(store)
	t.Cleanup(server.Close)
	env := map[string]string{
		"SCADBUDDY_STORE_BACKEND":              "s3",
		"SCADBUDDY_STORE_S3_ENDPOINT":          server.URL,
		"SCADBUDDY_STORE_S3_BUCKET":            "sb-test",
		"SCADBUDDY_STORE_S3_PREFIX":            "t",
		"SCADBUDDY_STORE_S3_ACCESS_KEY_ID":     "testing",
		"SCADBUDDY_STORE_S3_SECRET_ACCESS_KEY": "testing",
	}
	blobs := &blobstore.Blobs{Pool: pool, Keys: &seal.Keys{Current: seal.NewKEK(make([]byte, 32))},
		LookupEnv: func(n string) (string, bool) { v, ok := env[n]; return v, ok },
		HTTP:      server.Client(), Stream: server.Client(), Now: time.Now}
	queue := "inventory-" + strings.ReplaceAll(t.Name(), "/", "-")
	if c != nil {
		w := worker.New(c, queue, worker.Options{})
		activities.Register(w, activities.New(pool, "USD"))
		if err := w.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(w.Stop)
	}
	u := &uploads{t: t, pool: pool, blobs: blobs, store: store,
		who: auth.Caller{Kind: auth.KindPerson, Principal: "user:test#ada", SessionKind: "login"}}
	area := &Uploads{Pool: pool, Blobs: blobs, Writes: TemporalWrites{Client: c, Queue: queue}}
	if set != nil {
		set(area)
	}
	mux := http.NewServeMux()
	for _, p := range area.Public() {
		handler := p.Handler
		mux.Handle(p.Pattern, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			handler.ServeHTTP(w, r.WithContext(auth.WithCaller(r.Context(), u.who)))
		}))
	}
	api := httptest.NewServer(mux)
	t.Cleanup(api.Close)
	u.api = api.URL
	return u
}

func (u *uploads) invoice() string {
	u.t.Helper()
	var id string
	if err := u.pool.QueryRow(context.Background(), `WITH s AS (INSERT INTO suppliers (name) VALUES ('Shop ' || gen_random_uuid()) RETURNING id)
		INSERT INTO invoices (supplier_id, invoice_date, currency, subtotal, total)
		SELECT id, '2026-11-01', 'USD', 1, 1 FROM s RETURNING id::text`).Scan(&id); err != nil {
		u.t.Fatal(err)
	}
	return id
}

func (u *uploads) post(path string, body any) (int, map[string]any) {
	u.t.Helper()
	var raw []byte
	if body != nil {
		raw, _ = json.Marshal(body)
	}
	res, err := http.Post(u.api+path, "application/json", bytes.NewReader(raw))
	if err != nil {
		u.t.Fatal(err)
	}
	defer res.Body.Close()
	var v map[string]any
	_ = json.NewDecoder(res.Body).Decode(&v)
	return res.StatusCode, v
}

func (u *uploads) begin(invoice, name string, body []byte, mediaType string) (int, map[string]any) {
	u.t.Helper()
	sum := sha256.Sum256(body)
	return u.post("/api/v1/inventory/invoices/"+invoice+"/file/uploads",
		map[string]any{"name": name, "size": len(body), "sha256": hex.EncodeToString(sum[:]), "media_type": mediaType})
}

// put sends body to the upload's URL with the headers it names, as the page does.
func (u *uploads) put(upload map[string]any, body []byte) int {
	u.t.Helper()
	req, _ := http.NewRequest(http.MethodPut, upload["url"].(string), bytes.NewReader(body))
	for name, value := range upload["headers"].(map[string]any) {
		req.Header.Set(name, value.(string))
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		u.t.Fatal(err)
	}
	_ = res.Body.Close()
	return res.StatusCode
}

func (u *uploads) commit(invoice string, upload map[string]any) (int, map[string]any) {
	u.t.Helper()
	return u.post("/api/v1/inventory/invoices/"+invoice+"/file/uploads/"+
		url.PathEscape(upload["upload_id"].(string))+"/commit", nil)
}

func (u *uploads) begun(invoice, name string, body []byte, mediaType string) map[string]any {
	u.t.Helper()
	status, upload := u.begin(invoice, name, body, mediaType)
	if status != http.StatusOK {
		u.t.Fatalf("begin: %d %v", status, upload)
	}
	return upload
}

// file is the invoice's recorded file and how many blob_refs hold a blob for it.
func (u *uploads) file(invoice string) (key, name, mediaType *string, size *int64, holds int) {
	u.t.Helper()
	if err := u.pool.QueryRow(context.Background(), `SELECT file_key, file_name, file_media_type, file_size,
		(SELECT count(*) FROM blob_refs WHERE holder_kind = 'filament_invoice' AND holder_id = $1)
		FROM invoices WHERE id = $1::uuid`, invoice).Scan(&key, &name, &mediaType, &size, &holds); err != nil {
		u.t.Fatal(err)
	}
	return key, name, mediaType, size, holds
}

var pdf = []byte("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n")

func reason(v map[string]any) any { return v["reason"] }

func TestAnInvoiceFileUploadsThroughAPresignedURL(t *testing.T) {
	c := temporalDevServer(t)

	t.Run("a commit stores the bytes as an attachment and records them as the invoice's file", func(t *testing.T) {
		u := newUploads(t, c)
		invoice := u.invoice()
		upload := u.begun(invoice, `C:\scans\march invoice.pdf`, pdf, "application/pdf")
		if status := u.put(upload, pdf); status != http.StatusOK {
			t.Fatalf("put: %d", status)
		}
		status, ref := u.commit(invoice, upload)
		if status != http.StatusOK {
			t.Fatalf("commit: %d %v", status, ref)
		}
		if ref["name"] != "march invoice.pdf" || ref["media_type"] != "application/pdf" || ref["size"] != float64(len(pdf)) {
			t.Fatalf("answer: %v", ref)
		}
		sum := sha256.Sum256(pdf)
		key, name, mediaType, size, holds := u.file(invoice)
		if *key != "attachment-"+hex.EncodeToString(sum[:]) || *name != "march invoice.pdf" ||
			*mediaType != "application/pdf" || *size != int64(len(pdf)) || holds != 1 {
			t.Fatalf("recorded: %s %s %s %d holds %d", *key, *name, *mediaType, *size, holds)
		}
		// As the API's multipart upload keeps it: a piece blob whose one file is "file".
		data, found, err := u.blobs.ReadFile(context.Background(), *key, blobstore.FileEntry, 1<<20)
		if err != nil || !found || !bytes.Equal(data, pdf) {
			t.Fatalf("the blob's file: %q %v %v", data, found, err)
		}
		var kind string
		if err := u.pool.QueryRow(context.Background(), `SELECT kind FROM store_blobs WHERE key = $1`, *key).Scan(&kind); err != nil || kind != "piece" {
			t.Fatalf("the blob's kind: %q %v", kind, err)
		}
		if n := u.store.staged(); n != 0 {
			t.Fatalf("%d staging objects are left", n)
		}
	})

	t.Run("a commit whose record is not written within its wait is file_pending", func(t *testing.T) {
		// No worker serves this queue, so the activity never answers.
		u := newUploadsWith(t, c, func(a *Uploads) {
			a.Writes = TemporalWrites{Client: c, Queue: "idle-" + strings.ReplaceAll(t.Name(), "/", "-"), Wait: 300 * time.Millisecond}
		})
		invoice := u.invoice()
		upload := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
		u.put(upload, pdf)
		status, problem := u.commit(invoice, upload)
		if status != http.StatusServiceUnavailable || reason(problem) != "file_pending" {
			t.Fatalf("commit: %d %v", status, problem)
		}
		if key, _, _, _, _ := u.file(invoice); key != nil {
			t.Fatalf("recorded before the activity answered: %s", *key)
		}
	})

	t.Run("a commit sent again answers what the first did and records the file once", func(t *testing.T) {
		u := newUploads(t, c)
		invoice := u.invoice()
		upload := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
		u.put(upload, pdf)
		first, a := u.commit(invoice, upload)
		var before time.Time
		if err := u.pool.QueryRow(context.Background(), `SELECT updated_at FROM invoices WHERE id = $1::uuid`, invoice).Scan(&before); err != nil {
			t.Fatal(err)
		}
		again, b := u.commit(invoice, upload)
		if first != http.StatusOK || again != http.StatusOK {
			t.Fatalf("commits: %d %v, %d %v", first, a, again, b)
		}
		if !jsonEqual(a, b) {
			t.Fatalf("answers differ: %v and %v", a, b)
		}
		var after time.Time
		if err := u.pool.QueryRow(context.Background(), `SELECT updated_at FROM invoices WHERE id = $1::uuid`, invoice).Scan(&after); err != nil {
			t.Fatal(err)
		}
		if !after.Equal(before) {
			t.Fatalf("the second commit wrote the invoice again: %v then %v", before, after)
		}
		if _, _, _, _, holds := u.file(invoice); holds != 1 {
			t.Fatalf("holds: %d", holds)
		}
	})

	t.Run("a PUT that failed is sent again on the same URL", func(t *testing.T) {
		u := newUploads(t, c)
		invoice := u.invoice()
		upload := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
		u.store.failNext = true
		if status := u.put(upload, pdf); status != http.StatusInternalServerError {
			t.Fatalf("first put: %d", status)
		}
		if status := u.put(upload, pdf); status != http.StatusOK {
			t.Fatalf("second put: %d", status)
		}
		if status, v := u.commit(invoice, upload); status != http.StatusOK {
			t.Fatalf("commit: %d %v", status, v)
		}
	})

	t.Run("a commit with nothing uploaded is refused", func(t *testing.T) {
		u := newUploads(t, c)
		invoice := u.invoice()
		upload := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
		status, v := u.commit(invoice, upload)
		if status != http.StatusConflict || reason(v) != "upload_not_received" {
			t.Fatalf("commit: %d %v", status, v)
		}
		if key, _, _, _, _ := u.file(invoice); key != nil {
			t.Fatalf("a file was recorded: %s", *key)
		}
	})

	t.Run("bytes that are not the type begin was given are refused, and nothing is recorded", func(t *testing.T) {
		u := newUploads(t, c)
		invoice := u.invoice()
		png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 40))
		upload := u.begun(invoice, "invoice.pdf", png, "application/pdf")
		u.put(upload, png)
		status, v := u.commit(invoice, upload)
		if status != http.StatusUnsupportedMediaType || reason(v) != "file_not_supported" {
			t.Fatalf("commit: %d %v", status, v)
		}
		if key, _, _, _, _ := u.file(invoice); key != nil {
			t.Fatalf("a file was recorded: %s", *key)
		}
	})

	t.Run("another person's commit, or another invoice's, finds no upload", func(t *testing.T) {
		u := newUploads(t, c)
		invoice, other := u.invoice(), u.invoice()
		upload := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
		u.put(upload, pdf)
		if status, v := u.commit(other, upload); status != http.StatusNotFound || reason(v) != "upload_not_found" {
			t.Fatalf("another invoice: %d %v", status, v)
		}
		u.who = auth.Caller{Kind: auth.KindPerson, Principal: "user:test#bea", SessionKind: "login"}
		if status, v := u.commit(invoice, upload); status != http.StatusNotFound || reason(v) != "upload_not_found" {
			t.Fatalf("another person: %d %v", status, v)
		}
	})

	t.Run("a commit for an invoice gone since begin answers the activity's refusal", func(t *testing.T) {
		u := newUploads(t, c)
		invoice := u.invoice()
		upload := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
		u.put(upload, pdf)
		if _, err := u.pool.Exec(context.Background(), `DELETE FROM invoices WHERE id = $1::uuid`, invoice); err != nil {
			t.Fatal(err)
		}
		status, v := u.commit(invoice, upload)
		if status != http.StatusNotFound || reason(v) != "invoice_not_found" || v["code"] != "invoice_not_found" {
			t.Fatalf("commit: %d %v", status, v)
		}
	})

	t.Run("begin refuses what an invoice's file cannot be", func(t *testing.T) {
		u := newUploads(t, c)
		invoice := u.invoice()
		cases := []struct {
			invoice, mediaType string
			body               []byte
			status             int
			reason             string
		}{
			{"00000000-0000-0000-0000-000000000000", "application/pdf", pdf, http.StatusNotFound, "invoice_not_found"},
			{invoice, "text/plain", pdf, http.StatusUnsupportedMediaType, "file_not_supported"},
			{invoice, "image/gif", pdf, http.StatusUnsupportedMediaType, "file_not_supported"},
			{invoice, "application/pdf", nil, http.StatusUnprocessableEntity, "file_empty"},
		}
		for _, c := range cases {
			if status, v := u.begin(c.invoice, "f", c.body, c.mediaType); status != c.status || reason(v) != c.reason {
				t.Errorf("%s %s: %d %v", c.invoice, c.mediaType, status, v)
			}
		}
		sum := sha256.Sum256(pdf)
		status, v := u.post("/api/v1/inventory/invoices/"+invoice+"/file/uploads", map[string]any{
			"name": "big.pdf", "size": FileMax + 1, "sha256": hex.EncodeToString(sum[:]), "media_type": "application/pdf"})
		if status != http.StatusRequestEntityTooLarge || reason(v) != "upload_too_large" {
			t.Errorf("too large: %d %v", status, v)
		}
	})

	t.Run("begin refuses a size past media_upload_max_bytes below FileMax", func(t *testing.T) {
		u := newUploads(t, c)
		invoice := u.invoice()
		const setting = 1 << 20
		if _, err := u.pool.Exec(context.Background(),
			`INSERT INTO settings (name, value) VALUES ('media_upload_max_bytes', $1::jsonb)`, `1048576`); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(pdf)
		size := func(n int) (int, map[string]any) {
			return u.post("/api/v1/inventory/invoices/"+invoice+"/file/uploads", map[string]any{
				"name": "big.pdf", "size": n, "sha256": hex.EncodeToString(sum[:]), "media_type": "application/pdf"})
		}
		if status, v := size(setting + 1); status != http.StatusRequestEntityTooLarge || reason(v) != "upload_too_large" {
			t.Errorf("past the setting: %d %v", status, v)
		}
		if status, v := size(setting); status != http.StatusOK {
			t.Errorf("at the setting: %d %v", status, v)
		}
	})
}

func TestTheFileLimitReadsMediaUploadMaxBytesAsPython(t *testing.T) {
	for _, c := range []struct {
		stored string
		env    string
		want   int64
	}{
		{"", "", FileMax},
		{"1048576", "", 1 << 20},
		{"1048576.0", "", 1 << 20},
		{`" 2048 "`, "", 2048},
		{"true", "", 1},
		// Refused rows follow the environment, then the default.
		{"0", "4096", 4096},
		{"-1", "", FileMax},
		{"1.5", "", FileMax},
		{"null", "", FileMax},
		{`"1e6"`, "", FileMax},
		{"", " 8192 ", 8192},
		{"", "nope", FileMax},
		{"99999999999999999999", "", FileMax},
		{"1e19", "4096", FileMax},
		{"-1e19", "4096", 4096},
	} {
		var stored []byte
		if c.stored != "" {
			stored = []byte(c.stored)
		}
		env := func(string) (string, bool) { return c.env, c.env != "" }
		if got := fileLimit(context.Background(), stored, env); got != c.want {
			t.Errorf("stored %q env %q: %d, want %d", c.stored, c.env, got, c.want)
		}
	}
}

func jsonEqual(a, b any) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return bytes.Equal(x, y)
}

func TestCleanNameIsAttachmentsCleanFilename(t *testing.T) {
	long := strings.Repeat("a", 300)
	for sent, want := range map[string]string{
		"invoice.pdf":                "invoice.pdf",
		`C:\scans\march invoice.pdf`: "march invoice.pdf",
		"../../etc/passwd":           "passwd",
		"bad\x00name\x1f.pdf":        "badname.pdf",
		"   ":                        "file",
		"/":                          "file",
		long + ".pdf":                strings.Repeat("a", nameMax-4) + ".pdf",
		long:                         strings.Repeat("a", nameMax),
	} {
		if got := CleanName(sent); got != want {
			t.Errorf("CleanName(%q) = %q, want %q", sent, got, want)
		}
	}
}
