package upload

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

const session = "aaaaaaaa-1111-4111-8111-111111111111"

// fakeCore keeps what core would: each file's state and its chunks, and the bytes PUT.
type fakeCore struct {
	states  map[string]*registry.FileState
	chunks  map[string]map[[2]int64]registry.Chunk // path → (generation, offset) → chunk
	objects map[string][]byte                      // upload id → bytes
	pending map[string]registry.Begin
	puts    int
	fails   int // 503s to answer before the next commit succeeds
	busy    int // 409 file-busy answers before the next commit succeeds
	nextID  int64
	unknown bool            // answer 404 unknown-session
	off     bool            // answer 409 uploads-off
	refuse  map[string]bool // paths to answer 422
	deny    error           // the answer to every begin, when set
	begins  int
	begun   []string // the path of each begin, in order
	// clock, when set, is moved by slow at each begin and commit: core's answer time.
	clock *time.Time
	slow  time.Duration
	// failStatus is the status of the fails answers (503 when 0); retryAfter is their
	// Retry-After.
	failStatus int
	retryAfter time.Duration
	// beginFails are fails answers to the next begins.
	beginFails int
	commits    []time.Time // each commit's time on clock
	// reads is the session of each read of the states, "" for all; readErr answers them, when set.
	reads   []string
	readErr error
	// unfiltered lists every session's states whatever session is asked for, as an older core does.
	unfiltered bool
}

func (f *fakeCore) answer() {
	if f.clock != nil {
		*f.clock = f.clock.Add(f.slow)
	}
}

func (f *fakeCore) failure() error {
	return &registry.ProblemError{Status: cmp.Or(f.failStatus, 503), RetryAfter: f.retryAfter}
}

func newCore() *fakeCore {
	return &fakeCore{states: map[string]*registry.FileState{}, chunks: map[string]map[[2]int64]registry.Chunk{},
		objects: map[string][]byte{}, pending: map[string]registry.Begin{}}
}

func (f *fakeCore) Files(_ context.Context, _, session string, after int64, limit int) ([]registry.FileState, bool, error) {
	f.reads = append(f.reads, session)
	if f.readErr != nil {
		return nil, false, f.readErr
	}
	var out []registry.FileState
	for _, s := range f.states {
		if s.ID > after && (session == "" || f.unfiltered || s.SessionID == session) {
			out = append(out, *s)
		}
	}
	return out, false, nil
}

func (f *fakeCore) state(path, kind string) *registry.FileState {
	s := f.states[path]
	if s == nil {
		f.nextID++
		s = &registry.FileState{ID: f.nextID, SessionID: session, Path: path, Kind: kind}
		f.states[path] = s
		f.chunks[path] = map[[2]int64]registry.Chunk{}
	}
	return s
}

func kindOf(path string) string {
	if strings.HasSuffix(path, ".jsonl") {
		return "transcript"
	}
	return "file"
}

func (f *fakeCore) BeginUpload(_ context.Context, _, session string, b registry.Begin) (registry.Began, error) {
	f.begins++
	f.begun = append(f.begun, b.Path)
	f.answer()
	if f.beginFails > 0 {
		f.beginFails--
		return registry.Began{}, f.failure()
	}
	if f.off {
		return registry.Began{}, &registry.ProblemError{Status: 409, Reason: "uploads-off"}
	}
	if f.refuse[b.Path] {
		return registry.Began{}, &registry.ProblemError{Status: 422, Reason: "bad-path"}
	}
	if f.deny != nil {
		return registry.Began{}, f.deny
	}
	if f.unknown {
		return registry.Began{}, &registry.ProblemError{Status: 404, Reason: "unknown-session"}
	}
	s := f.state(b.Path, kindOf(b.Path))
	s.SessionID = session
	if s.Kind == "file" {
		if s.FileSHA256 != nil && *s.FileSHA256 == b.SHA256 {
			c := *s
			return registry.Began{Recorded: true, File: &c}, nil
		}
	} else {
		if c, ok := f.chunks[b.Path][[2]int64{b.Generation, b.Offset}]; ok {
			if c.SHA256 != b.SHA256 || c.Size != b.Size {
				return registry.Began{}, &registry.ProblemError{Status: 409, Reason: "chunk-differs"}
			}
			cp := *s
			return registry.Began{Recorded: true, File: &cp}, nil
		}
		if !(b.Generation == s.Generation && b.Offset == s.UploadedBytes || b.Generation == s.Generation+1 && b.Offset == 0) {
			return registry.Began{}, &registry.ProblemError{Status: 409, Reason: "offset-mismatch"}
		}
	}
	id := "up-" + b.SHA256[:8]
	f.pending[id] = b
	return registry.Began{Upload: &registry.Upload{UploadID: id, URL: "https://s3/" + id}}, nil
}

func (f *fakeCore) PutBytes(_ context.Context, up registry.Upload, body []byte) error {
	f.puts++
	f.objects[up.UploadID] = append([]byte(nil), body...)
	return nil
}

func (f *fakeCore) CommitUpload(_ context.Context, _, _ string, c registry.Commit) (registry.FileState, error) {
	f.answer()
	if f.clock != nil {
		f.commits = append(f.commits, *f.clock)
	}
	if f.fails > 0 {
		f.fails--
		return registry.FileState{}, f.failure()
	}
	if f.busy > 0 {
		f.busy--
		return registry.FileState{}, &registry.ProblemError{Status: 409, Reason: "file-busy"}
	}
	b := f.pending[c.UploadID]
	body := f.objects[c.UploadID]
	if sum(body) != b.SHA256 || int64(len(body)) != b.Size {
		return registry.FileState{}, &registry.ProblemError{Status: 422, Reason: "store_object_mismatch"}
	}
	s := f.states[c.Path]
	if s.Kind == "file" {
		h := b.SHA256
		s.FileSHA256, s.UploadedBytes = &h, b.Size
		s.Generation++
		return *s, nil
	}
	ch := registry.Chunk{Offset: c.Offset, Size: b.Size, SHA256: b.SHA256}
	f.chunks[c.Path][[2]int64{c.Generation, c.Offset}] = ch
	s.Generation, s.UploadedBytes, s.LastChunk = c.Generation, c.Offset+b.Size, &ch
	return *s, nil
}

