package shell

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/creack/pty"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// wait bounds every wait for an event in these tests. It is a failure deadline, never a delay.
const wait = 10 * time.Second

// fakeCore keeps a recording by core's rules: an offset it holds already is the same bytes again.
type fakeCore struct {
	mu   sync.Mutex
	spec Spec
	size Size
	text string
	last Chunk
	end  *End
	// down answers each send with this error, when set.
	down   error
	stop   bool
	starts int
	news   chan struct{}
}

func newFakeCore(spec Spec) *fakeCore { return &fakeCore{spec: spec, news: make(chan struct{}, 1024)} }

func (f *fakeCore) Start(_ context.Context, size Size) (Spec, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.starts++
	if f.starts > 1 {
		return Spec{}, &registry.ProblemError{Status: 409, Reason: "shell-started"}
	}
	f.size = size
	return f.spec, nil
}

func (f *fakeCore) Record(_ context.Context, c Chunk) (Ack, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	defer func() {
		select {
		case f.news <- struct{}{}:
		default:
		}
	}()
	if f.down != nil {
		return Ack{}, f.down
	}
	at := int(c.Offset)
	switch {
	case at == len(f.text):
		f.text += c.Text
	case at < len(f.text) && f.text[at:] == c.Text:
	default:
		return Ack{}, &registry.ProblemError{Status: 409, Reason: "shell-offset"}
	}
	f.last = c
	if c.End != nil {
		f.end = c.End
	}
	return Ack{Bytes: int64(len(f.text)), Stop: f.stop}, nil
}

func (f *fakeCore) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

// until waits until core's copy passes ok, and answers it.
func (f *fakeCore) until(t *testing.T, what string, ok func(events []event) bool) []event {
	t.Helper()
	deadline := time.After(wait)
	for {
		f.mu.Lock()
		text := f.text
		f.mu.Unlock()
		if text != "" {
			if _, events := parse(t, text); ok(events) {
				return events
			}
		}
		select {
		case <-f.news:
		case <-deadline:
			t.Fatalf("%s: never; the recording is %q", what, text)
		}
	}
}

type event struct {
	after      float64
	code, data string
}

// parse reads a recording as asciicast v3.
func parse(t *testing.T, text string) (castHeader, []event) {
	t.Helper()
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	var head castHeader
	if err := json.Unmarshal([]byte(lines[0]), &head); err != nil || head.Version != 3 {
		t.Fatalf("not a v3 header: %v %q", err, lines[0])
	}
	var events []event
	for _, l := range lines[1:] {
		var raw [3]json.RawMessage
		var e event
		if err := errors.Join(json.Unmarshal([]byte(l), &raw), json.Unmarshal(raw[0], &e.after),
			json.Unmarshal(raw[1], &e.code), json.Unmarshal(raw[2], &e.data)); err != nil {
			t.Fatalf("not an event: %v %q", err, l)
		}
		events = append(events, e)
	}
	return head, events
}

// prompted says whether the shell wrote its prompt ("# " for root, "$ " for others).
func prompted(events []event) bool {
	out := joined(events, codeOutput)
	return strings.HasSuffix(out, "# ") || strings.HasSuffix(out, "$ ")
}

func joined(events []event, code string) string {
	var b strings.Builder
	for _, e := range events {
		if e.code == code {
			b.WriteString(e.data)
		}
	}
	return b.String()
}

// running is a shell on a terminal the test types into.
type running struct {
	person *os.File
	code   chan int
}

func run(t *testing.T, core Core) *running {
	t.Helper()
	person, pane, err := pty.Open()
	if err != nil {
		t.Fatal(err)
	}
	if err := pty.Setsize(person, &pty.Winsize{Cols: 100, Rows: 40}); err != nil {
		t.Fatal(err)
	}
	r := &running{person: person, code: make(chan int, 1)}
	// What the pane shows is read, or a full terminal would hold the shell.
	go func() {
		buf := make([]byte, 4096)
		for {
			if _, err := person.Read(buf); err != nil {
				return
			}
		}
	}()
	go func() {
		code, err := Run(context.Background(), Options{Core: core, In: pane, Out: pane,
			Env: []string{"SHELL=/bin/sh", "TERM=xterm-256color", "PATH=" + os.Getenv("PATH"), "FLEETD_TOKEN_FILE=/x"}})
		if err != nil {
			t.Errorf("Run: %v", err)
		}
		r.code <- code
	}()
	t.Cleanup(func() { _ = person.Close(); _ = pane.Close() })
	return r
}

