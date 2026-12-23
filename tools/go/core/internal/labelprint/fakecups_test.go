package labelprint

import (
	"encoding/binary"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"
)

// fakeQueue is one printer the fake CUPS server lists.
type fakeQueue struct {
	Name, Info, MakeAndModel, Message, Media string
	State                                    int32
	Reasons                                  []string
	NotAccepting                             bool
}

// fakeJob is one unfinished job the fake CUPS server lists. Age is how long ago it was made, on
// the printer's up-time; NoUpTime leaves out time-at-creation and job-printer-up-time, and At,
// when set, is its date-time-at-creation.
type fakeJob struct {
	ID       int32
	Queue    string
	State    int32
	Age      time.Duration
	NoUpTime bool
	At       time.Time
}

// fakeUpTime is the fake printer's printer-up-time, in seconds.
const fakeUpTime = 100000

// fakeRequest is one request the fake server decoded.
type fakeRequest struct {
	Path        string
	ContentType string
	Msg         Message
}

// fakeCUPS is an IPP server on httptest. It answers CUPS-Get-Printers with
// its queues, Get-Jobs with its jobs, and Print-Job with job 7.
type fakeCUPS struct {
	*httptest.Server
	URL *url.URL

	// block is closed when the test ends. A handler waits on it when hang is set.
	block chan struct{}
	hang  bool // guarded by mu
	// hangPrint makes only Print-Job wait on block.
	hangPrint bool // guarded by mu
	// answerPrint, when set, makes a Print-Job wait for it to close and then answer.
	answerPrint chan struct{} // guarded by mu

	mu           sync.Mutex
	queues       []fakeQueue
	jobs         []fakeJob
	jobsStatus   uint16 // status of every Get-Jobs reply
	requests     []fakeRequest
	printStatus  uint16   // status of the next Print-Job reply
	printMessage string   // its status-message
	listStatus   uint16   // status of every CUPS-Get-Printers reply
	replyID      *uint32  // when set, the request-id of every reply
	jobState     int32    // job-state of the next accepted job; 0 is 5 (processing)
	jobReasons   []string // its job-state-reasons; nil is job-printing
}

func newFakeCUPS(t *testing.T, queues []fakeQueue) *fakeCUPS {
	t.Helper()
	f := &fakeCUPS{queues: queues, block: make(chan struct{})}
	f.Server = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.Server.Close)
	t.Cleanup(func() { close(f.block) }) // runs first, so the handlers return before Close
	u, err := url.Parse(f.Server.URL)
	if err != nil {
		t.Fatal(err)
	}
	f.URL = u
	return f
}

func (f *fakeCUPS) setPrintReply(status uint16, message string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.printStatus, f.printMessage = status, message
}

func (f *fakeCUPS) setListStatus(status uint16) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listStatus = status
}

func (f *fakeCUPS) setQueues(queues ...fakeQueue) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.queues = queues
}

func (f *fakeCUPS) setJobs(jobs ...fakeJob) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.jobs = jobs
}

func (f *fakeCUPS) setJobsStatus(status uint16) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.jobsStatus = status
}

func (f *fakeCUPS) setHang(v bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hang = v
}

func (f *fakeCUPS) setHangPrint(v bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hangPrint = v
}

// holdPrint makes a Print-Job wait. The answer comes once release is called.
func (f *fakeCUPS) holdPrint() (release func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	answer := make(chan struct{})
	f.answerPrint = answer
	return func() { close(answer) }
}

func (f *fakeCUPS) setJobState(state int32, reasons ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.jobState, f.jobReasons = state, reasons
}

func (f *fakeCUPS) setReplyID(id uint32) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.replyID = &id
}

func (f *fakeCUPS) recorded() []fakeRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]fakeRequest(nil), f.requests...)
}