// lose drops what core holds of the paths, as its retention does.
func (f *fakeCore) lose(paths ...string) {
	for _, p := range paths {
		delete(f.states, p)
		delete(f.chunks, p)
	}
}

// transcript is the bytes core holds of a path's generation, in order.
func (f *fakeCore) transcript(path string, gen int64) []byte {
	var out []byte
	for off := int64(0); ; {
		c, ok := f.chunks[path][[2]int64{gen, off}]
		if !ok {
			return out
		}
		for id, b := range f.pending {
			if b.Path == path && b.Generation == gen && b.Offset == off {
				out = append(out, f.objects[id]...)
			}
		}
		off += c.Size
	}
}

func file(t *testing.T, dir, name, body string, live bool, age time.Duration) discover.File {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	at := time.Now().Add(-age)
	_ = os.Chtimes(p, at, at)
	st, _ := os.Stat(p)
	return discover.File{SessionID: session, Path: name, Abs: p, Transcript: strings.HasSuffix(name, ".jsonl"),
		Live: live, MediaType: "text/plain", Size: st.Size(), ModTime: st.ModTime(), Ino: stampOf(st).ino}
}

func newUploader(core *fakeCore) *Uploader {
	u := New(core, "m", Options{ChunkMax: 16, Rate: 0, Idle: time.Minute})
	u.sleep = func(context.Context, time.Duration) error { return nil }
	return u
}

// A transcript goes up in chunks that end on a line; a live one's unended last line waits.
func TestATranscriptGoesUpInLineChunks(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	dir := t.TempDir()
	body := "{\"a\":1}\n{\"b\":22}\n{\"c\":333}\n{\"part"
	f := file(t, dir, "transcript.jsonl", body, true, 0)
	if err := u.Pass(context.Background(), []discover.File{f}); err != nil {
		t.Fatal(err)
	}
	got := core.transcript("transcript.jsonl", 0)
	if string(got) != "{\"a\":1}\n{\"b\":22}\n{\"c\":333}\n" {
		t.Fatalf("core holds %q", got)
	}
	for k, c := range core.chunks["transcript.jsonl"] {
		if c.Size > 16 {
			t.Errorf("chunk %v is %d bytes", k, c.Size)
		}
	}
	// It grows: only the new bytes go.
	puts := core.puts
	f = file(t, dir, "transcript.jsonl", body+"\":4}\n", true, 0)
	if err := u.Pass(context.Background(), []discover.File{f}); err != nil {
		t.Fatal(err)
	}
	if got := core.transcript("transcript.jsonl", 0); string(got) != body+"\":4}\n" {
		t.Fatalf("core holds %q", got)
	}
	if core.puts != puts+1 {
		t.Fatalf("sent %d PUTs for one new line", core.puts-puts)
	}
	// Nothing changed: nothing is sent.
	puts = core.puts
	_ = u.Pass(context.Background(), []discover.File{f})
	if core.puts != puts {
		t.Fatal("an unchanged file was sent again")
	}
}

// An ended, idle transcript sends its last line even without a newline.
func TestAnIdleEndedTranscriptSendsItsTail(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	f := file(t, t.TempDir(), "transcript.jsonl", "{\"a\":1}\n{\"end\":2}", false, time.Hour)
	_ = u.Pass(context.Background(), []discover.File{f})
	if got := core.transcript("transcript.jsonl", 0); string(got) != "{\"a\":1}\n{\"end\":2}" {
		t.Fatalf("core holds %q", got)
	}
}

// A restart resumes from core's offsets; a file rewritten under core's last chunk starts a
// new generation.
func TestARestartResumesAndARewriteStartsOver(t *testing.T) {
	core := newCore()
	dir := t.TempDir()
	f := file(t, dir, "transcript.jsonl", "{\"a\":1}\n", true, 0)
	_ = newUploader(core).Pass(context.Background(), []discover.File{f})
	f = file(t, dir, "transcript.jsonl", "{\"a\":1}\n{\"b\":2}\n", true, 0)
	u := newUploader(core) // a new process
	_ = u.Pass(context.Background(), []discover.File{f})
	if got := core.transcript("transcript.jsonl", 0); string(got) != "{\"a\":1}\n{\"b\":2}\n" {
		t.Fatalf("core holds %q", got)
	}
	// Rewritten: other bytes where core's last chunk was.
	f = file(t, dir, "transcript.jsonl", "{\"x\":9}\n{\"y\":8}\n{\"z\":7}\n", true, 0)
	_ = u.Pass(context.Background(), []discover.File{f})
	if s := core.states["transcript.jsonl"]; s.Generation != 1 {
		t.Fatalf("state %+v, want generation 1", s)
	}
	if got := core.transcript("transcript.jsonl", 1); string(got) != "{\"x\":9}\n{\"y\":8}\n{\"z\":7}\n" {
		t.Fatalf("generation 1 holds %q", got)
	}
	// Shrunk: a new generation too.
	f = file(t, dir, "transcript.jsonl", "{\"s\":1}\n", true, 0)
	_ = u.Pass(context.Background(), []discover.File{f})
	if s := core.states["transcript.jsonl"]; s.Generation != 2 || s.UploadedBytes != 8 {
		t.Fatalf("state %+v, want generation 2", s)
	}
}

