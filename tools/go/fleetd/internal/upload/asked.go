package upload

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// PushAPI is core's list of the archived sessions whose files are not all sent, and fleetd's
// answer to each (#11410). An API without it asks for none.
type PushAPI interface {
	ArchivePushes(ctx context.Context, machineID string, after int64, limit int) ([]registry.Push, bool, error)
	AnswerPush(ctx context.Context, machineID string, id int64, files, unsent int) error
}

// askedEvery is how often the uploader reads the asked sessions again, and how long a backfill
// goes on before it looks for a new one.
const askedEvery = 10 * time.Second

// push is an archived session core asks the files of. Its files go right after the live
// sessions', with none of the backfill's limits.
type push struct {
	id int64
	// since is when the uploader first read it: a scan from before then may lack the
	// session's last files, so it does not show that every file is sent.
	since time.Time
	// answered is whether files and unsent are what core was last told.
	answered      bool
	files, unsent int
}

// first is whether f goes ahead of the backfill and past its limits: a live session's file, or
// one of a session core asks for.
func (u *Uploader) first(f discover.File) bool { return f.Live || u.askedFor(f) }

func (u *Uploader) askedFor(f discover.File) bool {
	if len(u.asked) == 0 {
		return false
	}
	if _, ok := u.asked[f.SessionID]; ok {
		return true
	}
	return slices.ContainsFunc(f.Sessions, func(id string) bool { _, ok := u.asked[id]; return ok })
}

// rank orders a pass: the live sessions' files, the asked sessions', then the backfill.
func (u *Uploader) rank(f discover.File) int {
	switch {
	case f.Live:
		return 0
	case u.askedFor(f):
		return 1
	}
	return 2
}

// readAsked reads the asked sessions when askedEvery has passed since the last read, and says
// whether one is new. A failed read keeps the last list and is logged when the one before it did
// not fail; a core that does not serve the route asks for none.
func (u *Uploader) readAsked(ctx context.Context) bool {
	api, ok := u.api.(PushAPI)
	if !ok || !u.askedAt.IsZero() && u.now().Sub(u.askedAt) < askedEvery {
		return false
	}
	u.askedAt = u.now()
	asked := map[string]*push{}
	fresh := false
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
				slog.Warn("fleetd: reading the archived sessions whose files core asks for failed; trying again", "err", err)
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
			fresh = true
		}
		if !more || len(list) == 0 {
			break
		}
	}
	u.asked, u.askedFailed = asked, false
	if fresh && u.o.Rescan != nil {
		u.o.Rescan()
	}
	return fresh
}

// answerAsked tells core, for each asked session, how many files it has here and how many of
// them are not in core, when that changed. "Every file sent" waits for a scan that began after
// the session was asked for, which has the files its last moments wrote: it answers whether a
// push waits for one.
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
		if d, ok := u.done[key(f.SessionID, f.Path)]; !ok || d != (stamp{size: f.Size, mtime: f.ModTime, ino: f.Ino}) {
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
		c := counts[id]
		c.files += u.unsendable[id]
		c.unsent += u.unsendable[id]
		if c.unsent == 0 && !u.fullAt.After(p.since) {
			waits = true
			continue
		}
		if p.answered && p.files == c.files && p.unsent == c.unsent {
			continue
		}
		err := api.AnswerPush(ctx, u.machine, p.id, c.files, c.unsent)
		var problem *registry.ProblemError
		switch {
		case err == nil:
			p.answered, p.files, p.unsent = true, c.files, c.unsent
			slog.Info("fleetd: an archived session's files", "session", id, "files", c.files, "unsent", c.unsent)
			if c.unsent == 0 {
				delete(u.asked, id)
			}
		case errors.As(err, &problem) && problem.Status == http.StatusNotFound:
			delete(u.asked, id) // the mark was cleared, or the session archived again
		default:
			if ctx.Err() == nil {
				slog.Warn("fleetd: telling core about an archived session's files failed; trying again", "session", id, "err", err)
			}
			return waits
		}
	}
	return waits
}
