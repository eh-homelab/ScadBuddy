package upload

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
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
	nextID  int64
	unknown bool // answer 404 unknown-session
}

func newCore() *fakeCore {
	return &fakeCore{states: map[string]*registry.FileState{}, chunks: map[string]map[[2]int64]registry.Chunk{},
		objects: map[string][]byte{}, pending: map[string]registry.Begin{}}
}

func (f *fakeCore) Files(_ context.Context, _ string, after int64, limit int) ([]registry.FileState, bool, error) {
	var out []registry.FileState
	for _, s := range f.states {
		if s.ID > after {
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

func (f *fakeCore) BeginUpload(_ context.Context, _, _ string, b registry.Begin) (registry.Began, error) {
	if f.unknown {
		return registry.Began{}, &registry.ProblemError{Status: 404, Reason: "unknown-session"}
	}
	s := f.state(b.Path, kindOf(b.Path))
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
	if f.fails > 0 {
		f.fails--
		return registry.FileState{}, &registry.ProblemError{Status: 503}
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
		Live: live, MediaType: "text/plain", Size: st.Size(), ModTime: st.ModTime()}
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