// A whole file is sent once per content, and a failed commit is retried.
func TestAFileIsSentWhenItsBytesChange(t *testing.T) {
	core := newCore()
	core.fails = 1
	u := newUploader(core)
	dir := t.TempDir()
	f := file(t, dir, "scratchpad/notes.txt", "one", true, 0)
	if err := u.Pass(context.Background(), []discover.File{f}); err != nil {
		t.Fatal(err)
	}
	if s := core.states["scratchpad/notes.txt"]; s == nil || *s.FileSHA256 != sum([]byte("one")) {
		t.Fatalf("state %+v", s)
	}
	puts := core.puts
	// Touched, same bytes: core holds them, nothing is PUT.
	f = file(t, dir, "scratchpad/notes.txt", "one", true, 0)
	_ = u.Pass(context.Background(), []discover.File{f})
	if core.puts != puts {
		t.Fatal("the same bytes were PUT again")
	}
	f = file(t, dir, "scratchpad/notes.txt", "two!", true, 0)
	_ = u.Pass(context.Background(), []discover.File{f})
	if s := core.states["scratchpad/notes.txt"]; *s.FileSHA256 != sum([]byte("two!")) {
		t.Fatalf("state %+v", s)
	}
}

// A session core has no row of yet is tried again at the next pass.
func TestAnUnknownSessionWaits(t *testing.T) {
	core := newCore()
	core.unknown = true
	u := newUploader(core)
	f := file(t, t.TempDir(), "transcript.jsonl", "{\"a\":1}\n", true, 0)
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	_ = u.Pass(context.Background(), []discover.File{f})
	core.unknown = false
	_ = u.Pass(context.Background(), []discover.File{f})
	if len(core.states) != 0 {
		t.Fatal("an unknown session was asked again at once")
	}
	at = at.Add(2 * time.Minute)
	_ = u.Pass(context.Background(), []discover.File{f})
	if got := core.transcript("transcript.jsonl", 0); !bytes.Equal(got, []byte("{\"a\":1}\n")) {
		t.Fatalf("core holds %q", got)
	}
}

// Backfill waits for the rate; a live session's bytes do not.
func TestBackfillIsCappedAndLiveGoesFirst(t *testing.T) {
	core := newCore()
	u := New(core, "m", Options{ChunkMax: 16, Rate: 8, Idle: time.Minute})
	var waited time.Duration
	u.sleep = func(_ context.Context, d time.Duration) error { waited += d; return nil }
	dir := t.TempDir()
	ended := file(t, dir, "old/transcript.jsonl", "{\"a\":1}\n{\"b\":2}\n", false, time.Hour)
	ended.SessionID = "bbbbbbbb-2222-4222-8222-222222222222"
	ended.Path = "subagents/agent-old.jsonl"
	live := file(t, dir, "transcript.jsonl", "{\"live\":1}\n", true, 0)
	var order []string
	u.sent = func(f discover.File) { order = append(order, f.SessionID[:1]) }
	_ = u.Pass(context.Background(), []discover.File{ended, live})
	if strings.Join(order, "") != "ab" {
		t.Fatalf("order %v, want the live session first", order)
	}
	if waited < time.Second {
		t.Fatalf("backfill of 16 bytes at 8 B/s waited %v", waited)
	}
}

// A pass backfills for its turn only, then ends, so the next one starts with the live
// sessions again.
func TestABackfillTurnEnds(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	u.sleep = func(_ context.Context, d time.Duration) error { at = at.Add(d); return nil }
	u.o.Rate = 1
	dir := t.TempDir()
	a := file(t, dir, "a/transcript.jsonl", "{\"a\":1}\n", false, time.Hour)
	b := file(t, dir, "b/transcript.jsonl", "{\"b\":1}\n", false, time.Hour)
	b.SessionID = "bbbbbbbb-2222-4222-8222-222222222222"
	b.Path = "subagents/agent-b.jsonl"
	u.o.BackfillTurn = 5 * time.Second
	_ = u.Pass(context.Background(), []discover.File{a, b})
	if len(core.states) != 1 {
		t.Fatalf("the pass went past its turn: %d files", len(core.states))
	}
	_ = u.Pass(context.Background(), []discover.File{a, b})
	if len(core.states) != 2 {
		t.Fatalf("the next pass did not go on: %d files", len(core.states))
	}
}

// logs captures slog's records for one test.
func logs(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	return &buf
}

// settings answers each of answers in turn, then the last one again.
func settings(calls *int, answers ...func() (registry.Settings, error)) func(context.Context) (registry.Settings, error) {
	return func(context.Context) (registry.Settings, error) {
		i := min(*calls, len(answers)-1)
		*calls++
		return answers[i]()
	}
}

func on() (registry.Settings, error)  { return registry.Settings{SessionFilesUpload: true}, nil }
func off() (registry.Settings, error) { return registry.Settings{}, nil }

func noSleep(context.Context, time.Duration) error { return nil }

// runOnce runs the upload loop over lists, then ends it.
func runOnce(u *Uploader, lists ...[]discover.File) {
	ch := make(chan discover.Result, len(lists))
	for _, l := range lists {
		ch <- discover.Result{Files: l}
	}
	close(ch)
	u.Run(context.Background(), ch)
}

// The setting true turns uploads on, and the loop uploads.
func TestUploadsOnWhenTheSettingIsTrue(t *testing.T) {
	buf := logs(t)
	var calls int
	if !Enabled(context.Background(), settings(&calls, on), false, noSleep) {
		t.Fatal("uploads are off with the setting true")
	}
	core := newCore()
	u := newUploader(core)
	runOnce(u, []discover.File{file(t, t.TempDir(), "transcript.jsonl", "{\"a\":1}\n", true, 0)})
	if core.puts == 0 {
		t.Fatal("nothing was uploaded")
	}
	if strings.Count(buf.String(), "uploads are on") != 1 {
		t.Fatalf("logs %q", buf)
	}
}