func (f *fakeCUPS) serve(w http.ResponseWriter, r *http.Request) {
	msg, err := Decode(r.Body, 16<<20)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	f.mu.Lock()
	f.requests = append(f.requests, fakeRequest{Path: r.URL.EscapedPath(), ContentType: r.Header.Get("Content-Type"), Msg: msg})
	status, message, hang, replyID := f.printStatus, f.printMessage, f.hang, f.replyID
	switch msg.Code {
	case 0x4002:
		status = f.listStatus
	case 0x000A:
		status = f.jobsStatus
	}
	queues, jobs := append([]fakeQueue(nil), f.queues...), append([]fakeJob(nil), f.jobs...)
	hang = hang || (f.hangPrint && msg.Code == 0x0002)
	state, reasons, answer := f.jobState, f.jobReasons, f.answerPrint
	f.mu.Unlock()
	if answer != nil && msg.Code == 0x0002 {
		select {
		case <-answer:
		case <-f.block:
		}
	}
	if hang {
		select {
		case <-f.block:
		case <-r.Context().Done():
		}
		return
	}
	if replyID != nil {
		msg.RequestID = *replyID
	}
	f.reply(w, msg, status, message, state, reasons, queues, jobs)
}

func (f *fakeCUPS) reply(w http.ResponseWriter, req Message, status uint16, message string, state int32, reasons []string,
	queues []fakeQueue, jobs []fakeJob) {
	if state == 0 {
		state = 5
	}
	if reasons == nil {
		reasons = []string{"job-printing"}
	}
	out := Message{Version: [2]byte{1, 1}, RequestID: req.RequestID}
	out.Attrs = []Attr{
		StrAttr(TagOperation, "attributes-charset", TagCharset, "utf-8"),
		StrAttr(TagOperation, "attributes-natural-language", TagLanguage, "en"),
	}
	switch req.Code {
	case 0x4002:
		out.Code = status
		for _, q := range queues {
			out.Attrs = append(out.Attrs, groupStart(TagPrinter),
				StrAttr(TagPrinter, "printer-name", TagName, q.Name),
				StrAttr(TagPrinter, "printer-info", TagText, q.Info),
				StrAttr(TagPrinter, "printer-make-and-model", TagText, q.MakeAndModel),
				IntAttr(TagPrinter, "printer-state", TagEnum, q.State),
				StrAttr(TagPrinter, "printer-state-reasons", TagKeyword, q.Reasons...),
				StrAttr(TagPrinter, "printer-state-message", TagText, q.Message),
				IntAttr(TagPrinter, "printer-is-accepting-jobs", TagBoolean, b2i(!q.NotAccepting)),
				StrAttr(TagPrinter, "media-default", TagKeyword, q.Media),
			)
		}
	case 0x000A:
		out.Code = status
		for _, j := range jobs {
			out.Attrs = append(out.Attrs, groupStart(TagJob),
				IntAttr(TagJob, "job-id", TagInteger, j.ID),
				StrAttr(TagJob, "job-printer-uri", TagURI, "ipp://"+f.URL.Host+"/printers/"+j.Queue),
				IntAttr(TagJob, "job-state", TagEnum, j.State))
			if !j.NoUpTime {
				out.Attrs = append(out.Attrs,
					IntAttr(TagJob, "time-at-creation", TagInteger, fakeUpTime-int32(j.Age/time.Second)),
					IntAttr(TagJob, "job-printer-up-time", TagInteger, fakeUpTime))
			}
			if !j.At.IsZero() {
				out.Attrs = append(out.Attrs, Attr{Group: TagJob, Name: "date-time-at-creation", Tag: TagDateTime,
					Values: [][]byte{dateTime(j.At)}})
			}
		}
	case 0x0002:
		out.Code = status
		if message != "" {
			out.Attrs = append(out.Attrs, StrAttr(TagOperation, "status-message", TagText, message))
		}
		if status <= 0xFF {
			out.Attrs = append(out.Attrs,
				groupStart(TagJob),
				IntAttr(TagJob, "job-id", TagInteger, 7),
				IntAttr(TagJob, "job-state", TagEnum, state),
				StrAttr(TagJob, "job-state-reasons", TagKeyword, reasons...),
			)
		}
	}
	w.Header().Set("Content-Type", "application/ipp")
	_ = out.Encode(w)
}

func b2i(b bool) int32 {
	if b {
		return 1
	}
	return 0
}

// dateTime is t as RFC 2579's DateAndTime, in UTC.
func dateTime(t time.Time) []byte {
	t = t.UTC()
	v := make([]byte, 11)
	binary.BigEndian.PutUint16(v, uint16(t.Year()))
	v[2], v[3], v[4], v[5], v[6] = byte(t.Month()), byte(t.Day()), byte(t.Hour()), byte(t.Minute()), byte(t.Second())
	v[7], v[8] = byte(t.Nanosecond()/int(100*time.Millisecond)), '+'
	return v
}
