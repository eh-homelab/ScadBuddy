package upload

import (
	"context"
	"errors"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// State is where one file, or one session's files together, stand after a pass.
type State string

const (
	// Sent is all in core, as the scan saw it.
	Sent State = "sent"
	// Waiting is not known to be all in core yet.
	Waiting State = "waiting"
	// Refused is refused by core for good (a 4xx): it waits until it changes, or refusedWait
	// when its session has ended.
	Refused State = "refused"
	// Swept is deleted by core's retention and not sent again (swept.go).
	Swept State = "swept"
)

// States are every State.
var States = []State{Sent, Waiting, Refused, Swept}

// Standing counts what the last scan listed, by State: Files, and Sessions, of which one with
// files in several states counts once, as the first of Waiting, Refused, Swept and Sent.
type Standing struct {
	Files, Sessions map[State]int
}

// standing is the Standing of the live sessions' files and that of the ended ones'. A file with
// nothing to send (empty, or over the size core takes) counts nowhere.
func (u *Uploader) standing(files []discover.File) (live, ended Standing) {
	live, ended = newStanding(), newStanding()
	type session struct {
		live  bool
		state State
	}
	worst := map[string]session{}
	for _, f := range files {
		if f.Size == 0 || !f.Transcript && f.Size > discover.DefaultFileMax {
			continue
		}
		state := u.stateOf(f)
		if f.Live {
			live.Files[state]++
		} else {
			ended.Files[state]++
		}
		if s, ok := worst[f.SessionID]; !ok || weight[state] > weight[s.state] {
			worst[f.SessionID] = session{f.Live, state}
		}
	}
	for _, s := range worst {
		if s.live {
			live.Sessions[s.state]++
		} else {
			ended.Sessions[s.state]++
		}
	}
	return live, ended
}

func newStanding() Standing { return Standing{Files: map[State]int{}, Sessions: map[State]int{}} }

var weight = map[State]int{Sent: 0, Swept: 1, Refused: 2, Waiting: 3}

// inCore is whether all of f was in core at its stat in the scan, or since: done is the stat when
// it was sent, which can be newer than the scan's.
func (u *Uploader) inCore(f discover.File) bool {
	d, ok := u.done[key(f.SessionID, f.Path)]
	return ok && (d == stamp{size: f.Size, mtime: f.ModTime, ino: f.Ino} || d.mtime.After(f.ModTime))
}

func (u *Uploader) stateOf(f discover.File) State {
	k := key(f.SessionID, f.Path)
	if !f.Live && !u.askedFor(f) && u.swept[f.SessionID] {
		return Swept
	}
	if u.inCore(f) {
		return Sent
	}
	if _, ok := u.refusedLive[k]; ok && f.Live {
		return Refused
	}
	if _, ok := u.refused[k]; ok && !f.Live {
		return Refused
	}
	return Waiting
}

// wrote tells Options.Wrote of one upload's end. An answer that only moves the uploader's view of
// core (uploads-off, unknown-session, or core's state moved) and a shutdown are no failures.
func (u *Uploader) wrote(ctx context.Context, f discover.File, bytes int64, err error) {
	if u.o.Wrote == nil || err != nil && ctx.Err() != nil {
		return
	}
	var p *registry.ProblemError
	if errors.As(err, &p) {
		switch p.Reason {
		case "uploads-off", "unknown-session", "offset-mismatch", "chunk-differs":
			return
		}
	}
	u.o.Wrote(f.Live, bytes, err == nil)
}
