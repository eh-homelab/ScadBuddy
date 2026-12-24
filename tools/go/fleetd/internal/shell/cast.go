// Package shell is a machine's recorded shell (#11495, spec 2026-12-23-fleet-machine-shell-design):
// the program `fleetd shell` that a tmux pane runs in place of the person's shell. It runs the
// shell, or the one command the person gave, in a PTY of its own, copies the bytes both ways as
// `asciinema rec` does, and streams a recording of them to core in asciinema's own format
// (asciicast v3, https://docs.asciinema.org/manual/asciicast/v3/). Nothing of the recording is
// written to the machine's disk: what core has not taken yet waits in memory, up to bufferMax.
//
// It is a process of its own, not a part of `fleetd run`, which replaces itself with each release:
// a recorder in it would lose the output of that moment, and so would tmux's pipe-pane.
package shell

import (
	"encoding/json"
	"fmt"
	"strconv"
	"sync"
	"time"
	"unicode/utf8"
)

// The event codes of asciicast v3 that a recording uses.
const (
	codeOutput = "o"
	codeInput  = "i"
	codeResize = "r"
	codeMarker = "m"
	codeExit   = "x"
)

// bufferMax is the most bytes of a recording that wait in memory for core. Past it the newest
// output is left out of the recording; the shell itself never waits.
const bufferMax = 16 << 20

// cast is a recording as it is written: whole lines of asciicast v3 that core has not taken yet.
type cast struct {
	mu  sync.Mutex
	now func() time.Time
	max int

	start time.Time
	// lastMS is when the last event was, in whole milliseconds since start. Each interval is the
	// difference of two of these, so the rounding never adds up over a long recording.
	lastMS int64

	// base is the offset in the recording of the first byte of pending.
	base    int64
	pending []byte
	// oldest is when the first byte of pending was written.
	oldest time.Time
	// flying is how much of pending chunk gave last and core has not answered for.
	flying int
	// missing counts the bytes of output left out of the recording so far. gap is set while
	// output is being left out: from a full buffer until resume.
	missing    int64
	missingNow int64
	gap        bool
	// closed is set by finish and giveUp: later events are dropped.
	closed bool
	// tails are the start of a UTF-8 rune that a read of each code cut in two.
	tails map[string][]byte
	// more is signalled when pending grows.
	more chan struct{}
}

// castHeader is asciicast v3's first line.
type castHeader struct {
	Version   int               `json:"version"`
	Term      castTerm          `json:"term"`
	Timestamp int64             `json:"timestamp"`
	Command   string            `json:"command,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
}

type castTerm struct {
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
	Type string `json:"type,omitempty"`
}

func newCast(now func() time.Time, limit int, h castHeader) *cast {
	c := &cast{now: now, max: limit, start: now(), tails: map[string][]byte{}, more: make(chan struct{}, 1)}
	h.Version, h.Timestamp = 3, c.start.Unix()
	line, _ := json.Marshal(h)
	c.put(append(line, '\n'))
	return c
}

// put adds a line to pending. The caller holds mu, or is newCast.
func (c *cast) put(line []byte) {
	if len(c.pending) == 0 {
		c.oldest = c.now()
	}
	c.pending = append(c.pending, line...)
	select {
	case c.more <- struct{}{}:
	default:
	}
}

// line is an event at now. The caller holds mu.
func (c *cast) line(code, data string) []byte {
	ms := max(c.now().Sub(c.start).Milliseconds(), c.lastMS)
	delta := ms - c.lastMS
	c.lastMS = ms
	text, _ := json.Marshal(data)
	return fmt.Appendf(nil, "[%d.%03d, %q, %s]\n", delta/1000, delta%1000, code, text)
}

// add records data under code (output or input). While the buffer is full it is left out, and output
// is counted as missing.
func (c *cast) add(code string, data []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || len(data) == 0 {
		return
	}
	whole := data
	if tail := c.tails[code]; len(tail) > 0 {
		whole = append(append([]byte{}, tail...), data...)
	}
	cut := cutRune(whole)
	c.tails[code] = append([]byte{}, whole[cut:]...)
	whole = whole[:cut]
	if len(whole) == 0 {
		return
	}
	if !c.gap {
		line := c.line(code, string(whole))
		if len(c.pending)+len(line) <= c.max {
			c.put(line)
			return
		}
		c.gap = true
	}
	if code == codeOutput {
		c.missing += int64(len(whole))
		c.missingNow += int64(len(whole))
	}
}

// event records a resize, a marker or the exit. It passes a full buffer: these are few and small.
func (c *cast) event(code, data string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.closed {
		c.put(c.line(code, data))
	}
}

// resize records the terminal's new size.
func (c *cast) resize(cols, rows int) {
	c.event(codeResize, strconv.Itoa(cols)+"x"+strconv.Itoa(rows))
}

// resume ends a gap once everything before it has left the buffer: a marker says how much is
// missing, and screen, the terminal as it is now, makes the playback right again from here.
// screen runs with the lock held, so no output is recorded between it and what follows.
func (c *cast) resume(screen func() []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.gap || c.closed || len(c.pending) > 0 {
		return
	}
	c.put(c.line(codeMarker, fmt.Sprintf("%d bytes are missing here: ScadBuddy could not be reached", c.missingNow)))
	if s := screen(); len(s) > 0 {
		c.put(c.line(codeOutput, string(s)))
	}
	c.gap, c.missingNow = false, 0
	clear(c.tails)
}

// finish records the exit status as the last event.
func (c *cast) finish(code int) {
	c.event(codeExit, strconv.Itoa(code))
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
}

// giveUp drops what waits and records nothing more: core refused the recording for good.
func (c *cast) giveUp() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed, c.pending, c.flying = true, nil, 0
}

// chunk is the next lines for core, at most most bytes unless the first line alone is longer, with
// their offset. It answers the same lines until taken is called: a send that failed may have
// reached core, which refuses other bytes at an offset it holds.
func (c *cast) chunk(most int) (text []byte, offset, missing int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.flying == 0 {
		c.flying = lines(c.pending, most)
	}
	return append([]byte{}, c.pending[:c.flying]...), c.base, c.missing
}

// taken drops the lines chunk gave: core holds them.
func (c *cast) taken() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.base += int64(c.flying)
	c.pending = append([]byte{}, c.pending[c.flying:]...)
	c.flying = 0
	c.oldest = c.now()
}

// waiting is how many bytes wait, since when the oldest does, and whether output is being left out.
func (c *cast) waiting() (n int, since time.Time, gap bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.pending), c.oldest, c.gap
}

// lines is the length of the whole lines at the start of b within most bytes, or of the first
// line when that is longer.
func lines(b []byte, most int) int {
	if len(b) <= most {
		return len(b)
	}
	for i := most - 1; i >= 0; i-- {
		if b[i] == '\n' {
			return i + 1
		}
	}
	for i := most; i < len(b); i++ {
		if b[i] == '\n' {
			return i + 1
		}
	}
	return len(b)
}

// cutRune is where b ends once a rune that is not whole yet is left off its end.
func cutRune(b []byte) int {
	for i := len(b) - 1; i >= 0 && i > len(b)-utf8.UTFMax; i-- {
		if utf8.RuneStart(b[i]) {
			if !utf8.FullRune(b[i:]) {
				return i
			}
			return len(b)
		}
	}
	return len(b)
}
