package devices

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// fakeStream is a stream call's consumer that answers as a test sets it and keeps what it got.
type fakeStream struct {
	mu      sync.Mutex
	owns    bool
	reply   Reply
	err     error
	reads   []Read
	calls   []string
	answers [][3]any
}

func (f *fakeStream) Owns(_ context.Context, callID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.owns, nil
}

func (f *fakeStream) Read(_ context.Context, call Call, read Read) (Reply, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reads, f.calls = append(f.reads, read), append(f.calls, call.ID)
	return f.reply, f.err
}

func (f *fakeStream) Answer(_ context.Context, call Call, readID, askID string, option int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.answers = append(f.answers, [3]any{readID, askID, option})
	return f.err
}

const streamCall = `{"method":"nfc.read","args":{"stream":true,"title":"Receive"},"timeout_s":1800}`

// tagRead uploads a tag's dump for the stream call (the fixture's, with uid as its UID, so each
// UID has a blob of its own) and posts its read to call-read.
func (h *harness) tagRead(d paired, call, uid string) answer {
	h.t.Helper()
	dump := strings.Replace(fixtureDump(h.t), `"uid":"DC999BE3"`, `"uid":"`+strings.ToUpper(uid)+`"`, 1)
	return h.postRead(d, call, h.upload(d, call, "tag_dump", dump), uid)
}

// postRead posts a read of the blob key to call-read.
func (h *harness) postRead(d paired, call, key, uid string) answer {
	h.t.Helper()
	return h.do("POST", "/api/v1/devices/call-read?call="+call, d.token,
		`{"read":{"blob_key":"`+key+`","uid":"`+uid+`","tech":"mifare_classic","complete":true,"missing_blocks":[]}}`)
}

func reasonOf(err error) string {
	var p *httpx.Problem
	if !errors.As(err, &p) {
		return ""
	}
	for _, f := range p.Extensions {
		if f.Key == "reason" {
			if s, ok := f.Value.(string); ok {
				return s
			}
		}
	}
	return ""
}

func TestAStreamCallTakesATimeoutPastTheSingleMax(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	expect(t, h.count(`SELECT timeout_s FROM device_calls WHERE id = $1::uuid`, call), 1800)
	for _, body := range []string{`{"method":"nfc.read","timeout_s":1800}`, `{"method":"nfc.read","timeout_s":121}`,
		`{"method":"nfc.read","args":{"stream":true},"timeout_s":1801}`, `{"method":"code.scan","timeout_s":1800}`} {
		expectStatus(t, h.do("POST", "/api/v1/devices/"+d.id+"/calls", me, body), 422)
	}
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 1)
}

func TestStreamArgsRefuseAnOtherKey(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	for _, args := range []string{`{"stream":true,"x":1}`, `{"stream":false}`, `{"title":"Receive"}`,
		`{"stream":"true"}`, `{"stream":true,"title":""}`, `{"stream":true,"title":"` + strings.Repeat("é", 81) + `"}`,
		`{"stream":true,"title":"a\nb"}`} {
		got := h.do("POST", "/api/v1/devices/"+d.id+"/calls", me, `{"method":"nfc.read","args":`+args+`}`)
		expectStatus(t, got, 422)
		expect(t, got.body["reason"], any("bad_args"))
	}
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 0)
	// The args go to the device as core wrote them.
	sock := h.pods[0].device(d)
	call := h.start(me, d, `{"method":"nfc.read","args":{"title":"`+strings.Repeat("é", 80)+`","stream":true}}`)
	args := requestedOn(t, sock, call)["args"].(map[string]any)
	expect(t, args["stream"], any(true))
	expect(t, args["title"], any(strings.Repeat("é", 80)))
}

func TestEachStreamReadIsARowWithItsSeq(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	first, second := h.tagRead(d, call, "dc999be3"), h.tagRead(d, call, "DC999BE4")
	expectStatus(t, first, 200)
	expectStatus(t, second, 200)
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid`, call), 2)
	for seq, got := range map[int]answer{1: first, 2: second} {
		id := got.body["read_id"].(string)
		expect(t, h.count(`SELECT seq FROM device_reads WHERE id = $1::uuid`, id), seq)
		read := h.do("GET", "/api/v1/devices/reads/"+id, me, "")
		expectStatus(t, read, 200)
		expect(t, read.body["seq"], any(float64(seq)))
		expect(t, read.body["call_id"], any(call))
	}
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE uid = 'DC999BE3'`), 1)
	// Each read is an event on the call's topic.
	v := h.view(me, call)
	expect(t, strings.Count(strings.Join(kinds(v), " "), "device.tag_read"), 2)
	expect(t, outcome(v), nil)
}

