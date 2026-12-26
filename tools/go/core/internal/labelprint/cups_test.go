package labelprint

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"time"
)

const loadedMsg = "1.02 in labels are loaded; this queue prints 6.00 in labels. Load the right labels."

func twoQueues() []fakeQueue {
	return []fakeQueue{
		{Name: "S-EDCDU03-2x1", Info: "2x1", MakeAndModel: "Zebra ZPL", Media: "oe_2x1-label_2x1in", State: 3, Reasons: []string{"none"}},
		{Name: "S-EDCDU03-4x6", Info: "4x6", MakeAndModel: "Zebra ZPL", Media: "oe_4x6-label_4x6in", State: 4, Reasons: []string{"media-needed"}, Message: loadedMsg, NotAccepting: true},
	}
}

func newClient(f *fakeCUPS) *Client {
	return &Client{Base: f.URL, HTTP: f.Client(), ListTimeout: 5 * time.Second, PrintTimeout: 5 * time.Second}
}

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

func TestQueuesReadsCUPSList(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	qs, err := newClient(f).Queues(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(qs) != 2 || qs[0].Name != "S-EDCDU03-2x1" || qs[1].Name != "S-EDCDU03-4x6" {
		t.Fatalf("queues = %+v", qs)
	}
	q := qs[0]
	if q.State != "idle" || !q.Accepting || q.Media != "oe_2x1-label_2x1in" || q.Info != "2x1" || q.MakeAndModel != "Zebra ZPL" {
		t.Errorf("first = %+v", q)
	}
	if q.WidthMM == nil || q.HeightMM == nil || !near(*q.WidthMM, 50.8) || !near(*q.HeightMM, 25.4) {
		t.Errorf("size = %v x %v", q.WidthMM, q.HeightMM)
	}
	s := qs[1]
	if s.State != "processing" || s.Accepting || s.StateMessage != loadedMsg || !reflect.DeepEqual(s.StateReasons, []string{"media-needed"}) {
		t.Errorf("second = %+v", s)
	}
	reqs := f.recorded()
	if len(reqs) != 1 || reqs[0].Msg.Code != 0x4002 || reqs[0].Path != "/" || reqs[0].ContentType != "application/ipp" {
		t.Fatalf("requests = %+v", reqs)
	}
	want := []string{"printer-name", "printer-info", "printer-make-and-model", "printer-state",
		"printer-state-reasons", "printer-state-message", "printer-is-accepting-jobs", "media-default"}
	if got := reqs[0].Msg.Strings(TagOperation, "requested-attributes"); !reflect.DeepEqual(got, want) {
		t.Errorf("requested-attributes = %v", got)
	}
}

func TestSizeOf(t *testing.T) {
	for _, c := range []struct {
		media string
		w, h  float64
	}{
		{"oe_2x1-label_2x1in", 50.8, 25.4},
		{"na_letter_8.5x11in", 215.9, 279.4},
		{"iso_a4_210x297mm", 210, 297},
	} {
		w, h, ok := SizeOf(c.media)
		if !ok || !near(w, c.w) || !near(h, c.h) {
			t.Errorf("SizeOf(%q) = %v, %v, %v", c.media, w, h, ok)
		}
	}
	for _, m := range []string{"custom", "x_1xin", "", "a_0x5mm"} {
		if _, _, ok := SizeOf(m); ok {
			t.Errorf("SizeOf(%q) is ok", m)
		}
	}
}

func TestPrintSendsThePDFAndOptions(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	pdf := []byte("%PDF-1.4 label")
	job, err := newClient(f).Print(context.Background(), "S-EDCDU03-2x1", pdf, Options{MediaType: "Thermal", Darkness: "20"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := Job{Queue: "S-EDCDU03-2x1", ID: 7, State: "processing", StateReasons: []string{"job-printing"}}
	if !reflect.DeepEqual(job, want) {
		t.Errorf("job = %+v", job)
	}
	reqs := f.recorded()
	if len(reqs) != 1 {
		t.Fatalf("requests = %d", len(reqs))
	}
	r := reqs[0]
	if r.Msg.Code != 0x0002 || r.Path != "/printers/S-EDCDU03-2x1" || r.ContentType != "application/ipp" {
		t.Errorf("request = %+v", r)
	}
	one := func(g Tag, name string) string {
		s := r.Msg.Strings(g, name)
		if len(s) != 1 {
			t.Fatalf("%s = %v", name, s)
		}
		return s[0]
	}
	if got := one(TagOperation, "printer-uri"); got != "ipp://"+f.URL.Host+"/printers/S-EDCDU03-2x1" {
		t.Errorf("printer-uri = %q", got)
	}
	for name, v := range map[string]string{"document-format": "application/pdf", "job-name": "ScadBuddy labels", "requesting-user-name": "scadbuddy"} {
		if got := one(TagOperation, name); got != v {
			t.Errorf("%s = %q", name, got)
		}
	}
	for _, a := range r.Msg.Attrs {
		if a.Group == TagJob && a.Tag != 0 && a.Tag != TagName {
			t.Errorf("job attr %s has tag %#x", a.Name, byte(a.Tag))
		}
	}
	if one(TagJob, "MediaType") != "Thermal" || one(TagJob, "Darkness") != "20" {
		t.Error("job options wrong")
	}
	if got := r.Msg.Strings(TagJob, "zePrintRate"); len(got) != 0 {
		t.Errorf("zePrintRate = %v", got)
	}
	if !bytes.Equal(r.Msg.Data, pdf) {
		t.Errorf("data = %q", r.Msg.Data)
	}
}

func TestPrintRefusesABadQueueName(t *testing.T) {
	f := newFakeCUPS(t, nil)
	for _, name := range []string{"..", ".", "a/b", "a b", "", strings.Repeat("a", 128)} {
		if _, err := newClient(f).Print(context.Background(), name, []byte("%PDF-"), Options{}, nil); !errors.Is(err, ErrQueueUnknown) {
			t.Errorf("%q: err = %v", name, err)
		}
	}
	if n := len(f.recorded()); n != 0 {
		t.Errorf("requests = %d", n)
	}
	if !ValidQueue("S-EDCDU03-2x1") || !ValidQueue(strings.Repeat("a", 127)) {
		t.Error("a good name is refused")
	}
}

func TestBasePathIsJoined(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	c := newClient(f)
	base := *f.URL
	base.Path = "/cups/"
	c.Base = &base
	if _, err := c.Queues(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Print(context.Background(), "q", []byte("%PDF-"), Options{}, nil); err != nil {
		t.Fatal(err)
	}
	reqs := f.recorded()
	if len(reqs) != 2 || reqs[0].Path != "/cups/" || reqs[1].Path != "/cups/printers/q" {
		t.Fatalf("requests = %+v", reqs)
	}
	if got := reqs[1].Msg.Strings(TagOperation, "printer-uri"); len(got) != 1 || got[0] != "ipp://"+f.URL.Host+"/cups/printers/q" {
		t.Errorf("printer-uri = %v", got)
	}
}

func TestZeroTimeoutsUseTheDefaults(t *testing.T) {
	var c Client
	if c.listTimeout() != 5*time.Second || c.printTimeout() != 30*time.Second {
		t.Errorf("defaults = %v, %v", c.listTimeout(), c.printTimeout())
	}
	c = Client{ListTimeout: time.Second, PrintTimeout: 2 * time.Second}
	if c.listTimeout() != time.Second || c.printTimeout() != 2*time.Second {
		t.Error("a set timeout is not kept")
	}
}

func TestNilHTTPIgnoresTheEnvironmentProxy(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("http_proxy", "http://127.0.0.1:1")
	c := &Client{Base: f.URL}
	tr, ok := c.client().Transport.(*http.Transport)
	if !ok || tr.Proxy != nil {
		t.Fatalf("transport = %#v", c.client().Transport)
	}
	if _, err := c.Queues(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestWrongRequestIDIsUnreachable(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	f.setReplyID(99)
	c := newClient(f)
	if _, err := c.Queues(context.Background()); !errors.Is(err, ErrUnreachable) {
		t.Errorf("Queues: %v", err)
	}
	if _, err := c.Print(context.Background(), "q", []byte("%PDF-"), Options{}, nil); !errors.Is(err, ErrUnreachable) {
		t.Errorf("Print: %v", err)
	}
}

func TestPrintQueueGoneIsUnknown(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	f.setPrintReply(0x0406, "")
	_, err := newClient(f).Print(context.Background(), "gone", []byte("%PDF-"), Options{}, nil)
	if !errors.Is(err, ErrQueueUnknown) {
		t.Fatalf("err = %v", err)
	}
}

func TestPrintRefusedCarriesTheMessage(t *testing.T) {
	f := newFakeCUPS(t, twoQueues())
	f.setPrintReply(0x0506, "Destination is not accepting jobs.")
	_, err := newClient(f).Print(context.Background(), "S-EDCDU03-2x1", []byte("%PDF-"), Options{}, nil)
	var re *RefusedError
	if !errors.As(err, &re) || re.Status != 0x0506 || re.Message != "Destination is not accepting jobs." || err.Error() != re.Message {
		t.Fatalf("err = %#v", err)
	}
}

func TestRefusedMessageIsCutTo300Characters(t *testing.T) {
	f := newFakeCUPS(t, nil)
	f.setPrintReply(0x0500, strings.Repeat("é", 400))
	_, err := newClient(f).Print(context.Background(), "q", []byte("%PDF-"), Options{}, nil)
	var re *RefusedError
	if !errors.As(err, &re) || len([]rune(re.Message)) != 300 {
		t.Fatalf("err = %#v", err)
	}
}

func TestNotIPPIsUnreachable(t *testing.T) {
	html := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<html>"))
	}))
	defer html.Close()
	var hits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1) }))
	defer target.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusFound)
	}))
	defer redirect.Close()
	for name, srv := range map[string]*httptest.Server{"html": html, "redirect": redirect} {
		base, _ := url.Parse(srv.URL)
		c := &Client{Base: base, ListTimeout: 5 * time.Second, PrintTimeout: 5 * time.Second}
		if _, err := c.Queues(context.Background()); !errors.Is(err, ErrUnreachable) {
			t.Errorf("%s Queues: %v", name, err)
		}
		if _, err := c.Print(context.Background(), "q", []byte("%PDF-"), Options{}, nil); !errors.Is(err, ErrUnreachable) {
			t.Errorf("%s Print: %v", name, err)
		}
	}
	if hits.Load() != 0 {
		t.Errorf("the redirect target got %d requests", hits.Load())
	}
}