// The setting false turns uploads off, and says so once.
func TestUploadsOffWhenTheSettingIsFalse(t *testing.T) {
	buf := logs(t)
	var calls int
	if Enabled(context.Background(), settings(&calls, off), false, noSleep) {
		t.Fatal("uploads are on with the setting false")
	}
	if calls != 1 || strings.Count(buf.String(), "uploads are off") != 1 || !strings.Contains(buf.String(), "setting") {
		t.Fatalf("calls %d, logs %q", calls, buf)
	}
}

// A core with no settings route (404) means off, with no retry.
func TestUploadsOffWhenTheSettingsRouteIs404(t *testing.T) {
	buf := logs(t)
	var calls int
	missing := func() (registry.Settings, error) { return registry.Settings{}, registry.ErrRouteMissing }
	if Enabled(context.Background(), settings(&calls, missing), false, noSleep) {
		t.Fatal("uploads are on after a 404")
	}
	if calls != 1 || strings.Count(buf.String(), "uploads are off") != 1 {
		t.Fatalf("calls %d, logs %q", calls, buf)
	}
}

// A transient failure is tried again; the setting true then turns uploads on. A failure that
// lasts means off.
func TestUploadsOnAfterATransientErrorThenTrue(t *testing.T) {
	logs(t)
	var calls int
	unavailable := func() (registry.Settings, error) { return registry.Settings{}, &registry.ProblemError{Status: 503} }
	var waits []time.Duration
	sleep := func(_ context.Context, d time.Duration) error { waits = append(waits, d); return nil }
	if !Enabled(context.Background(), settings(&calls, unavailable, unavailable, on), false, sleep) {
		t.Fatal("uploads are off after a 503 then true")
	}
	if calls != 3 || len(waits) != 2 {
		t.Fatalf("calls %d, waits %v", calls, waits)
	}
	buf := logs(t)
	calls = 0
	if Enabled(context.Background(), settings(&calls, unavailable), false, noSleep) {
		t.Fatal("uploads are on while core keeps failing")
	}
	if calls < 2 || strings.Count(buf.String(), "uploads are off") != 1 {
		t.Fatalf("calls %d, logs %q", calls, buf)
	}
}

// #9063: fleetd reads the settings at start for the uploads and the login capture, and again at each rescan for the capture (#9297); a
// transient failure is tried again, and the answer's capture_logins comes back as read.
func TestReadSettingsKeepsTheCaptureSetting(t *testing.T) {
	var calls int
	unavailable := func() (registry.Settings, error) { return registry.Settings{}, &registry.ProblemError{Status: 503} }
	capture := func() (registry.Settings, error) { return registry.Settings{CaptureLogins: true}, nil }
	s, err := ReadSettings(context.Background(), settings(&calls, unavailable, capture), noSleep)
	if err != nil || !s.CaptureLogins || s.SessionFilesUpload || calls != 2 {
		t.Fatalf("%+v %v, calls %d", s, err, calls)
	}
}

// A request that timed out (http.Client's timeout matches context.DeadlineExceeded) while
// fleetd's own context is live is transient: it is tried again.
func TestUploadsOnAfterARequestTimeoutThenTrue(t *testing.T) {
	logs(t)
	var calls int
	timeout := func() (registry.Settings, error) {
		return registry.Settings{}, fmt.Errorf("GET settings: %w", context.DeadlineExceeded)
	}
	if !Enabled(context.Background(), settings(&calls, timeout, on), false, noSleep) {
		t.Fatal("uploads are off after a request timeout then true")
	}
	if calls != 2 {
		t.Fatalf("calls %d, want 2", calls)
	}
}