func TestASingleReadCallStillKeepsOneRead(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, `{"method":"nfc.read"}`)
	key := h.upload(d, call, "tag_dump", fixtureDump(t))
	read := `{"outcome":"done","result":{"read":{"blob_key":"` + key + `","uid":"DC999BE3"}}}`
	expectStatus(t, h.post(d, call, "result", read), 200)
	got := h.post(d, call, "result", read)
	expectStatus(t, got, 409)
	expect(t, got.body["reason"], any("call_closed"))
	// The table keeps a single read's call to one row.
	_, err := h.pool.Exec(t.Context(), `INSERT INTO device_reads (device_id, call_id, kind, blob_key, media_type)
		VALUES ($1::uuid, $2::uuid, 'nfc', $3, 'application/json')`, d.id, call, key)
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Code != "23505" {
		t.Fatalf("a second read of a single read's call: %v, want a unique violation", err)
	}
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid AND seq IS NULL`, call), 1)
}

func TestACallReadOnANonStreamCallIsRefused(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, `{"method":"nfc.read"}`)
	got := h.tagRead(d, call, "DC999BE3")
	expectStatus(t, got, 422)
	expect(t, got.body["reason"], any("not_a_stream"))
	answered := h.do("POST", "/api/v1/devices/call-answer?call="+call, d.token,
		`{"read_id":"00000000-0000-0000-0000-000000000000","ask_id":"a","option":0}`)
	expectStatus(t, answered, 422)
	expect(t, answered.body["reason"], any("not_a_stream"))
	expect(t, h.count(`SELECT count(*) FROM device_reads`), 0)
	expect(t, outcome(h.view(me, call)), nil)
}

func TestTheConsumersReplyIsTheAnswer(t *testing.T) {
	h := newHarness(t, auth.Observe)
	fake := &fakeStream{owns: true, reply: Reply{Say: Say{Text: "Line 2: 1 of 3", Detail: "PLA Basic"},
		Ask: &Ask{ID: "a1", Question: "Refill or spool?", Options: []string{"Refill", "Spool"}}}}
	h.store.Stream = fake
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	got := h.tagRead(d, call, "DC999BE3")
	expectStatus(t, got, 200)
	readID := got.body["read_id"].(string)
	say := got.body["say"].(map[string]any)
	expect(t, say["text"], any("Line 2: 1 of 3"))
	expect(t, say["detail"], any("PLA Basic"))
	ask := got.body["ask"].(map[string]any)
	expect(t, ask["id"], any("a1"))
	expect(t, ask["question"], any("Refill or spool?"))
	expect(t, len(ask["options"].([]any)), 2)
	expect(t, len(fake.reads), 1)
	expect(t, fake.reads[0].ID, readID)
	expect(t, *fake.reads[0].Seq, 1)
	expect(t, *fake.reads[0].UID, "DC999BE3")
	expect(t, fake.calls[0], call)
	// A reply the phone cannot show is the consumer's failure.
	fake.reply = Reply{Say: Say{Text: "x"}, Ask: &Ask{ID: "a2", Question: "q", Options: []string{"one"}}}
	expectStatus(t, h.tagRead(d, call, "DC999BE4"), 502)
}

func TestACallNoConsumerOwnsAnswersRead(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	// No consumer at all.
	got := h.tagRead(d, call, "DC999BE3")
	expectStatus(t, got, 200)
	expect(t, got.body["say"].(map[string]any)["text"], any("Read"))
	if _, ok := got.body["ask"]; ok {
		t.Fatalf("an ask with no consumer: %s", got.raw)
	}
	// A consumer that does not own the call.
	fake := &fakeStream{reply: Reply{Say: Say{Text: "not this"}}}
	h.store.Stream = fake
	got = h.tagRead(d, call, "DC999BE4")
	expectStatus(t, got, 200)
	expect(t, got.body["say"].(map[string]any)["text"], any("Read"))
	expect(t, len(fake.reads), 0)
}

func TestAConsumerErrorIs502AndKeepsTheRead(t *testing.T) {
	h := newHarness(t, auth.Observe)
	h.store.Stream = &fakeStream{owns: true, err: errors.New("the consumer broke")}
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	got := h.tagRead(d, call, "DC999BE3")
	expectStatus(t, got, 502)
	expect(t, got.body["reason"], any("stream_failed"))
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid AND seq = 1`, call), 1)
	expect(t, outcome(h.view(me, call)), nil)
}