func (r *running) ended(t *testing.T) int {
	t.Helper()
	select {
	case code := <-r.code:
		return code
	case <-time.After(wait):
		t.Fatal("the shell did not end")
	}
	return 0
}

func TestACommandIsRecordedWithItsExitStatus(t *testing.T) {
	core := newFakeCore(Spec{Command: `printf 'h\303\251llo\n'; echo "[$FLEETD_TOKEN_FILE]"; exit 3`})
	if code := run(t, core).ended(t); code != 3 {
		t.Errorf("exit %d, want 3", code)
	}
	head, events := parse(t, core.text)
	if head.Term.Cols != 100 || head.Term.Rows != 40 || head.Term.Type != "xterm-256color" || head.Env["SHELL"] != "/bin/sh" {
		t.Errorf("header %+v", head)
	}
	if core.size != (Size{100, 40}) {
		t.Errorf("start took the size %+v", core.size)
	}
	if out := joined(events, "o"); out != "héllo\r\n[]\r\n" {
		t.Errorf("output %q", out)
	}
	if last := events[len(events)-1]; last.code != "x" || last.data != "3" {
		t.Errorf("the last event is %+v, want the exit", last)
	}
	if core.end == nil || *core.end != (End{3, "exited"}) {
		t.Errorf("end %+v", core.end)
	}
}

func TestInputIsRecordedOnlyWhenAskedFor(t *testing.T) {
	for _, input := range []bool{false, true} {
		t.Run(fmt.Sprint(input), func(t *testing.T) {
			core := newFakeCore(Spec{RecordInput: input})
			r := run(t, core)
			core.until(t, "a prompt", func(e []event) bool { return prompted(e) })
			// An echo that is off, as a password prompt: the output never shows what is typed.
			if _, err := r.person.WriteString("stty -echo; echo quiet; read x; stty echo\r"); err != nil {
				t.Fatal(err)
			}
			core.until(t, "the quiet prompt", func(e []event) bool { return strings.Contains(joined(e, "o"), "\r\nquiet\r\n") })
			_, _ = r.person.WriteString("hunter2\r")
			_, _ = r.person.WriteString("exit 0\r")
			r.ended(t)
			_, events := parse(t, core.text)
			if strings.Contains(joined(events, "o"), "hunter2") {
				t.Errorf("the output shows what a quiet prompt hides: %q", joined(events, "o"))
			}
			typed := joined(events, "i")
			if input && !strings.Contains(typed, "hunter2\r") || !input && typed != "" {
				t.Errorf("record_input %v kept %q", input, typed)
			}
		})
	}
}

func TestAResizeReachesTheShellAndTheRecording(t *testing.T) {
	core := newFakeCore(Spec{})
	r := run(t, core)
	core.until(t, "a prompt", func(e []event) bool { return prompted(e) })
	if err := pty.Setsize(r.person, &pty.Winsize{Cols: 61, Rows: 17}); err != nil {
		t.Fatal(err)
	}
	// The test's terminal is not this process's own, so the kernel signals nobody.
	self, _ := os.FindProcess(os.Getpid())
	if err := self.Signal(winch); err != nil {
		t.Fatal(err)
	}
	core.until(t, "the resize", func(e []event) bool { return joined(e, "r") == "61x17" })
	_, _ = r.person.WriteString("stty size; exit\r")
	r.ended(t)
	if _, events := parse(t, core.text); !strings.Contains(joined(events, "o"), "17 61") {
		t.Errorf("the shell has another size: %q", joined(events, "o"))
	}
}

func TestAStopEndsTheShell(t *testing.T) {
	core := newFakeCore(Spec{Command: "echo up; sleep 1000"})
	r := run(t, core)
	core.until(t, "the output", func(e []event) bool { return strings.Contains(joined(e, "o"), "up") })
	core.set(func() { core.stop = true })
	_, _ = r.person.WriteString("x")
	r.ended(t)
	if core.end == nil || core.end.Reason != "stopped" {
		t.Errorf("end %+v, want stopped", core.end)
	}
}

func TestAProgramLeftInTheBackgroundDoesNotHoldTheEnd(t *testing.T) {
	core := newFakeCore(Spec{Command: "trap '' HUP; sleep 30 & echo done"})
	began := time.Now()
	run(t, core).ended(t)
	if took := time.Since(began); took > 10*time.Second {
		t.Errorf("the end took %s", took)
	}
	if core.end == nil || core.end.ExitCode != 0 {
		t.Errorf("end %+v", core.end)
	}
}

