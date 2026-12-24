package upload

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"net/http"
	"slices"
<<<<<<< HEAD
=======
	"sort"
>>>>>>> feat/dry-box-asks-old-spool
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// PushAPI is core's list of the sessions it asks the files of, because a person archived one
// (#11410) or refreshed it, whose files are not all sent, and fleetd's answer to each. An API
// without it asks for none.
type PushAPI interface {
	ArchivePushes(ctx context.Context, machineID string, after int64, limit int) ([]registry.Push, bool, error)
	AnswerPush(ctx context.Context, machineID string, id int64, files, unsent int) error
}

// askedEvery is how often the uploader reads the asked sessions again, and how long a backfill
// goes on before it looks for a new one.
const askedEvery = 10 * time.Second

// askedTurn is how long the asked sessions' files go ahead of the live ones in a pass: a person
// waits for the answer, and on a busy machine the live files alone take a minute.
const askedTurn = 30 * time.Second

// push is a session core asks the files of. Its files go before the live sessions' once a scan can
// count them (ready), for askedTurn a pass, and else right after them, with none of the backfill's
// limits.
type push struct {
	id int64
	// since is when the uploader first read it: a scan from before then says nothing of its
	// files (answerAsked).
	since time.Time
	// answered is whether files and unsent are what core was last told.
	answered      bool
	files, unsent int
}

// first is whether f goes ahead of the backfill and past its limits: a live session's file, one
// of a session core asks for, or one an ended session wrote lately.
func (u *Uploader) first(f discover.File) bool {
	return f.Live || u.askedFor(f) || f.ModTime.After(u.recent)
}

func (u *Uploader) askedFor(f discover.File) bool {
	if len(u.asked) == 0 {
		return false
	}
	if _, ok := u.asked[f.SessionID]; ok {
		return true
	}
	return slices.ContainsFunc(f.Sessions, func(id string) bool { _, ok := u.asked[id]; return ok })
}

// ready is whether f goes ahead of the live files: it is of a session that core asks for and that
// the last scan can answer for (answerAsked), and core has not refused it. A refused file waits for
// the live ones, or it would be tried ahead of them for as long as its session is asked for.
func (u *Uploader) ready(f discover.File) bool {
	if len(u.asked) == 0 {
		return false
	}
	if _, refused := u.refused[key(f.SessionID, f.Path)]; refused {
		return false
	}
	of := func(id string) bool { p := u.asked[id]; return p != nil && u.fullAt.After(p.since) }
	return of(f.SessionID) || slices.ContainsFunc(f.Sessions, of)
}

// waits is whether an asked session waits for a newer full scan than the pass's.
func (u *Uploader) waits() bool {
	for _, p := range u.asked {
		if !u.fullAt.After(p.since) {
			return true
		}
	}
	return false
}

// canAnswer is whether an asked session that waits is one a newer scan, which it keeps for the
// next pass, can answer for.
func (u *Uploader) canAnswer() bool {
	if !u.waits() {
		return false
	}
	u.peek()
	return u.ahead != nil && slices.ContainsFunc(slices.Collect(maps.Values(u.asked)), func(p *push) bool {
		return !u.fullAt.After(p.since) && u.ahead.FullAt.After(p.since)
	})
}

<<<<<<< HEAD
// rank orders the rest of a pass: the live sessions' files, the asked sessions', those an ended session wrote
// lately, then the backfill.
=======
// liveFile is whether f waits for a pass's turn of the live sessions' files (Options.LiveFilesTurn):
// any but a transcript, and but an asked session's.
func (u *Uploader) liveFile(f discover.File) bool { return f.Live && !f.Transcript && !u.askedFor(f) }

// liveOver is whether the pass's turn of the live sessions' files is over.
func (u *Uploader) liveOver() bool { return u.liveSpent >= u.o.LiveFilesTurn }

// rank orders the rest of a pass: the live sessions' transcripts, their files, the asked sessions'
// files, those an ended session wrote lately, then the backfill.
>>>>>>> feat/dry-box-asks-old-spool
func (u *Uploader) rank(f discover.File) int {
	switch {
	case f.Live && f.Transcript:
		return 0
	case f.Live:
		return 1
<<<<<<< HEAD
	case u.first(f):
		return 2
	}
	return 3
=======
	case u.askedFor(f):
		return 2
	case u.first(f):
		return 3
	}
	return 4
}

// order sorts files by rank. Within one the sessions take turns, a file each, so one with very many
// files holds no other back: a session's own transcript goes first, then its files as listed.
func (u *Uploader) order(files []discover.File) {
	type place struct {
		rank, turn int
	}
	type at struct {
		session string
		rank    int
	}
	taken := map[at]int{}
	places := make(map[string]place, len(files))
	for _, f := range files {
		p := place{rank: u.rank(f)}
		if f.Path != "transcript.jsonl" {
			a := at{f.SessionID, p.rank}
			taken[a]++
			p.turn = taken[a]
		}
		places[key(f.SessionID, f.Path)] = p
	}
	sort.SliceStable(files, func(i, j int) bool {
		a, b := places[key(files[i].SessionID, files[i].Path)], places[key(files[j].SessionID, files[j].Path)]
		if a.rank != b.rank {
			return a.rank < b.rank
		}
		return a.turn < b.turn
	})
>>>>>>> feat/dry-box-asks-old-spool
}