func TestAnAnswerReachesTheConsumer(t *testing.T) {
	h := newHarness(t, auth.Observe)
	fake := &fakeStream{owns: true, reply: Reply{Say: Say{Text: "Refill or spool?"},
		Ask: &Ask{ID: "a1", Question: "Refill or spool?", Options: []string{"Refill", "Spool"}}}}
	h.store.Stream = fake
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	readID := h.tagRead(d, call, "DC999BE3").body["read_id"].(string)
	choose := func(readID string, option int) answer {
		return h.do("POST", "/api/v1/devices/call-answer?call="+call, d.token,
			`{"read_id":"`+readID+`","ask_id":"a1","option":`+strconv.Itoa(option)+`}`)
	}
	expectStatus(t, choose(readID, 1), 204)
	expect(t, len(fake.answers), 1)
	expect(t, fake.answers[0], [3]any{readID, "a1", 1})
	// A read that is not this call's, and an option past the last, are refused.
	other := h.start(me, d, streamCall)
	otherRead := h.tagRead(d, other, "DC999BE4").body["read_id"].(string)
	for _, id := range []string{otherRead, "00000000-0000-0000-0000-000000000000", "nope"} {
		got := choose(id, 0)
		expectStatus(t, got, 404)
		expect(t, got.body["reason"], any("read_not_found"))
	}
	expectStatus(t, choose(readID, 4), 422)
	expect(t, len(fake.answers), 1)
}

func TestACallReadAfterTheEndIsCallClosed(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	readID := h.tagRead(d, call, "DC999BE3").body["read_id"].(string)
	key := h.upload(d, call, "tag_dump", fixtureDump(t))
	expectStatus(t, h.post(d, call, "result", `{"outcome":"done","result":{"reads":1}}`), 200)
	got := h.do("POST", "/api/v1/devices/call-read?call="+call, d.token,
		`{"read":{"blob_key":"`+key+`","uid":"DC999BE4"}}`)
	expectStatus(t, got, 409)
	expect(t, got.body["reason"], any("call_closed"))
	answered := h.do("POST", "/api/v1/devices/call-answer?call="+call, d.token,
		`{"read_id":"`+readID+`","ask_id":"a1","option":0}`)
	expectStatus(t, answered, 409)
	expect(t, answered.body["reason"], any("call_closed"))
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid`, call), 1)
}

func TestAStreamsDeadlineWithReadsEndsDone(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, `{"method":"nfc.read","args":{"stream":true},"timeout_s":300}`)
	expectStatus(t, h.tagRead(d, call, "DC999BE3"), 200)
	// The phone has gone by the deadline: a stream with a read ends done all the same.
	h.clock.add(301 * time.Second)
	h.fire()
	v := h.view(me, call)
	expect(t, outcome(v), any("done"))
	expect(t, v.body["result"].(map[string]any)["reads"], any(float64(1)))
	expect(t, kinds(v)[len(kinds(v))-1], "device.call_done")
}

func TestAStreamsDeadlineWithNoReadEndsTimeout(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, `{"method":"nfc.read","args":{"stream":true},"timeout_s":100}`)
	h.clock.add(90 * time.Second)
	h.inFront(d)
	h.clock.add(11 * time.Second)
	v := h.view(me, call)
	expect(t, outcome(v), any("timeout"))
	expect(t, v.body["result"], any(nil))
	expect(t, kinds(v)[len(kinds(v))-1], "device.call_failed")
}

func TestAStreamResultTakesReadsAndNoRead(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	expectStatus(t, h.tagRead(d, call, "DC999BE3"), 200)
	expectStatus(t, h.tagRead(d, call, "DC999BE4"), 200)
	key := h.upload(d, call, "tag_dump", fixtureDump(t))
	// A stream's result names no read: each one went to call-read.
	expectStatus(t, h.post(d, call, "result", `{"outcome":"done","result":{"read":{"blob_key":"`+key+`","uid":"DC999BE3"}}}`), 422)
	expectStatus(t, h.post(d, call, "result", `{"outcome":"done","result":{"reads":-1}}`), 422)
	expect(t, outcome(h.view(me, call)), nil)
	// Ruling T1-3: the phone's count is not kept; core's own count of the call's reads is.
	got := h.post(d, call, "result", `{"outcome":"done","result":{"reads":5}}`)
	expectStatus(t, got, 200)
	expect(t, got.body["reads"], any(float64(2)))
	v := h.view(me, call)
	expect(t, outcome(v), any("done"))
	expect(t, v.body["result"].(map[string]any)["reads"], any(float64(2)))
	expect(t, kinds(v)[len(kinds(v))-1], "device.call_done")
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid`, call), 2)
}

