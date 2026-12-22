package invoicefiles

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

func TestMain(m *testing.M) { testdb.Main(m) }

const base = crud.Prefix + Caller + "/invoice-files/"

// harness is the area over a test database and a store at a local server, which the
// presigned URLs name (the tests never send them).
type harness struct {
	t     *testing.T
	pool  *pgxpool.Pool
	store string
	api   string
	env   map[string]string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	pool := testdb.New(t)
	store := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(store.Close)
	h := &harness{t: t, pool: pool, store: store.URL, env: map[string]string{
		"SCADBUDDY_STORE_BACKEND":              "s3",
		"SCADBUDDY_STORE_S3_ENDPOINT":          store.URL,
		"SCADBUDDY_STORE_S3_BUCKET":            "sb-test",
		"SCADBUDDY_STORE_S3_PREFIX":            "t",
		"SCADBUDDY_STORE_S3_ACCESS_KEY_ID":     "testing",
		"SCADBUDDY_STORE_S3_SECRET_ACCESS_KEY": "testing",
	}}
	blobs := &blobstore.Blobs{Pool: pool, Keys: &seal.Keys{Current: seal.NewKEK(make([]byte, 32))},
		LookupEnv: func(n string) (string, bool) { v, ok := h.env[n]; return v, ok },
		HTTP:      store.Client(), Stream: store.Client(), Now: time.Now}
	// As main.go builds it: one resolver for service credentials and access tokens.
	resolver := &auth.Resolver{Pool: pool}
	router := &crud.Router{Resolver: resolver, Tokens: resolver, Next: http.NotFoundHandler()}
	router.Add(Caller, Routes(pool, blobs)...)
	api := httptest.NewServer(router)
	t.Cleanup(api.Close)
	h.api = api.URL
	return h
}

func (h *harness) exec(query string, args ...any) {
	h.t.Helper()
	if _, err := h.pool.Exec(context.Background(), query, args...); err != nil {
		h.t.Fatal(err)
	}
}

// credential is a live service credential of caller with scopes.
func (h *harness) credential(caller string, scopes ...string) string {
	h.t.Helper()
	id, secret := make([]byte, 8), make([]byte, 32)
	_, _ = rand.Read(id)
	_, _ = rand.Read(secret)
	token := "sbsvc_" + hex.EncodeToString(id) + "." + base64.RawURLEncoding.EncodeToString(secret)
	hash := sha256.Sum256([]byte(token))
	h.exec(`INSERT INTO service_credentials (id, caller, scopes, secret_hash, expires_at, proof)
		VALUES ($1, $2, $3, $4, now() + interval '15 minutes', 'inprocess')`,
		hex.EncodeToString(id), caller, scopes, hash[:])
	return token
}

// personal is a person's live access token of scope.
func (h *harness) personal(scope string) string {
	h.t.Helper()
	id, secret := make([]byte, 8), make([]byte, 32)
	_, _ = rand.Read(id)
	_, _ = rand.Read(secret)
	token := auth.TokenPrefix + hex.EncodeToString(id) + "." + base64.RawURLEncoding.EncodeToString(secret)
	h.exec(`INSERT INTO personal_access_tokens (id, principal, name, scope, token_hash, expires_at)
		VALUES ($1, 'person-1', 'n', $2, sha256($3::bytea), now() + interval '1 day')`,
		hex.EncodeToString(id), scope, []byte(token))
	return token
}

// invoice is a draft invoice, with no file.
func (h *harness) invoice() string {
	h.t.Helper()
	var id string
	if err := h.pool.QueryRow(context.Background(), `WITH s AS (INSERT INTO suppliers (name) VALUES ('Shop') RETURNING id)
		INSERT INTO invoices (supplier_id, invoice_date, currency, subtotal, total)
		SELECT id, '2026-11-01', 'USD', 1, 1 FROM s RETURNING id::text`).Scan(&id); err != nil {
		h.t.Fatal(err)
	}
	return id
}

// file gives invoice id a file of body, kept as an attachment blob on backend.
func (h *harness) file(id string, body []byte, backend string) (key, sha string) {
	h.t.Helper()
	return h.fileOfKind(id, body, backend, "attachment")
}

// fileOfKind gives invoice id a file whose blob is body, of kind, on backend.
func (h *harness) fileOfKind(id string, body []byte, backend, kind string) (key, sha string) {
	h.t.Helper()
	sum := sha256.Sum256(body)
	sha = hex.EncodeToString(sum[:])
	key = "attachment-" + sha
	h.exec(`INSERT INTO store_blobs (key, sha256, kind, backend, backend_id, size)
		VALUES ($1, $2, $3, $4, $5, $6)`, key, sha, kind, backend, blobstore.ObjectKey("t", kind, sha), len(body))
	h.exec(`UPDATE invoices SET file_key = $2, file_name = 'invoice.pdf', file_media_type = 'application/pdf',
		file_size = $3 WHERE id = $1::uuid`, id, key, len(body))
	return key, sha
}