func TestReplyPastTheLimitIsUnreachable(t *testing.T) {
	big := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/ipp")
		_, _ = w.Write(make([]byte, 2<<20))
	}))
	defer big.Close()
	base, _ := url.Parse(big.URL)
	c := &Client{Base: base, ListTimeout: 5 * time.Second}
	if _, err := c.Queues(context.Background()); !errors.Is(err, ErrUnreachable) {
		t.Fatalf("err = %v", err)
	}
}

func TestDeadlineIsUnreachable(t *testing.T) {
	f := newFakeCUPS(t, nil)
	f.setHang(true)
	c := newClient(f)
	c.ListTimeout = 50 * time.Millisecond
	c.PrintTimeout = 50 * time.Millisecond
	if _, err := c.Queues(context.Background()); !errors.Is(err, ErrUnreachable) {
		t.Errorf("Queues: %v", err)
	}
	if _, err := c.Print(context.Background(), "q", []byte("%PDF-"), Options{}, nil); !errors.Is(err, ErrUnreachable) {
		t.Errorf("Print: %v", err)
	}
}

// leavingCaller is the context of a caller whose leave returns once Print has seen it leave.
type leavingCaller struct {
	context.Context
	gone chan struct{}
}

func newLeavingCaller(t *testing.T) leavingCaller {
	return leavingCaller{t.Context(), make(chan struct{})}
}