// A write that timed out is tried again; once fleetd's own context ends, it is not.
func TestRetryTriesATimedOutCallAgain(t *testing.T) {
	u := newUploader(newCore())
	var calls int
	err := u.retry(context.Background(), true, func() error {
		if calls++; calls == 1 {
			return fmt.Errorf("PUT: %w", context.DeadlineExceeded)
		}
		return nil
	})
	if err != nil || calls != 2 {
		t.Fatalf("err %v, calls %d, want nil after 2", err, calls)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	calls = 0
	_ = u.retry(ctx, true, func() error { calls++; return fmt.Errorf("PUT: %w", context.DeadlineExceeded) })
	if calls != 1 {
		t.Fatalf("calls %d after fleetd's context ended, want 1", calls)
	}
}

// --no-upload forces uploads off and never asks core.
func TestNoUploadForcesUploadsOff(t *testing.T) {
	buf := logs(t)
	var calls int
	if Enabled(context.Background(), settings(&calls, on), true, noSleep) {
		t.Fatal("uploads are on with --no-upload")
	}
	if calls != 0 || strings.Count(buf.String(), "--no-upload") != 1 {
		t.Fatalf("calls %d, logs %q", calls, buf)
	}
}

// Core's 409 uploads-off mid-run stops the uploads for the run: logged once, never retried.
func TestUploadsOffMidRunStops(t *testing.T) {
	buf := logs(t)
	core := newCore()
	u := newUploader(core)
	dir := t.TempDir()
	a := file(t, dir, "transcript.jsonl", "{\"a\":1}\n", true, 0)
	b := file(t, dir, "scratchpad/b.txt", "b", true, 0)
	core.off = true
	runOnce(u, []discover.File{a, b}, []discover.File{a, b}, []discover.File{a, b})
	if core.begins != 1 {
		t.Fatalf("%d begins after uploads-off, want 1", core.begins)
	}
	if strings.Count(buf.String(), "uploads-off") != 1 {
		t.Fatalf("logs %q", buf)
	}
}

// An ended transcript of many chunks stops at the pass's backfill turn, between chunks, and
// the next pass goes on from there.
func TestALongEndedTranscriptYieldsAtTheTurn(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	u.sleep = func(_ context.Context, d time.Duration) error { at = at.Add(d); return nil }
	u.o.Rate = 1
	u.o.BackfillTurn = 20 * time.Second
	body := "" // 9-byte lines, each its own: one per 16-byte chunk
	for i := 0; i < 10; i++ {
		body += "{\"a\":1" + string(rune('0'+i)) + "}\n"
	}
	f := file(t, t.TempDir(), "transcript.jsonl", body, false, time.Hour)
	_ = u.Pass(context.Background(), []discover.File{f})
	got := core.states["transcript.jsonl"].UploadedBytes
	if got == 0 || got > 27 {
		t.Fatalf("the first pass sent %d of %d bytes in a 20 s turn at 1 B/s", got, len(body))
	}
	for i := 0; i < 10; i++ {
		_ = u.Pass(context.Background(), []discover.File{f})
	}
	if string(core.transcript("transcript.jsonl", 0)) != body {
		t.Fatalf("core holds %q", core.transcript("transcript.jsonl", 0))
	}
}

// The backfill waits for the rate only for bytes it PUTs: a session core does not know costs
// no wait.
func TestAnUnknownSessionCostsNoBackfillWait(t *testing.T) {
	core := newCore()
	core.unknown = true
	u := New(core, "m", Options{ChunkMax: 16, Rate: 1, Idle: time.Minute})
	var waited time.Duration
	u.sleep = func(_ context.Context, d time.Duration) error { waited += d; return nil }
	_ = u.Pass(context.Background(), []discover.File{file(t, t.TempDir(), "transcript.jsonl", "{\"a\":1}\n", false, time.Hour)})
	if waited != 0 {
		t.Fatalf("waited %v for an unknown session", waited)
	}
}

// An ended file that fails is logged, and does not fail the pass; a live one whose
// failure lasts (503s past every retry) does. A live file core refuses for good is
// TestARefusedLiveFileDoesNotFailThePass.
func TestAFailingEndedFileDoesNotFailThePass(t *testing.T) {
	logs(t)
	core := newCore()
	core.refuse = map[string]bool{"scratchpad/bad.txt": true}
	u := newUploader(core)
	dir := t.TempDir()
	ended := file(t, dir, "scratchpad/bad.txt", "x", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{ended}); err != nil {
		t.Fatalf("an ended file's failure failed the pass: %v", err)
	}
	core.refuse = nil
	core.fails = 1000
	live := file(t, dir, "scratchpad/bad.txt", "y", true, 0)
	if err := u.Pass(context.Background(), []discover.File{live}); err == nil {
		t.Fatal("a live file's failure was not answered")
	}
}

// An ended file core refuses for good (a 4xx) waits refusedWait before it is tried again,
// so it is not retried and logged at every pass.
func TestARefusedEndedFileWaits(t *testing.T) {
	logs(t)
	core := newCore()
	core.refuse = map[string]bool{"scratchpad/bad.txt": true}
	u := newUploader(core)
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	ended := file(t, t.TempDir(), "scratchpad/bad.txt", "x", false, time.Hour)
	_ = u.Pass(context.Background(), []discover.File{ended})
	_ = u.Pass(context.Background(), []discover.File{ended})
	if core.begins != 1 {
		t.Fatalf("a refused ended file was tried %d times at once", core.begins)
	}
	at = at.Add(refusedWait + time.Second)
	_ = u.Pass(context.Background(), []discover.File{ended})
	if core.begins != 2 {
		t.Fatalf("not tried again after refusedWait: %d", core.begins)
	}
}

// A live file core refuses for good (a 4xx that is not 429) does not fail the pass, so
// Run's pause does not grow for the other sessions.
func TestARefusedLiveFileDoesNotFailThePass(t *testing.T) {
	logs(t)
	core := newCore()
	core.refuse = map[string]bool{"scratchpad/bad.txt": true}
	u := newUploader(core)
	live := file(t, t.TempDir(), "scratchpad/bad.txt", "x", true, 0)
	if err := u.Pass(context.Background(), []discover.File{live}); err != nil {
		t.Fatalf("a refused live file failed the pass: %v", err)
	}
}

// A live file core refused for good is not read, sent or logged again until it changes.
func TestARefusedLiveFileWaitsUntilItChanges(t *testing.T) {
	out := logs(t)
	core := newCore()
	core.refuse = map[string]bool{"scratchpad/bad.txt": true}
	u := newUploader(core)
	dir := t.TempDir()
	live := file(t, dir, "scratchpad/bad.txt", "x", true, 0)
	for i := 0; i < 3; i++ {
		if err := u.Pass(context.Background(), []discover.File{live}); err != nil {
			t.Fatalf("pass %d: %v", i, err)
		}
	}
	if core.begins != 1 {
		t.Fatalf("an unchanged refused live file was sent %d times", core.begins)
	}
	if n := strings.Count(out.String(), "uploading a session file failed"); n != 1 {
		t.Fatalf("the refusal was logged %d times", n)
	}
	// It changed: it is tried again, and core takes it now.
	core.refuse = nil
	live = file(t, dir, "scratchpad/bad.txt", "xy", true, 0)
	if err := u.Pass(context.Background(), []discover.File{live}); err != nil {
		t.Fatal(err)
	}
	if s := core.states["scratchpad/bad.txt"]; s == nil || *s.FileSHA256 != sum([]byte("xy")) {
		t.Fatalf("state %+v", s)
	}
}

// A 409 file-busy is not a refusal: the commit is tried again at once, and a file whose
// commits stay busy is tried again at the next pass, live or ended, with no refusedWait.
func TestAFileBusyCommitIsTriedAgain(t *testing.T) {
	logs(t)
	core := newCore()
	core.busy = 1
	u := newUploader(core)
	dir := t.TempDir()
	live := file(t, dir, "scratchpad/live.txt", "a", true, 0)
	if err := u.Pass(context.Background(), []discover.File{live}); err != nil {
		t.Fatalf("one file-busy commit failed the pass: %v", err)
	}
	if core.states["scratchpad/live.txt"].FileSHA256 == nil {
		t.Fatal("a file-busy commit was not tried again")
	}
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	for _, f := range []discover.File{
		file(t, dir, "scratchpad/live2.txt", "b", true, 0),
		file(t, dir, "scratchpad/ended.txt", "c", false, time.Hour),
	} {
		core.busy = attempts
		_ = u.Pass(context.Background(), []discover.File{f})
		if s := core.states[f.Path]; s.FileSHA256 != nil {
			t.Fatalf("%s: committed while core was busy", f.Path)
		}
		// The same file at the same time: it is not held back as refused.
		_ = u.Pass(context.Background(), []discover.File{f})
		if s := core.states[f.Path]; s.FileSHA256 == nil {
			t.Fatalf("%s: not tried again after file-busy", f.Path)
		}
	}
}

// A session whose row core has not taken yet is not read or sent; one core holds files of is
// sent at once, and the rest once the reporter has sent their rows.
func TestASessionWaitsForItsRow(t *testing.T) {
	core := newCore()
	const other = "bbbbbbbb-2222-4222-8222-222222222222"
	core.state("held.txt", "file") // core holds a file of session
	known := map[string]bool{}
	u := New(core, "m", Options{ChunkMax: 16, Idle: time.Minute, Known: func(s string) bool { return known[s] }})
	u.sleep = noSleep
	dir := t.TempDir()
	held := file(t, dir, "scratchpad/a.txt", "a", false, time.Hour)
	waiting := file(t, dir, "scratchpad/b.txt", "b", false, time.Hour)
	waiting.SessionID = other
	if err := u.Pass(context.Background(), []discover.File{held, waiting}); err != nil {
		t.Fatal(err)
	}
	if core.begins != 1 || core.states["scratchpad/a.txt"] == nil {
		t.Fatalf("begins %d, states %v: want only the held session's file", core.begins, core.states)
	}
	known[other] = true
	if err := u.Pass(context.Background(), []discover.File{held, waiting}); err != nil {
		t.Fatal(err)
	}
	if core.states["scratchpad/b.txt"] == nil {
		t.Fatal("a session the reporter sent was not uploaded")
	}
	// A file that core took in this run holds its session: a later file of it is sent,
	// though Known no longer names it.
	const third = "cccccccc-3333-4333-8333-333333333333"
	known[third] = true
	sent := file(t, dir, "scratchpad/c.txt", "c", false, time.Hour)
	sent.SessionID = third
	if err := u.Pass(context.Background(), []discover.File{sent}); err != nil {
		t.Fatal(err)
	}
	if core.states["scratchpad/c.txt"] == nil {
		t.Fatal("the first file of a known session was not uploaded")
	}
	delete(known, third)
	later := file(t, dir, "scratchpad/d.txt", "d", false, time.Hour)
	later.SessionID = third
	if err := u.Pass(context.Background(), []discover.File{later}); err != nil {
		t.Fatal(err)
	}
	if core.states["scratchpad/d.txt"] == nil {
		t.Fatal("a session core took a file of in this run waited for Known")
	}
}

// A live file core refused for good is tried again after refusedWait once its session ends,
// though it never changed.
func TestARefusedLiveFileThatEndsWaitsRefusedWait(t *testing.T) {
	logs(t)
	core := newCore()
	core.refuse = map[string]bool{"scratchpad/bad.txt": true}
	u := newUploader(core)
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	live := file(t, t.TempDir(), "scratchpad/bad.txt", "x", true, 0)
	_ = u.Pass(context.Background(), []discover.File{live})
	_ = u.Pass(context.Background(), []discover.File{live})
	if core.begins != 1 {
		t.Fatalf("an unchanged refused live file was sent %d times", core.begins)
	}
	ended := live
	ended.Live = false
	_ = u.Pass(context.Background(), []discover.File{ended})
	if core.begins != 2 {
		t.Fatalf("the file was not tried once its session ended: %d", core.begins)
	}
	_ = u.Pass(context.Background(), []discover.File{ended})
	if core.begins != 2 {
		t.Fatalf("a refused ended file was tried %d times at once", core.begins)
	}
	at = at.Add(refusedWait + time.Second)
	core.refuse = nil
	_ = u.Pass(context.Background(), []discover.File{ended})
	if core.begins != 3 || core.states["scratchpad/bad.txt"] == nil {
		t.Fatalf("not uploaded after refusedWait: begins %d", core.begins)
	}
}

// A 401, or a 403 that names no owner, is about the credential (a rotated token file): an
// unchanged file is tried again at the next pass, live or ended, with no refusedWait. The
// refusal is the pass's error, so Run waits before the next pass.
func TestACredentialRefusalIsTriedAtTheNextPass(t *testing.T) {
	logs(t)
	for _, p := range []*registry.ProblemError{
		{Status: 401, Reason: "no_credential"},
		{Status: 401, Reason: "signed_out"},
		{Status: 403},
		{Status: 403, Reason: "out_of_scope"},
		{Status: 403, Reason: "machine-of-another-proof"},
	} {
		for _, live := range []bool{true, false} {
			name := fmt.Sprintf("%d %s live=%v", p.Status, p.Reason, live)
			core := newCore()
			core.deny = p
			u := newUploader(core)
			at := time.Unix(1_800_000_000, 0)
			u.now = func() time.Time { return at }
			f := file(t, t.TempDir(), "scratchpad/a.txt", "a", live, time.Hour)
			err := u.Pass(context.Background(), []discover.File{f})
			if err == nil {
				t.Fatalf("%s: a credential refusal was not the pass's error", name)
			}
			core.deny = nil
			if err := u.Pass(context.Background(), []discover.File{f}); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			if core.states["scratchpad/a.txt"] == nil {
				t.Fatalf("%s: the unchanged file was not tried again at the next pass", name)
			}
		}
	}
}

// A lasting credential refusal (a revoked token) ends each pass at its first begin, though
// the pass has more ended files, and Run waits its backoff before the next pass.
func TestALastingCredentialRefusalSendsOneBeginAPass(t *testing.T) {
	logs(t)
	core := newCore()
	core.deny = &registry.ProblemError{Status: 401, Reason: "signed_out"}
	u := newUploader(core)
	var waits []time.Duration
	var ended []discover.File
	// Each scan comes in the wait after a pass, so each has a pass of its own.
	scans := make(chan discover.Result, 1)
	u.sleep = func(_ context.Context, d time.Duration) error {
		if waits = append(waits, d); len(waits) == 3 {
			close(scans)
		} else {
			scans <- discover.Result{Files: ended}
		}
		return nil
	}
	dir := t.TempDir()
	for _, name := range []string{"scratchpad/a.txt", "scratchpad/b.txt", "scratchpad/c.txt"} {
		ended = append(ended, file(t, dir, name, name, false, time.Hour))
	}
	scans <- discover.Result{Files: ended}
	u.Run(context.Background(), scans)
	if core.begins != 3 {
		t.Fatalf("three passes sent %d begins, not one each", core.begins)
	}
	want := []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second}
	if fmt.Sprint(waits) != fmt.Sprint(want) {
		t.Fatalf("the passes waited %v, not %v", waits, want)
	}
}

