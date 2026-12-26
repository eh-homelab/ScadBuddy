package invoicefiles

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/client"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/activities"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
)

// The commit and its write of the invoice's record, with a stand-in for Temporal: what the page
// is told when the record is not written, and which run a commit sent again joins.

// recorded is a Writes that keeps each write it was asked for and answers as its test says.
type recorded struct {
	asked  []activities.Input
	answer store.Answer
	err    error
}

func (r *recorded) SetFile(_ context.Context, in activities.Input) (store.Answer, error) {
	r.asked = append(r.asked, in)
	return r.answer, r.err
}

func ok(name string) store.Answer {
	return store.Answer{Status: http.StatusOK, Body: json.RawMessage(`{"name":"` + name + `","media_type":"application/pdf","size":1}`)}
}

// A commit whose record is not written says that the file is stored, and the same commit sent
// again, with the staging object gone, writes the same record under the same key.
func TestACommitWhoseWriteFailsIsSentAgainUnderTheSameKey(t *testing.T) {
	writes := &recorded{}
	u := newUploadsWith(t, nil, func(a *Uploads) { a.Writes = writes })
	invoice := u.invoice()
	upload := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
	u.put(upload, pdf)
	for _, c := range []struct {
		err    error
		reason string
	}{
		{errors.New("start inventory.InvoiceSetFile: temporal at 10.0.0.1 is out of reach"), "inventory_unavailable"},
		{ErrPending, "file_pending"},
	} {
		writes.err = c.err
		status, v := u.commit(invoice, upload)
		if status != http.StatusServiceUnavailable || reason(v) != c.reason {
			t.Fatalf("%v: %d %v", c.err, status, v)
		}
		if detail, _ := v["detail"].(string); !strings.Contains(detail, "is stored") || strings.Contains(detail, "10.0.0.1") {
			t.Errorf("detail %q", detail)
		}
	}
	writes.err, writes.answer = nil, ok("invoice.pdf")
	if status, v := u.commit(invoice, upload); status != http.StatusOK || v["name"] != "invoice.pdf" {
		t.Fatalf("the commit sent again: %d %v", status, v)
	}
	if len(writes.asked) != 3 || !reflect.DeepEqual(writes.asked[0], writes.asked[1]) || !reflect.DeepEqual(writes.asked[0], writes.asked[2]) {
		t.Fatalf("the writes differ: %+v", writes.asked)
	}
	var by map[string]any
	if err := json.Unmarshal(writes.asked[0].Actor, &by); err != nil || by["kind"] != "browser" || by["principal"] != "user:test#ada" {
		t.Errorf("actor %s %v", writes.asked[0].Actor, err)
	}
	if writes.asked[0].Params["invoice_id"] != invoice {
		t.Errorf("params %v", writes.asked[0].Params)
	}
	// The same file uploaded again is a write of its own, not the first one's stored answer.
	second := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
	u.put(second, pdf)
	if status, v := u.commit(invoice, second); status != http.StatusOK {
		t.Fatalf("the second upload: %d %v", status, v)
	}
	if writes.asked[3].Key == writes.asked[0].Key {
		t.Errorf("two uploads share the key %s", writes.asked[3].Key)
	}
}