type reply struct {
	status int
	body   map[string]any
}

func (h *harness) read(token, id string, ask any) reply {
	h.t.Helper()
	raw, _ := json.Marshal(ask)
	req, _ := http.NewRequest(http.MethodPost, h.api+base+id+"/read", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	out := reply{status: res.StatusCode}
	_ = json.Unmarshal(data, &out.body)
	return out
}

// refused fails the test unless got is status with reason in the problem's reason.
func refused(t *testing.T, got reply, status int, reason string) {
	t.Helper()
	if got.status != status || got.body["reason"] != reason {
		t.Fatalf("got %d %v, want %d %s", got.status, got.body, status, reason)
	}
	if u, ok := got.body["url"]; ok {
		t.Fatalf("a refusal carries a URL: %v", u)
	}
}

// wireVectors is test-fixtures/inventory/invoice-text-wire.json, which the intake worker's
// tests read too.
func wireVectors(t *testing.T) map[string]json.RawMessage {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	raw, err := os.ReadFile(filepath.Join(filepath.Dir(file), "../../../../../test-fixtures/inventory/invoice-text-wire.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v map[string]json.RawMessage
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestAReadPresignsTheInvoicesFile(t *testing.T) {
	h := newHarness(t)
	id := h.invoice()
	body := []byte("%PDF-1.7 an invoice")
	_, sha := h.file(id, body, "s3")
	got := h.read(h.credential(Caller, "crud.intake"), id, map[string]any{"sha256": sha})
	if got.status != http.StatusOK {
		t.Fatal(got.status, got.body)
	}
	if got.body["sha256"] != sha || got.body["size"] != float64(len(body)) || got.body["media_type"] != "application/pdf" {
		t.Fatal(got.body)
	}
	link, _ := got.body["url"].(string)
	u, err := url.Parse(link)
	if err != nil || !strings.HasPrefix(link, h.store+"/sb-test/"+blobstore.ObjectKey("t", "attachment", sha)+"?") {
		t.Fatal(link, err)
	}
	if q := u.Query(); q.Get("X-Amz-Expires") != "300" || q.Get("X-Amz-Signature") == "" {
		t.Fatal(q)
	}
	// The size is the blob's, not what the invoice row says.
	h.exec(`UPDATE invoices SET file_size = 1 WHERE id = $1::uuid`, id)
	if got := h.read(h.credential(Caller, "crud.intake"), id, map[string]any{"sha256": sha}); got.body["size"] != float64(len(body)) {
		t.Fatal(got.body)
	}
}

// A piece blob, as the API's multipart upload keeps an invoice's file, names the zip entry
// that holds the file; the file's own bytes name none.
func TestAPieceBlobNamesTheEntryThatHoldsTheFile(t *testing.T) {
	h := newHarness(t)
	id := h.invoice()
	_, sha := h.fileOfKind(id, []byte("PK a zip of the invoice"), "s3", "piece")
	got := h.read(h.credential(Caller, "crud.intake"), id, map[string]any{"sha256": sha})
	if got.status != http.StatusOK || got.body["entry"] != PieceEntry {
		t.Fatal(got.status, got.body)
	}
	_, sha = h.file(id, []byte("%PDF-1.7 an invoice"), "s3")
	got = h.read(h.credential(Caller, "crud.intake"), id, map[string]any{"sha256": sha})
	if _, named := got.body["entry"]; got.status != http.StatusOK || named {
		t.Fatal(got.status, got.body)
	}
}

func TestAnInvoiceWithNoFileIsInvoiceFileNotFound(t *testing.T) {
	h := newHarness(t)
	token := h.credential(Caller, "crud.intake")
	sha := strings.Repeat("ab", 32)
	id := h.invoice()
	refused(t, h.read(token, id, map[string]any{"sha256": sha}), http.StatusNotFound, "invoice_file_not_found")
	refused(t, h.read(token, "00000000-0000-4000-8000-000000000001", map[string]any{"sha256": sha}),
		http.StatusNotFound, "invoice_not_found")
	// A file key whose blob row is gone is no file either.
	key, sha := h.file(id, []byte("%PDF gone"), "s3")
	h.exec(`DELETE FROM store_blobs WHERE key = $1`, key)
	refused(t, h.read(token, id, map[string]any{"sha256": sha}), http.StatusNotFound, "invoice_file_not_found")
}

func TestAnotherSha256IsFileChanged(t *testing.T) {
	h := newHarness(t)
	id := h.invoice()
	h.file(id, []byte("%PDF the new file"), "s3")
	other := sha256.Sum256([]byte("%PDF the file the flow read"))
	refused(t, h.read(h.credential(Caller, "crud.intake"), id, map[string]any{"sha256": hex.EncodeToString(other[:])}),
		http.StatusConflict, "file_changed")
}

func TestANonS3StoreIsStoreNotS3(t *testing.T) {
	h := newHarness(t)
	h.env["SCADBUDDY_STORE_BACKEND"] = "local"
	id := h.invoice()
	_, sha := h.file(id, []byte("%PDF on a volume"), "local")
	got := h.read(h.credential(Caller, "crud.intake"), id, map[string]any{"sha256": sha})
	refused(t, got, http.StatusConflict, "store_not_s3")
	if !strings.Contains(got.body["detail"].(string), "store_backend is not s3") {
		t.Fatal(got.body)
	}
	// An S3 store with a row of another backend presigns nothing either, and says so.
	h.env["SCADBUDDY_STORE_BACKEND"] = "s3"
	got = h.read(h.credential(Caller, "crud.intake"), id, map[string]any{"sha256": sha})
	refused(t, got, http.StatusConflict, "store_not_s3")
	if !strings.Contains(got.body["detail"].(string), "on another backend than s3") {
		t.Fatal(got.body)
	}
}

func TestEachNotS3CauseHasItsOwnDetail(t *testing.T) {
	for err, want := range map[error]string{
		blobstore.ErrNotS3:                             "store_backend is not s3",
		blobstore.ErrOtherBackend:                      "on another backend than s3",
		blobstore.ErrS3Incomplete:                      "settings are not fully set",
		fmt.Errorf("%w: x", blobstore.ErrS3Incomplete): "settings are not fully set",
	} {
		if got := notS3Detail(err); !strings.Contains(got, want) {
			t.Errorf("%v: %q", err, got)
		}
	}
}

// A person's access token is no service credential: the route answers it as no credential,
// with no URL, whatever the token's scope, and a fleet token is out of scope (crud.Router
// token, auth/check.py).
func TestAPersonsAccessTokenReadsNothing(t *testing.T) {
	h := newHarness(t)
	id := h.invoice()
	_, sha := h.file(id, []byte("%PDF private"), "s3")
	ask := map[string]any{"sha256": sha}
	for scope, want := range map[string][2]any{
		"read":  {http.StatusUnauthorized, "no_credential"},
		"write": {http.StatusUnauthorized, "no_credential"},
		"fleet": {http.StatusForbidden, "out_of_scope"},
	} {
		refused(t, h.read(h.personal(scope), id, ask), want[0].(int), want[1].(string))
	}
}

func TestOnlyTheIntakeCallerReadsIt(t *testing.T) {
	h := newHarness(t)
	id := h.invoice()
	_, sha := h.file(id, []byte("%PDF private"), "s3")
	ask := map[string]any{"sha256": sha}
	refused(t, h.read("", id, ask), http.StatusUnauthorized, "no_credential")
	refused(t, h.read(h.credential("agent", "api", "crud.agent"), id, ask), http.StatusForbidden, "wrong_caller")
	refused(t, h.read(h.credential("render", "crud.render"), id, ask), http.StatusForbidden, "wrong_caller")
	refused(t, h.read(h.credential(Caller, "crud.render"), id, ask), http.StatusForbidden, "out_of_scope")
	if got := h.read(h.credential(Caller, "crud.intake"), id, map[string]any{"sha256": "AB"}); got.status != http.StatusUnprocessableEntity {
		t.Fatal(got.status, got.body)
	}
}

// The answer is the wire vectors' file_read: the same members, of the same types, which the
// worker's InvoiceFileRead (extra="forbid") takes; the ask is a body the route takes.
func TestTheAnswerMatchesTheWireVectors(t *testing.T) {
	v := wireVectors(t)
	var want map[string]any
	if err := json.Unmarshal(v["file_read"], &want); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(bytes.NewReader(v["file_read"]))
	decoder.DisallowUnknownFields()
	var answer Answer
	if err := decoder.Decode(&answer); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(answer)
	var got map[string]any
	_ = json.Unmarshal(raw, &got)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("answer %v, vectors %v", got, want)
	}
	var ask struct {
		InvoiceID string `json:"invoice_id"`
		SHA256    string `json:"sha256"`
	}
	if err := json.Unmarshal(v["ask"], &ask); err != nil {
		t.Fatal(err)
	}
	if !crud.IsUUID(ask.InvoiceID) || !sha256Pattern.MatchString(ask.SHA256) {
		t.Fatal(ask)
	}
}