// A live file goes first in a pass, so a credential refusal of the live file ends the pass
// before any ended file's begin, and the next pass sends the live file again (#8967).
func TestALiveFilesCredentialRefusalStopsTheEndedFilesBegins(t *testing.T) {
	logs(t)
	core := newCore()
	core.deny = &registry.ProblemError{Status: 401, Reason: "signed_out"}
	u := newUploader(core)
	var waits []time.Duration
	u.sleep = func(_ context.Context, d time.Duration) error { waits = append(waits, d); return nil }
	dir := t.TempDir()
	var files []discover.File
	for _, name := range []string{"scratchpad/a.txt", "scratchpad/b.txt"} {
		files = append(files, file(t, dir, name, name, false, time.Hour))
	}
	files = append(files, file(t, dir, "scratchpad/live.txt", "live", true, 0))
	runOnce(u, files, files, files)
	if want := []string{"scratchpad/live.txt", "scratchpad/live.txt", "scratchpad/live.txt"}; fmt.Sprint(core.begun) != fmt.Sprint(want) {
		t.Fatalf("three passes began %v, not only the live file once each", core.begun)
	}
	want := []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second}
	if fmt.Sprint(waits) != fmt.Sprint(want) {
		t.Fatalf("the passes waited %v, not %v", waits, want)
	}
}

