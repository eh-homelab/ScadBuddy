package shell

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

const (
	// chunkMax is the most bytes of a recording one request carries, unless one event is longer.
	// Core takes up to its shellTextMax (tools/go/core/internal/fleet/shell_record.go), which one
	// read of the PTY (readSize) never passes however it is escaped.
	chunkMax = 256 << 10
	// flushAfter is how long the first new byte waits for more before it is sent.
	flushAfter = time.Second
	// beatEvery is how often a quiet recording is sent anyway: core then knows the shell runs, and
	// the answer says whether a person stopped it.
	beatEvery = 15 * time.Second
	// retryMin and retryMax bound the wait after a send that failed.
	retryMin = time.Second
	retryMax = 30 * time.Second
	// endFor is how long the rest of a recording is tried after the process ended.
	endFor = 2 * time.Minute
)

// Spec is what the person asked for, which core answers once, to start.
type Spec struct {
	// Command is what to run; empty is the person's own login shell.
	Command string `json:"command"`
	// RecordInput records what is typed too.
	RecordInput bool `json:"record_input"`
}

// Size is a terminal's size.
type Size struct {
	Cols int `json:"cols"`
	Rows int `json:"rows"`
}

// End is how the shell ended. Reason is exited, stopped (a person's stop) or closed (tmux or the
// machine ended it).
type End struct {
	ExitCode int    `json:"exit_code"`
	Reason   string `json:"reason"`
}

// Chunk is a part of the recording: whole lines at Offset. Text is empty in a beat.
type Chunk struct {
	Offset  int64  `json:"offset"`
	Text    string `json:"text"`
	Missing int64  `json:"missing"`
	End     *End   `json:"end,omitempty"`
}

// Ack is core's answer to a Chunk: Stop says that a person asked for the shell to end.
type Ack struct {
	Bytes int64 `json:"bytes"`
	Stop  bool  `json:"stop"`
}

// Core is core's routes for one shell.
type Core interface {
	// Start takes the shell, once: a second call is refused.
	Start(ctx context.Context, size Size) (Spec, error)
	Record(ctx context.Context, c Chunk) (Ack, error)
}

// HTTPCore is Core over core's fleet-rotator routes.
type HTTPCore struct {
	Client             *registry.Client
	MachineID, ShellID string
}

func (c *HTTPCore) route(what string) string {
	return "/machines/" + url.PathEscape(c.MachineID) + "/shells/" + url.PathEscape(c.ShellID) + "/" + what
}

// Start takes the shell.
func (c *HTTPCore) Start(ctx context.Context, size Size) (Spec, error) {
	var out Spec
	err := c.Client.Call(ctx, http.MethodPost, c.route("start"), size, &out)
	return out, err
}

// Record sends a part of the recording.
func (c *HTTPCore) Record(ctx context.Context, chunk Chunk) (Ack, error) {
	var out Ack
	err := c.Client.Call(ctx, http.MethodPost, c.route("recording"), chunk, &out)
	return out, err
}

// forGood says whether err is core's refusal that a later try cannot change: the shell is gone, or
// core holds other bytes at that offset. A credential refused, a limit and a fault are tried again.
func forGood(err error) bool {
	var p *registry.ProblemError
	if !errors.As(err, &p) {
		return false
	}
	switch p.Status {
	case http.StatusConflict, http.StatusGone, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		return true
	case http.StatusNotFound:
		return p.Reason == "unknown-shell"
	}
	return false
}

// clock is the time a sender reads and waits on; a test gives a fake one.
type clock struct {
	now   func() time.Time
	after func(time.Duration) <-chan time.Time
}

// send streams the recording to core until ended gives how the shell ended and core has the rest,
// or endFor has passed since, or core refuses it for good. stop is called once core says that a
// person stopped the shell. refused is called when core refuses the recording of a shell that still
// runs: nobody could read or stop it from then on, so the caller ends it. screen is the terminal as it is now (cast.resume).
func send(ctx context.Context, core Core, c *cast, clk clock, ended <-chan End, stop, refused func(), screen func() []byte) {
	var (
		end      *End
		deadline <-chan time.Time
		wait     = time.Duration(0)
		retry    = retryMin
		beat     = clk.now()
	)
	for {
		if wait > 0 {
			select {
			case <-ctx.Done():
				return
			case <-deadline:
				return
			case e := <-ended:
				end, ended = &e, nil
				deadline, wait = clk.after(endFor), 0
				continue
			case <-clk.after(wait):
			}
		}
		n, since, gap := c.waiting()
		if end == nil && n < chunkMax {
			due := beat.Add(beatEvery)
			if n > 0 {
				due = since.Add(flushAfter)
			}
			if left := due.Sub(clk.now()); left > 0 {
				select {
				case <-ctx.Done():
					return
				case e := <-ended:
					end, ended = &e, nil
					deadline = clk.after(endFor)
				case <-c.more:
				case <-clk.after(left):
				}
				wait = 0
				continue
			}
		}
		text, offset, missing := c.chunk(chunkMax)
		chunk := Chunk{Offset: offset, Text: string(text), Missing: missing}
		if len(text) == n {
			// The last part, once the process ended: nothing is added after finish.
			chunk.End = end
		}
		ack, err := core.Record(ctx, chunk)
		switch {
		case err == nil:
		case forGood(err):
			c.giveUp()
			if end == nil {
				refused()
			}
			return
		default:
			wait, retry = retry, min(retry*2, retryMax)
			continue
		}
		beat, wait, retry = clk.now(), 0, retryMin
		c.taken()
		if chunk.End != nil {
			return
		}
		if gap && len(text) == n {
			c.resume(screen)
		}
		if ack.Stop {
			stop()
		}
	}
}