func TestAShellCoreRefusesDoesNotRun(t *testing.T) {
	core := newFakeCore(Spec{Command: "echo no"})
	core.starts = 1
	_, pane, err := pty.Open()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Run(context.Background(), Options{Core: core, In: pane, Out: pane}); err == nil {
		t.Error("it ran")
	}
	if core.text != "" {
		t.Errorf("recorded %q", core.text)
	}
}

// fakeClock moves only when the test says so.
type fakeClock struct {
	mu     sync.Mutex
	at     time.Time
	timers map[chan time.Time]time.Time
}

func newFakeClock() *fakeClock {
	return &fakeClock{at: time.Unix(1_800_000_000, 0), timers: map[chan time.Time]time.Time{}}
}

func (k *fakeClock) now() time.Time {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.at
}

func (k *fakeClock) after(d time.Duration) <-chan time.Time {
	k.mu.Lock()
	defer k.mu.Unlock()
	c := make(chan time.Time, 1)
	k.timers[c] = k.at.Add(d)
	return c
}

func (k *fakeClock) move(d time.Duration) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.at = k.at.Add(d)
	for c, at := range k.timers {
		if !at.After(k.at) {
			c <- k.at
			delete(k.timers, c)
		}
	}
}

// sending is a recording with its sender on a fake clock.
type sending struct {
	*fakeClock
	core  *fakeCore
	c     *cast
	ended chan End
	done  chan struct{}
	// refused counts the asks to end the shell because core takes its recording no more.
	refused atomic.Int32
}

func newSending(t *testing.T, limit int) *sending {
	t.Helper()
	k := newFakeClock()
	s := &sending{fakeClock: k, core: newFakeCore(Spec{}), ended: make(chan End, 1), done: make(chan struct{})}
	s.c = newCast(k.now, limit, castHeader{Term: castTerm{Cols: 80, Rows: 24}})
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		defer close(s.done)
		send(ctx, s.core, s.c, clock{k.now, k.after}, s.ended, func() {}, func() { s.refused.Add(1) }, func() []byte { return []byte("\x1bcSCREEN") })
	}()
	t.Cleanup(func() { cancel(); <-s.done })
	return s
}

// tick moves the clock until core's copy passes ok.
func (s *sending) tick(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(wait)
	for {
		s.core.mu.Lock()
		pass := ok()
		s.core.mu.Unlock()
		if pass {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: never; the recording is %q", what, s.core.text)
		}
		s.move(time.Second)
		time.Sleep(time.Millisecond)
	}
}

func TestCoreAwayForAWhileLosesNothing(t *testing.T) {
	s := newSending(t, bufferMax)
	s.c.add(codeOutput, []byte("before "))
	s.tick(t, "the first part", func() bool { return strings.Contains(s.core.text, "before") })
	s.core.set(func() { s.core.down = errors.New("no route") })
	for i := range 50 {
		s.c.add(codeOutput, fmt.Appendf(nil, "%d,", i))
		s.move(time.Second)
	}
	s.core.set(func() { s.core.down = nil })
	s.tick(t, "the rest", func() bool { return strings.Contains(s.core.text, "49,") })
	_, events := parse(t, s.core.text)
	want := "before "
	for i := range 50 {
		want += fmt.Sprintf("%d,", i)
	}
	if got := joined(events, "o"); got != want {
		t.Errorf("recorded %q", got)
	}
	if total := sum(events); total < 49 || total > 60 {
		t.Errorf("the events span %.3f s, want the 50 s they took", total)
	}
	if s.core.last.Missing != 0 {
		t.Errorf("missing %d", s.core.last.Missing)
	}
}

func sum(events []event) (total float64) {
	for _, e := range events {
		total += e.after
	}
	return total
}