// A 403 that names the owner of the session or the machine refuses the file for good: an
// unchanged live file is not sent again.
func TestAnOwnerRefusalHoldsALiveFile(t *testing.T) {
	logs(t)
	for reason := range ownerRefusals {
		core := newCore()
		core.deny = &registry.ProblemError{Status: 403, Reason: reason}
		u := newUploader(core)
		f := file(t, t.TempDir(), "scratchpad/a.txt", "a", true, 0)
		if err := u.Pass(context.Background(), []discover.File{f}); err != nil {
			t.Fatalf("%s: a refused live file failed the pass: %v", reason, err)
		}
		core.deny = nil
		_ = u.Pass(context.Background(), []discover.File{f})
		if core.begins != 1 {
			t.Fatalf("%s: an unchanged refused live file was sent %d times", reason, core.begins)
		}
	}
}

// A transcript chunk core holds already, while core's state is behind it, becomes the last
// chunk, so the next rewrite check reads that chunk's bytes, not core's older one.
func TestARecordedChunkPastCoresStateIsTheLastChunk(t *testing.T) {
	first, second := "{\"a\":1}\n", "{\"b\":2}\n"
	older := registry.Chunk{Offset: 0, Size: int64(len(first)), SHA256: sum([]byte(first))}
	api := &recordedCore{fakeCore: newCore(), file: registry.FileState{SessionID: session, Path: "transcript.jsonl",
		Kind: "transcript", UploadedBytes: older.Size, LastChunk: &older}}
	u := New(api, "m", Options{ChunkMax: 16, Idle: time.Minute})
	u.sleep = noSleep
	f := discover.File{SessionID: session, Path: "transcript.jsonl", Transcript: true, Live: true}
	b := []byte(second)
	got, err := u.send(context.Background(), f, registry.Begin{Path: f.Path, Offset: older.Size,
		Size: int64(len(b)), SHA256: sum(b)}, b)
	if err != nil {
		t.Fatal(err)
	}
	want := registry.Chunk{Offset: older.Size, Size: int64(len(b)), SHA256: sum(b)}
	if got.UploadedBytes != 16 || got.LastChunk == nil || *got.LastChunk != want {
		t.Fatalf("state %+v, last chunk %+v; want %+v", got, got.LastChunk, want)
	}
	// Only the second line was rewritten: the check sees it.
	p := filepath.Join(t.TempDir(), "transcript.jsonl")
	if err := os.WriteFile(p, []byte(first+"{\"c\":3}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	if !u.rewritten(h, 16, stateOf(got)) {
		t.Fatal("a rewrite of the recorded chunk was not seen")
	}
}

// recordedCore answers every begin Recorded, with file as core's state.
type recordedCore struct {
	*fakeCore
	file registry.FileState
}

func (r *recordedCore) BeginUpload(context.Context, string, string, registry.Begin) (registry.Began, error) {
	c := r.file
	return registry.Began{Recorded: true, File: &c}, nil
}

// A file swapped for a symlink between the scan and the upload, or whose dir under its root
// was, is not read: the bytes it points at never go up.
func TestAFileSwappedForASymlinkIsNotSent(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	root, outside := t.TempDir(), t.TempDir()
	secret := filepath.Join(outside, "id_ed25519")
	if err := os.WriteFile(secret, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	f := file(t, root, "scratchpad/notes.txt", "mine", true, 0)
	f.Root = root
	if err := os.Remove(f.Abs); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, f.Abs); err != nil {
		t.Fatal(err)
	}
	_ = u.Pass(context.Background(), []discover.File{f})

	g := file(t, root, "tasks/b1.output", "mine", true, 0)
	g.Root = root
	if err := os.RemoveAll(filepath.Join(root, "tasks")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "b1.output"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "tasks")); err != nil {
		t.Fatal(err)
	}
	_ = u.Pass(context.Background(), []discover.File{g})
	if len(core.states) != 0 || core.puts != 0 {
		t.Fatalf("sent %v, %d puts", core.states, core.puts)
	}
}