// readAsked reads the asked sessions when askedEvery has passed since the last read, and says
// whether one is new. A failed read keeps the last list and is logged when the one before it did
// not fail; a core that does not serve the route asks for none. What the uploader kept of a new
// one's files is dropped and core's states of them are read again, so each is compared with what core
// holds now: core may have lost or deleted what fleetd sent earlier.
func (u *Uploader) readAsked(ctx context.Context) bool {
	api, ok := u.api.(PushAPI)
	if !ok || !u.askedAt.IsZero() && u.now().Sub(u.askedAt) < askedEvery {
		return false
	}
	u.askedAt = u.now()
	asked := map[string]*push{}
	fresh := map[string]bool{}
	after := int64(0)
	for {
		list, more, err := api.ArchivePushes(ctx, u.machine, after, pageSize)
		if errors.Is(err, registry.ErrRouteMissing) {
			u.asked, u.askedFailed = nil, false
			return false
		}
		if err != nil {
			if ctx.Err() == nil && !u.askedFailed {
				u.askedFailed = true
				slog.Warn("fleetd: reading the sessions whose files core asks for failed; trying again", "err", err)
			}
			return false
		}
		for _, a := range list {
			after = max(after, a.ID)
			if p := u.asked[a.SessionID]; p != nil && p.id == a.ID {
				asked[a.SessionID] = p
				continue
			}
			asked[a.SessionID] = &push{id: a.ID, since: u.now()}
			delete(u.unknown, a.SessionID)
			fresh[a.SessionID] = true
		}
		if !more || len(list) == 0 {
			break
		}
	}
	u.asked, u.askedFailed = asked, false
	if len(fresh) == 0 {
		return false
	}
	// A paste that a new one shares may be in core under another session (holder): that file is
	// compared again too.
	shared := map[string]bool{}
	maps.Copy(u.stale, fresh)
	for _, f := range u.files {
		if !fresh[f.SessionID] && slices.ContainsFunc(f.Sessions, func(id string) bool { return fresh[id] }) {
			shared[key(f.SessionID, f.Path)] = true
			u.stale[f.SessionID] = true
		}
	}
	u.forget(func(k string) bool { return fresh[sessionOf(k)] || shared[k] })
	if err := u.reload(ctx); err != nil && ctx.Err() == nil {
		slog.Warn("fleetd: reading core's states of the files it asks for failed; trying again", "err", err)
	}
	if u.o.Rescan != nil {
		u.o.Rescan()
	}
	return true
}

// forget drops what the uploader keeps of the files whose keys are of these, so that each is read
// and compared with core's state again.
func (u *Uploader) forget(of func(key string) bool) {
	for k := range u.done {
		if of(k) {
			delete(u.done, k)
			u.dirty = true
		}
	}
	maps.DeleteFunc(u.states, func(k string, _ coreState) bool { return of(k) })
	maps.DeleteFunc(u.refused, func(k string, _ time.Time) bool { return of(k) })
	maps.DeleteFunc(u.refusedLive, func(k string, _ stamp) bool { return of(k) })
}

// answerAsked tells core, for each asked session, how many files it has here and how many of
// them are not in core, when that changed. The count waits for a full scan that began after the
// session was asked for: an older one can lack the files its last moments wrote, and list a file
// the pass has not compared with core since (readAsked forgets what it kept of them), which would
// count as unsent though core has it. It answers whether a push waits for that scan.
func (u *Uploader) answerAsked(ctx context.Context, files []discover.File) bool {
	api, ok := u.api.(PushAPI)
	if !ok || len(u.asked) == 0 {
		return false
	}
	waits := false
	type count struct{ files, unsent int }
	counts := map[string]count{}
	for _, f := range files {
		if f.Size == 0 {
			continue // nothing to send
		}
		unsent := 0
		if !u.inCore(f) {
			unsent = 1
		}
		of := f.Sessions
		if len(of) == 0 {
			of = []string{f.SessionID}
		}
		for _, id := range of {
			if _, ok := u.asked[id]; ok {
				c := counts[id]
				counts[id] = count{c.files + 1, c.unsent + unsent}
			}
		}
	}
	for id, p := range u.asked {
		if !u.fullAt.After(p.since) || u.stale[id] {
			waits = true
			continue
		}
		c := counts[id]
		c.files += u.unsendable[id]
		c.unsent += u.unsendable[id]
		if p.answered && p.files == c.files && p.unsent == c.unsent {
			continue
		}
		err := api.AnswerPush(ctx, u.machine, p.id, c.files, c.unsent)
		var problem *registry.ProblemError
		switch {
		case err == nil:
			p.answered, p.files, p.unsent = true, c.files, c.unsent
			slog.Info("fleetd: the files core asked for", "session", id, "files", c.files, "unsent", c.unsent)
			if c.unsent == 0 {
				delete(u.asked, id)
			}
		case errors.As(err, &problem) && problem.Status == http.StatusNotFound:
			delete(u.asked, id) // the mark was cleared, or the session was asked for again
		default:
			if ctx.Err() == nil {
				slog.Warn("fleetd: telling core about a session's files failed; trying again", "session", id, "err", err)
			}
			return waits
		}
	}
	return waits
}