// No commit that is refused reaches the invoice's record: another person's, another invoice's,
// bytes of another type, and no bytes at all.
func TestARefusedCommitAsksForNoWrite(t *testing.T) {
	writes := &recorded{answer: ok("x")}
	u := newUploadsWith(t, nil, func(a *Uploads) { a.Writes = writes })
	ada := u.who
	invoice, other := u.invoice(), u.invoice()
	refused := func(name string, invoice string, upload map[string]any, status int, want string) {
		t.Helper()
		if got, v := u.commit(invoice, upload); got != status || reason(v) != want {
			t.Errorf("%s: %d %v", name, got, v)
		}
	}
	upload := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
	refused("nothing uploaded", invoice, upload, http.StatusConflict, "upload_not_received")
	u.put(upload, pdf)
	refused("another invoice", other, upload, http.StatusNotFound, "upload_not_found")
	u.who = auth.Caller{Kind: auth.KindPerson, Principal: "user:test#bea", SessionKind: "login"}
	refused("another person", invoice, upload, http.StatusNotFound, "upload_not_found")
	u.who = auth.Caller{}
	refused("no one", invoice, upload, http.StatusNotFound, "upload_not_found")
	u.who = ada
	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 40))
	page := []byte("<html><script>alert(1)</script></html>")
	for name, body := range map[string][]byte{"a photo sent as a PDF": png, "a page sent as a PDF": page} {
		wrong := u.begun(invoice, "invoice.pdf", body, "application/pdf")
		u.put(wrong, body)
		refused(name, invoice, wrong, http.StatusUnsupportedMediaType, "file_not_supported")
	}
	if len(writes.asked) != 0 {
		t.Fatalf("a refused commit wrote %+v", writes.asked)
	}
	// The upload itself is still good for the person who began it.
	if status, v := u.commit(invoice, upload); status != http.StatusOK || len(writes.asked) != 1 {
		t.Fatalf("%d %v", status, v)
	}
}

// The activity's refusal keeps its status and code: an invoice deleted since begin is not a 503
// that the page would send again for ever.
func TestTheRecordsRefusalIsTheCommitsAnswer(t *testing.T) {
	writes := &recorded{answer: store.Answer{Status: http.StatusNotFound,
		Body: json.RawMessage(`{"type":"about:blank","detail":"no such invoice","code":"invoice_not_found"}`)}}
	u := newUploadsWith(t, nil, func(a *Uploads) { a.Writes = writes })
	invoice := u.invoice()
	upload := u.begun(invoice, "invoice.pdf", pdf, "application/pdf")
	u.put(upload, pdf)
	status, v := u.commit(invoice, upload)
	if status != http.StatusNotFound || reason(v) != "invoice_not_found" || v["code"] != "invoice_not_found" || v["detail"] != "no such invoice" {
		t.Fatalf("%d %v", status, v)
	}
}

// begin signs no URL for a file the commit would refuse, or for no invoice, or past the setting.
func TestABeginThatCannotBeKeptSignsNothing(t *testing.T) {
	u := newUploadsWith(t, nil, func(a *Uploads) { a.Writes = &recorded{} })
	invoice := u.invoice()
	begin := func(invoice string, size int, mediaType string) (int, map[string]any) {
		return u.post("/api/v1/inventory/invoices/"+invoice+"/file/uploads", map[string]any{
			"name": "f.pdf", "size": size, "sha256": strings.Repeat("ab", 32), "media_type": mediaType})
	}
	refused := func(name, invoice string, size int, mediaType string, status int, want string) {
		t.Helper()
		got, v := begin(invoice, size, mediaType)
		if got != status || reason(v) != want || v["url"] != nil {
			t.Errorf("%s: %d %v", name, got, v)
		}
	}
	const typed = "application/pdf"
	refused("no invoice", "00000000-0000-0000-0000-000000000000", 9, typed, http.StatusNotFound, "invoice_not_found")
	refused("a page", invoice, 9, "text/html", http.StatusUnsupportedMediaType, "file_not_supported")
	refused("no bytes", invoice, 0, typed, http.StatusUnprocessableEntity, "file_empty")
	refused("a byte too many", invoice, FileMax+1, typed, http.StatusRequestEntityTooLarge, "upload_too_large")
	if status, v := begin(invoice, FileMax, typed); status != http.StatusOK || v["url"] == nil {
		t.Errorf("at the limit: %d %v", status, v)
	}
	// Settings can lower the limit while core runs, and the refusal says where.
	if _, err := u.pool.Exec(t.Context(), `INSERT INTO settings (name, value) VALUES ('media_upload_max_bytes', '1024')`); err != nil {
		t.Fatal(err)
	}
	refused("past the setting", invoice, 1025, typed, http.StatusRequestEntityTooLarge, "upload_too_large")
	if _, v := begin(invoice, 1025, typed); !strings.Contains(v["detail"].(string), "media_upload_max_bytes") {
		t.Errorf("detail %v", v["detail"])
	}
	if status, v := begin(invoice, 1024, typed); status != http.StatusOK {
		t.Errorf("at the setting: %d %v", status, v)
	}
}