func (c leavingCaller) Done() <-chan struct{} { return c.gone }

func (c leavingCaller) leave(t *testing.T) {
	t.Helper()
	select {
	case c.gone <- struct{}{}:
	case <-time.After(10 * time.Second):
		t.Error("Print did not see its caller leave")
	}
}

// blockedWrites makes the write that completes a PDF's "%PDF-" on c's connections return only
// when the test or the connection ends: the bytes are sent, and the client does not learn it.
// wrote gets a value once they are. A write buffer of one byte sends a body as it is read, so
// its last bytes go out in a write of the body, not in a later flush.
func blockedWrites(t *testing.T, c *Client) (wrote <-chan struct{}) {
	t.Helper()
	sent := make(chan struct{}, 1)
	c.HTTP = &http.Client{Transport: &http.Transport{
		WriteBufferSize: 1,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			conn, err := (&net.Dialer{}).DialContext(ctx, network, address)
			if err != nil {
				return nil, err
			}
			return &blockedConn{Conn: conn, test: t.Context(), sent: sent, closed: make(chan struct{})}, nil
		},
	}}
	return sent
}

type blockedConn struct {
	net.Conn
	test   context.Context
	tail   []byte
	sent   chan<- struct{}
	close  sync.Once
	closed chan struct{}
}