// A paste core holds under one of the sessions that used it stays there: it is not sent
// again under the first of them (#9236).
func TestAPasteStaysUnderTheSessionCoreHoldsItUnder(t *testing.T) {
	core := newCore()
	dir := t.TempDir()
	p := file(t, dir, "paste-cache/6819649f3304dcea.txt", "pasted", false, time.Hour)
	held := core.state(p.Path, "file")
	digest := sum([]byte("pasted"))
	held.SessionID, held.FileSHA256, held.UploadedBytes = sessionB, &digest, p.Size
	p.Sessions = []string{session, sessionB}
	u := newUploader(core)
	if err := u.Pass(context.Background(), []discover.File{p}); err != nil {
		t.Fatal(err)
	}
	if core.begins != 0 {
		t.Fatalf("a paste core holds was sent again: %v", core.begun)
	}
	if _, ok := u.done[key(sessionB, p.Path)]; !ok {
		t.Fatalf("the paste is not done under the session core holds it under: %v", u.done)
	}
	// Core holds it under none of them: it goes up under the first.
	core = newCore()
	u = newUploader(core)
	if err := u.Pass(context.Background(), []discover.File{p}); err != nil {
		t.Fatal(err)
	}
	if _, ok := u.done[key(session, p.Path)]; !ok || core.begins != 1 {
		t.Fatalf("begins %d, done %v", core.begins, u.done)
	}
}

// What the uploader keeps of core's state of a file is the fields it reads and the digests
// as bytes, in one value: no second copy of the session id, path or kind its key holds
// (#9659: the map held 28 MB on a machine with a long history).
func TestTheUploadersStatesKeepLittlePerFile(t *testing.T) {
	core := newCore()
	const n = 5000
	digest := strings.Repeat("ab", 32)
	for i := range n {
		s := core.state(fmt.Sprintf("subagents/agent-%06d.jsonl", i), "transcript")
		s.UploadedBytes, s.Generation = 4096, 1
		s.LastChunk = &registry.Chunk{Offset: 2048, Size: 2048, SHA256: digest}
	}
	// The smallest of several measures: another goroutine of the test binary may allocate
	// while one runs, which only adds to it. A run whose heap did not grow measured nothing
	// and is skipped. Each read follows two collections: a sync.Pool's items (encoding/json's
	// encode buffer, one JSON of every state) outlive the first in its victim cache.
	retained := func(keep func() any) uint64 {
		least := uint64(math.MaxUint64)
		for range 5 {
			var before, after runtime.MemStats
			runtime.GC()
			runtime.GC()
			runtime.ReadMemStats(&before)
			kept := keep()
			runtime.GC()
			runtime.GC()
			runtime.ReadMemStats(&after)
			runtime.KeepAlive(kept)
			if after.HeapAlloc <= before.HeapAlloc {
				continue
			}
			least = min(least, (after.HeapAlloc-before.HeapAlloc)/n)
		}
		if least == math.MaxUint64 {
			t.Fatal("no run measured a heap increase")
		}
		return least
	}
	// The baseline is core's states as the registry client decodes them, by the same key.
	whole := retained(func() any {
		list, _, err := jsonCore{core}.Files(context.Background(), "m", "", 0, n)
		if err != nil {
			t.Fatal(err)
		}
		m := make(map[string]registry.FileState)
		for _, s := range list {
			m[key(s.SessionID, s.Path)] = s
		}
		return m
	})
	kept := retained(func() any {
		u := New(jsonCore{core}, "m", Options{})
		if err := u.load(context.Background()); err != nil {
			t.Fatal(err)
		}
		if len(u.states) != n {
			t.Fatalf("%d states", len(u.states))
		}
		return u
	})
	// A difference, not a ratio: the race detector adds the same bytes per file to both.
	// A second copy of a state's session id, path and kind, which this test guards
	// against, adds more than the 50 bytes of margin: their strings alone are 74 here.
	if kept+50 > whole {
		t.Fatalf("the uploader keeps %d bytes per file; core's decoded states take %d", kept, whole)
	}
}

// jsonCore answers Files as the registry client does, decoded from JSON, so each state's
// strings are its own.
type jsonCore struct{ *fakeCore }

func (c jsonCore) Files(ctx context.Context, m, session string, after int64, limit int) ([]registry.FileState, bool, error) {
	list, more, err := c.fakeCore.Files(ctx, m, session, after, limit)
	if err != nil {
		return nil, false, err
	}
	b, err := json.Marshal(list)
	if err != nil {
		return nil, false, err
	}
	var out []registry.FileState
	return out, more, json.Unmarshal(b, &out)
}