func TestStartRefusesAsTheRouteDoes(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	made := h.do("POST", "/api/v1/devices/pairings", me, "")
	claimed := h.claim(made.body["code_url"].(string), `["nfc.read"]`)
	expectStatus(t, claimed, 200)
	id := claimed.body["device_id"].(string)
	ctx := t.Context()
	in := StartIn{DeviceID: id, CallerKind: "flow", Caller: "user:i#me", Method: "nfc.read",
		Args: []byte(`{"stream":true,"title":"Receive"}`), TimeoutS: StreamMaxTimeout}
	call, pending, err := h.store.Start(ctx, in)
	if err != nil || pending != nil {
		t.Fatal(pending, err)
	}
	expect(t, h.count(`SELECT count(*) FROM device_calls WHERE id = $1::uuid AND sent_at IS NOT NULL
		AND caller_kind = 'flow' AND timeout_s = 1800`, call), 1)
	for name, c := range map[string]struct {
		in     StartIn
		reason string
	}{
		"another person's":     {StartIn{DeviceID: id, CallerKind: "flow", Caller: "user:i#you", Method: "nfc.read"}, "not_your_device"},
		"a method not offered": {StartIn{DeviceID: id, CallerKind: "flow", Caller: "user:i#me", Method: "code.scan"}, "method_not_announced"},
		"an other key":         {StartIn{DeviceID: id, CallerKind: "flow", Caller: "user:i#me", Method: "nfc.read", Args: []byte(`{"x":1}`)}, "bad_args"},
	} {
		if _, _, err := h.store.Start(ctx, c.in); reasonOf(err) != c.reason {
			t.Errorf("%s: %v, want %s", name, err, c.reason)
		}
	}
	var p *httpx.Problem
	if _, _, err := h.store.Start(ctx, StartIn{DeviceID: id, CallerKind: "flow", Caller: "user:i#me", Method: "nfc.read",
		TimeoutS: MaxTimeout + 1}); !errors.As(err, &p) || p.Status != 422 {
		t.Fatalf("a single read past MaxTimeout: %v", err)
	}
	h.clock.add(2 * time.Minute)
	if _, _, err := h.store.Start(ctx, in); reasonOf(err) != "offline" {
		t.Fatalf("offline: %v", err)
	}
	expect(t, h.count(`SELECT count(*) FROM device_calls`), 1)
}

func TestTheStreamRoutesNeedTheDeviceToken(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	routes := []string{"/api/v1/devices/call-read?call=" + call, "/api/v1/devices/call-answer?call=" + call}
	for _, path := range routes {
		for _, who := range []string{"", me, "sbdev_" + strings.Repeat("A", 43)} {
			got := h.do("POST", path, who, `{}`)
			expectStatus(t, got, 401)
			expect(t, got.body["reason"], any("device_unauthorized"))
		}
	}
	expectStatus(t, h.do("DELETE", "/api/v1/devices/"+d.id, me, ""), 204)
	for _, path := range routes {
		got := h.do("POST", path, d.token, `{}`)
		expectStatus(t, got, 401)
		expect(t, got.body["reason"], any("device_unauthorized"))
	}
}