func (c *blockedConn) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	const start = "%PDF-"
	c.tail = append(c.tail, p...)
	found := bytes.Contains(c.tail, []byte(start))
	c.tail = c.tail[max(0, len(c.tail)-len(start)+1):]
	if !found {
		return n, err
	}
	select {
	case c.sent <- struct{}{}:
	default:
	}
	select {
	case <-c.closed:
	case <-c.test.Done():
	}
	return n, err
}

func (c *blockedConn) Close() error {
	c.close.Do(func() { close(c.closed) })
	return c.Conn.Close()
}

func TestPrintWaitsForTheAnswerWhenItsCallerLeavesAfterTheDocumentIsSent(t *testing.T) {
	for _, blocked := range []bool{false, true} {
		t.Run(fmt.Sprintf("the write has not returned %v", blocked), func(t *testing.T) {
			f := newFakeCUPS(t, nil)
			release := f.holdPrint()
			c, caller := newClient(f), newLeavingCaller(t)
			if blocked {
				blockedWrites(t, c)
			}
			var job Job
			var err error
			done := make(chan struct{})
			go func() {
				defer close(done)
				job, err = c.Print(caller, "q", []byte("%PDF-"), Options{}, nil)
			}()
			waitForPrintJob(t, f)
			caller.leave(t)
			release()
			if <-done; err != nil || job.ID != 7 {
				t.Fatalf("%+v %v", job, err)
			}
		})
	}
}

func TestPrintEndsTheSendWhenItsCallerLeavesBeforeTheDocumentIsSent(t *testing.T) {
	f := newFakeCUPS(t, nil)
	c, caller := newClient(f), newLeavingCaller(t)
	wrote := blockedWrites(t, c)
	done := make(chan error, 1)
	go func() {
		_, err := c.Print(caller, "q", append([]byte("%PDF-"), make([]byte, 1<<20)...), Options{}, nil)
		done <- err
	}()
	select {
	case <-wrote:
	case <-time.After(10 * time.Second):
		t.Fatal("no document sent")
	}
	caller.leave(t)
	if err := <-done; !errors.Is(err, ErrUnreachable) || !strings.Contains(err.Error(), "context canceled") {
		t.Fatalf("err = %v", err)
	}
	if n := len(printJobs(f)); n != 0 {
		t.Fatalf("%d print jobs", n)
	}
}

func TestAStoppedHandoverHoldsBackTheLastBytes(t *testing.T) {
	read := func(h *handover) (string, error) {
		r, err := http.NewRequest(http.MethodPost, "http://cups.invalid/", strings.NewReader("label"))
		if err != nil {
			t.Fatal(err)
		}
		h.watch(r)
		body, err := r.GetBody()
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(iotest.OneByteReader(body))
		return string(got), err
	}
	var sent, stopped handover
	if got, err := read(&sent); got != "label" || err != nil {
		t.Fatalf("read %q %v", got, err)
	}
	if sent.stop() {
		t.Fatal("stopped after the last bytes went out")
	}
	if !stopped.stop() {
		t.Fatal("not stopped")
	}
	if got, err := read(&stopped); got != "labe" || !errors.Is(err, context.Canceled) {
		t.Fatalf("read %q %v", got, err)
	}
}

func TestPrintSendsNothingForACallerThatLeftBefore(t *testing.T) {
	f := newFakeCUPS(t, nil)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := newClient(f).Print(ctx, "q", []byte("%PDF-"), Options{}, nil); !errors.Is(err, ErrUnreachable) {
		t.Fatalf("err = %v", err)
	}
	if n := len(printJobs(f)); n != 0 {
		t.Fatalf("%d print jobs", n)
	}
}

func TestAnAnswerAfterThePrintTimeoutGoesToLate(t *testing.T) {
	f := newFakeCUPS(t, nil)
	release := f.holdPrint()
	c := newClient(f)
	c.PrintTimeout = 200 * time.Millisecond
	late := make(chan Job, 1)
	if _, err := c.Print(context.Background(), "q", []byte("%PDF-"), Options{}, func(j Job) { late <- j }); !errors.Is(err, ErrUnreachable) {
		t.Fatalf("err = %v", err)
	}
	release()
	select {
	case job := <-late:
		if job.ID != 7 {
			t.Fatalf("job %+v", job)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no late job")
	}
}