// fakeTemporal is a client.Client of only the two calls TemporalWrites makes.
type fakeTemporal struct {
	client.Client
	start   error
	run     fakeRun
	options client.StartActivityOptions
	joined  string
}

func (f *fakeTemporal) ExecuteActivity(_ context.Context, o client.StartActivityOptions, _ any, _ ...any) (client.ActivityHandle, error) {
	f.options = o
	if f.start != nil {
		return nil, f.start
	}
	return f.run, nil
}

func (f *fakeTemporal) GetActivityHandle(o client.GetActivityHandleOptions) client.ActivityHandle {
	f.joined = o.ActivityID
	return f.run
}

// fakeRun is an activity's handle: Get answers answer or err, or waits for its context with block.
type fakeRun struct {
	client.ActivityHandle
	answer store.Answer
	err    error
	block  bool
}

func (r fakeRun) Get(ctx context.Context, out any) error {
	if r.block {
		<-ctx.Done()
		return ctx.Err()
	}
	if r.err == nil {
		*out.(*store.Answer) = r.answer
	}
	return r.err
}

func TestAWriteJoinsItsRunOrReadsItsStoredAnswer(t *testing.T) {
	in := activities.Input{Key: "browser:ada:invoice-file-upload:n1", Params: map[string]string{"invoice_id": "i1"}}
	id := store.ActivityID(SetFileActivity, in.Key)

	c := &fakeTemporal{run: fakeRun{answer: ok("a.pdf")}}
	got, err := (TemporalWrites{Client: c, Queue: "inventory"}).SetFile(t.Context(), in)
	if err != nil || !reflect.DeepEqual(got, ok("a.pdf")) {
		t.Fatalf("%+v %v", got, err)
	}
	// One id for one key: a start while it runs joins it, and one that succeeded never runs again.
	if o := c.options; o.ID != id || o.TaskQueue != "inventory" ||
		o.ActivityIDConflictPolicy != enumspb.ACTIVITY_ID_CONFLICT_POLICY_USE_EXISTING ||
		o.ActivityIDReusePolicy != enumspb.ACTIVITY_ID_REUSE_POLICY_ALLOW_DUPLICATE_FAILED_ONLY {
		t.Fatalf("%+v", o)
	}

	c = &fakeTemporal{start: serviceerror.NewActivityExecutionAlreadyStarted("it succeeded", "", "r1"), run: fakeRun{answer: ok("a.pdf")}}
	got, err = (TemporalWrites{Client: c}).SetFile(t.Context(), in)
	if err != nil || c.joined != id || !reflect.DeepEqual(got, ok("a.pdf")) {
		t.Fatalf("after it succeeded: %+v %v, read %q", got, err, c.joined)
	}
}

// ErrPending tells the page to commit again, so it is only for a wait that ran out: a write that
// failed, one that did not start and a caller who left are each their own error.
func TestOnlyAWaitThatRanOutIsPending(t *testing.T) {
	gone := errors.New("the activity failed")
	left, leave := context.WithCancel(t.Context())
	leave()
	for name, c := range map[string]struct {
		ctx     context.Context
		client  *fakeTemporal
		pending bool
	}{
		"the wait ran out":              {t.Context(), &fakeTemporal{run: fakeRun{block: true}}, true},
		"the client's poll ran out":     {t.Context(), &fakeTemporal{run: fakeRun{err: serviceerror.NewDeadlineExceeded("poll")}}, true},
		"the activity failed":           {t.Context(), &fakeTemporal{run: fakeRun{err: gone}}, false},
		"the start failed":              {t.Context(), &fakeTemporal{start: gone}, false},
		"the caller left while it runs": {left, &fakeTemporal{run: fakeRun{block: true}}, false},
	} {
		_, err := (TemporalWrites{Client: c.client, Wait: time.Millisecond}).SetFile(c.ctx, activities.Input{Key: "k"})
		if err == nil || errors.Is(err, ErrPending) != c.pending {
			t.Errorf("%s: %v", name, err)
		}
	}
}