func TestCoreAwayTooLongLeavesAMarkedGapAndTheScreen(t *testing.T) {
	s := newSending(t, 4<<10)
	s.tick(t, "the header", func() bool { return s.core.text != "" })
	s.core.set(func() { s.core.down = errors.New("no route") })
	line := strings.Repeat("y", 100)
	for range 100 {
		s.c.add(codeOutput, []byte(line))
	}
	// What is typed meanwhile is left out too, and is no missing output.
	s.c.add(codeInput, []byte("typed"))
	if n, _, gap := s.c.waiting(); n > 4<<10 || !gap {
		t.Fatalf("%d bytes wait, gap %v", n, gap)
	}
	s.core.set(func() { s.core.down = nil })
	s.tick(t, "the marker", func() bool { return strings.Contains(s.core.text, "SCREEN") })
	s.c.add(codeOutput, []byte("after"))
	s.tick(t, "what follows", func() bool { return strings.Contains(s.core.text, "after") })
	_, events := parse(t, s.core.text)
	kept := strings.Count(joined(events, "o"), "y")
	missing := s.core.last.Missing
	if kept == 0 || int64(kept)+missing != 100*100 {
		t.Errorf("%d bytes kept and %d missing, want 10000 together", kept, missing)
	}
	if want := fmt.Sprintf("%d bytes are missing here", missing); !strings.Contains(joined(events, "m"), want) {
		t.Errorf("marker %q, want %q", joined(events, "m"), want)
	}
	if out := joined(events, "o"); !strings.HasSuffix(out, "\x1bcSCREENafter") {
		t.Errorf("the output ends %q", out[max(0, len(out)-40):])
	}
}

func TestASendAnsweredLateIsStoredOnce(t *testing.T) {
	s := newSending(t, bufferMax)
	s.tick(t, "the header", func() bool { return s.core.text != "" })
	s.c.add(codeOutput, []byte("one"))
	// Core stores the part, and its answer is lost.
	text, offset, _ := s.c.chunk(chunkMax)
	s.core.set(func() { s.core.text += string(text) })
	s.c.add(codeOutput, []byte("two"))
	s.tick(t, "both", func() bool { return strings.Contains(s.core.text, "two") })
	if strings.Count(s.core.text, "one") != 1 || offset == 0 {
		t.Errorf("recorded %q", s.core.text)
	}
}

func TestTheEndIsSentWithTheRestAndNotForever(t *testing.T) {
	s := newSending(t, bufferMax)
	s.c.add(codeOutput, []byte("bye"))
	s.c.finish(0)
	s.ended <- End{0, "exited"}
	s.tick(t, "the end", func() bool { return s.core.end != nil })
	<-s.done

	s = newSending(t, bufferMax)
	s.core.set(func() { s.core.down = errors.New("no route") })
	s.c.finish(0)
	s.ended <- End{0, "exited"}
	deadline := time.Now().Add(wait)
	for {
		select {
		case <-s.done:
			return
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("the sender never gave up")
		}
		s.move(time.Second)
		time.Sleep(time.Millisecond)
	}
}

func TestARefusalForGoodAsksForTheShellsEnd(t *testing.T) {
	s := newSending(t, bufferMax)
	s.core.set(func() { s.core.down = &registry.ProblemError{Status: 404, Reason: "unknown-shell"} })
	deadline := time.Now().Add(wait)
	for stopped := false; !stopped; {
		select {
		case <-s.done:
			stopped = true
		default:
			if time.Now().After(deadline) {
				t.Fatal("the sender went on")
			}
			s.move(time.Second)
			time.Sleep(time.Millisecond)
		}
	}
	s.c.add(codeOutput, []byte("more"))
	if n, _, _ := s.c.waiting(); n != 0 {
		t.Errorf("%d bytes wait for a core that refused them", n)
	}
	if n := s.refused.Load(); n != 1 {
		t.Errorf("asked %d times for the shell's end, want 1", n)
	}
}

// A shell whose recording core takes no more, as one deleted while the machine slept, could be
// neither read nor stopped: it ends.
func TestAShellWhoseRecordingIsRefusedEnds(t *testing.T) {
	core := newFakeCore(Spec{Command: "echo up; sleep 1000"})
	r := run(t, core)
	core.until(t, "the output", func(e []event) bool { return strings.Contains(joined(e, "o"), "up") })
	core.set(func() { core.down = &registry.ProblemError{Status: 404, Reason: "unknown-shell"} })
	_, _ = r.person.WriteString("x")
	r.ended(t)
}

func TestARuneCutByAReadIsWhole(t *testing.T) {
	c := newCast(time.Now, bufferMax, castHeader{})
	for _, b := range []byte("a€😀\xffz") {
		c.add(codeOutput, []byte{b})
	}
	if _, events := parse(t, string(c.pending)); joined(events, "o") != "a€😀\uFFFDz" {
		t.Errorf("recorded %q", joined(events, "o"))
	}
}