// The stream args, normalised as the device gets them; they need no database.
func TestStreamArgsAreNormalised(t *testing.T) {
	for args, want := range map[string]string{
		`{}`:                                 `{}`,
		`{"stream":true}`:                    `{"stream":true}`,
		`{"title":"Receive","stream":true}`:  `{"stream":true,"title":"Receive"}`,
		`{"stream": true, "title": "Ä box"}`: `{"stream":true,"title":"Ä box"}`,
	} {
		got, err := checkArgs("nfc.read", []byte(args))
		if err != nil || string(got) != want {
			t.Errorf("%s: %s %v, want %s", args, got, err, want)
		}
		if isStream("nfc.read", got) != (want != `{}`) {
			t.Errorf("%s: isStream %v", args, isStream("nfc.read", got))
		}
	}
	if _, err := checkArgs("code.scan", []byte(`{"stream":true}`)); reasonOf(err) != "bad_args" {
		t.Errorf("a stream of code.scan: %v", err)
	}
	if isStream("nfc.write", []byte(`{"stream":true}`)) {
		t.Error("an nfc.write is never a stream")
	}
}

// A reply the phone cannot show is refused; it needs no database.
func TestAReplyIsCheckedBeforeThePhoneGetsIt(t *testing.T) {
	ask := func(options ...string) *Ask { return &Ask{ID: "a", Question: "Which?", Options: options} }
	long := strings.Repeat("é", sayMax+1)
	for name, c := range map[string]struct {
		reply Reply
		ok    bool
	}{
		"text":            {Reply{Say: Say{Text: "Read"}}, true},
		"four options":    {Reply{Say: Say{Text: "x"}, Ask: ask("a", "b", "c", "d")}, true},
		"no text":         {Reply{}, false},
		"a long text":     {Reply{Say: Say{Text: long}}, false},
		"a long detail":   {Reply{Say: Say{Text: "x", Detail: long}}, false},
		"one option":      {Reply{Say: Say{Text: "x"}, Ask: ask("a")}, false},
		"five options":    {Reply{Say: Say{Text: "x"}, Ask: ask("a", "b", "c", "d", "e")}, false},
		"an empty option": {Reply{Say: Say{Text: "x"}, Ask: ask("a", "")}, false},
		"no ask id":       {Reply{Say: Say{Text: "x"}, Ask: &Ask{Question: "q", Options: []string{"a", "b"}}}, false},
	} {
		if err := c.reply.check(); (err == nil) != c.ok {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// An answer on a stream call that no consumer owns, or with no consumer at all, is 204 and
// reaches no one.
func TestAnAnswerNoConsumerOwnsChangesNothing(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	readID := h.tagRead(d, call, "DC999BE3").body["read_id"].(string)
	body := `{"read_id":"` + readID + `","ask_id":"a1","option":0}`
	expectStatus(t, h.do("POST", "/api/v1/devices/call-answer?call="+call, d.token, body), 204)
	fake := &fakeStream{}
	h.store.Stream = fake
	expectStatus(t, h.do("POST", "/api/v1/devices/call-answer?call="+call, d.token, body), 204)
	expect(t, len(fake.answers), 0)
	expect(t, len(fake.reads), 0)
	expect(t, outcome(h.view(me, call)), nil)
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid`, call), 1)
}

// Ruling T1-4: a post of a read whose blob key the call already has (the phone's retry after a
// 502 or a lost reply) answers the same read: no second row, no second device.tag_read, and the
// consumer is asked again.
func TestARetriedReadIsTheSameRead(t *testing.T) {
	h := newHarness(t, auth.Observe)
	fake := &fakeStream{owns: true, err: errors.New("the consumer broke")}
	h.store.Stream = fake
	me := h.person("user:i#me")
	d := h.pair(me)
	call := h.start(me, d, streamCall)
	dump := fixtureDump(t)
	key := h.upload(d, call, "tag_dump", dump)
	expectStatus(t, h.postRead(d, call, key, "DC999BE3"), 502)
	fake.mu.Lock()
	fake.err, fake.reply = nil, Reply{Say: Say{Text: "Line 1: 1 of 1"}}
	fake.mu.Unlock()
	// The phone uploads the same dump again (the same key) and posts it again.
	expect(t, h.upload(d, call, "tag_dump", dump), key)
	got := h.postRead(d, call, key, "DC999BE3")
	expectStatus(t, got, 200)
	expect(t, got.body["say"].(map[string]any)["text"], any("Line 1: 1 of 1"))
	again := h.postRead(d, call, key, "DC999BE3")
	expectStatus(t, again, 200)
	expect(t, again.body["read_id"], got.body["read_id"])
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid`, call), 1)
	expect(t, strings.Count(strings.Join(kinds(h.view(me, call)), " "), "device.tag_read"), 1)
	expect(t, len(fake.reads), 3)
	expect(t, fake.reads[2].ID, got.body["read_id"].(string))
	// Another tag is a read of its own, with the next seq.
	next := h.tagRead(d, call, "DC999BE4")
	expectStatus(t, next, 200)
	expect(t, h.count(`SELECT seq FROM device_reads WHERE id = $1::uuid`, next.body["read_id"].(string)), 2)
}

// Ruling T1-5: a read that names a blob this call's device did not upload is refused alone;
// the stream stays open and takes the next read.
func TestAForeignBlobRefusesOneReadAndKeepsTheStream(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	other := h.start(me, d, streamCall)
	foreign := h.upload(d, other, "tag_dump", fixtureDump(t))
	call := h.start(me, d, streamCall)
	for _, key := range []string{foreign, "tag_dump-" + strings.Repeat("0", 64)} {
		got := h.postRead(d, call, key, "DC999BE3")
		expectStatus(t, got, 422)
		expect(t, got.body["reason"], any("foreign_blob"))
	}
	v := h.view(me, call)
	expect(t, outcome(v), nil)
	if strings.Contains(strings.Join(kinds(v), " "), "device.call_failed") {
		t.Fatalf("a foreign blob ended the stream: %v", kinds(v))
	}
	expect(t, h.count(`SELECT count(*) FROM device_reads WHERE call_id = $1::uuid`, call), 0)
	got := h.tagRead(d, call, "DC999BE4")
	expectStatus(t, got, 200)
	expect(t, h.count(`SELECT seq FROM device_reads WHERE id = $1::uuid`, got.body["read_id"].(string)), 1)
}

// Start answers the pending action an assistant's or a flow's nfc.write waits for, as the
// route's 202 does, and does not send the call.
func TestStartKeepsAWritesPendingAction(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	call, pending, err := h.store.Start(t.Context(), StartIn{DeviceID: d.id, CallerKind: "flow", Caller: "user:i#me",
		Method: "nfc.write", Args: []byte(`{"records":[{"recordType":"text","text":"PLA"}]}`)})
	if err != nil || pending == nil {
		t.Fatal(pending, err)
	}
	expect(t, h.count(`SELECT count(*) FROM device_calls WHERE id = $1::uuid AND approval_id = $2::uuid
		AND sent_at IS NULL`, call, *pending), 1)
	expect(t, h.count(`SELECT count(*) FROM ai_approvals WHERE id = $1::uuid AND decision IS NULL`, *pending), 1)
}

// A core that starts before the API has applied StreamsMigration (no device_reads.seq) still
// takes a single read's result and ends a call at its deadline; it refuses a stream call until
// the migration is applied.
func TestCallsWorkBeforeTheStreamsMigration(t *testing.T) {
	pool, rest := testdb.Migrated(t, StreamsMigration)
	h := newHarnessOn(t, auth.Off, pool)
	d := h.pair("")
	call := h.start("", d, `{"method":"nfc.read"}`)
	key := h.upload(d, call, "tag_dump", fixtureDump(t))
	done := h.post(d, call, "result", `{"outcome":"done","result":{"read":{"blob_key":"`+key+`","uid":"DC999BE3"}}}`)
	expectStatus(t, done, 200)
	read := h.do("GET", "/api/v1/devices/reads/"+done.body["read_id"].(string), "", "")
	expectStatus(t, read, 200)
	expect(t, read.body["seq"], any(nil))
	late := h.start("", d, `{"method":"code.scan","timeout_s":5}`)
	h.clock.add(6 * time.Second)
	h.fire()
	expect(t, outcome(h.view("", late)), any("timeout"))
	got := h.do("POST", "/api/v1/devices/"+d.id+"/calls", "", streamCall)
	expectStatus(t, got, 503)
	expect(t, got.body["reason"], any("streams_unavailable"))
	rest()
	stream := h.start("", d, streamCall)
	expectStatus(t, h.tagRead(d, stream, "DC999BE3"), 200)
}
