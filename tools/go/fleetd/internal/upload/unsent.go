package upload

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"slices"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// UnsentAPI is core's record of how many of each session's files are only on this machine (#11588),
// which a person sees beside the session. An API without it is told nothing.
type UnsentAPI interface {
	UnsentFiles(ctx context.Context, machineID, after string, limit int) ([]registry.Unsent, bool, error)
	TellUnsent(ctx context.Context, machineID string, sessions []registry.Unsent, done bool) ([]string, error)
}

const (
	// tellEvery is how long core is not told again: a busy session's count changes at each pass.
	tellEvery = 15 * time.Second
	// tellFailedWait is tellEvery after a failure.
	tellFailedWait = time.Minute
	// tellAnyway is how long core goes without being told when nothing changed, so a person sees that
	// the counts still hold. The Fleet page takes them as old well after it (its UPLOADS_OLD_MS).
	tellAnyway = 5 * time.Minute
	// tellPage is core's most sessions in one write (its unsentMax).
	tellPage = 500
)

// count is how many files a session has here, how many of them are not in core, and how many of
// those are not sent as they are: too large, refused, or swept.
type count struct{ files, unsent, held int }

// counts is the count of each of these sessions with a file here. A paste counts for every session
// that used it, and an empty file for none: there is nothing to send.
func (u *Uploader) counts(files []discover.File, of func(session string) bool) map[string]count {
	out := map[string]count{}
	add := func(id string, by count) {
		if of(id) {
			c := out[id]
			out[id] = count{c.files + by.files, c.unsent + by.unsent, c.held + by.held}
		}
	}
	for _, f := range files {
		if f.Size == 0 {
			continue
		}
		by := count{files: 1}
		// inCore first, not stateOf, which takes every file of an ended session on the swept list as
		// swept: reading that list forgets what was sent before the sweep (readSwept), so a file of one
		// that is in core was sent since.
		if !u.inCore(f) {
			by.unsent = 1
			if state := u.stateOf(f); state != Waiting || !f.Transcript && f.Size > discover.DefaultFileMax {
				by.held = 1
			}
		}
		if len(f.Sessions) == 0 {
			add(f.SessionID, by)
		}
		for _, id := range f.Sessions {
			add(id, by)
		}
	}
	for id, n := range u.unsendable {
		add(id, count{n, n, n})
	}
	return out
}

// tellUnsent tells core the count of each session whose count is not the one core holds. It reads
// those at its first call and after a failure, so a restart writes only what differs. It waits for a
// scan that has the ended sessions' files, without which they would count as sent.
func (u *Uploader) tellUnsent(ctx context.Context, files []discover.File) {
	api, ok := u.api.(UnsentAPI)
	if !ok || u.fullAt.IsZero() || u.now().Before(u.tellAt) {
		return
	}
	u.tellAt = u.now().Add(tellEvery)
	err := u.tell(ctx, api, files)
	if err == nil {
		u.tellFailed = false
		return
	}
	if ctx.Err() != nil {
		return
	}
	// Core may have taken some of the pages.
	u.told, u.tellAt = nil, u.now().Add(tellFailedWait)
	if !u.tellFailed && !errors.Is(err, registry.ErrRouteMissing) {
		slog.Warn("fleetd: telling core which sessions have unsent files failed; trying again", "err", err)
	}
	u.tellFailed = true
}

func (u *Uploader) tell(ctx context.Context, api UnsentAPI, files []discover.File) error {
	if u.told == nil {
		told, err := u.readTold(ctx, api)
		if err != nil {
			return err
		}
		u.told, u.toldAt = told, time.Time{}
	}
	counts := u.counts(files, func(string) bool { return true })
	news := map[string]registry.Unsent{}
	for id, c := range counts {
		now := registry.Unsent{SessionID: id, Files: c.files, Unsent: c.unsent, Held: c.held}
		if was, kept := u.told[id]; u.stale[id] || kept && was == now || !kept && (c.unsent == 0 || !u.known(id)) {
			continue
		}
		news[id] = now
	}
	for id := range u.told {
		if _, here := counts[id]; !here && !u.stale[id] {
			news[id] = registry.Unsent{SessionID: id} // its files are gone from this machine
		}
	}
	if len(news) == 0 && u.now().Sub(u.toldAt) < tellAnyway {
		return nil
	}
	ids := slices.Sorted(maps.Keys(news))
	for {
		page := make([]registry.Unsent, min(len(ids), tellPage))
		for i := range page {
			page[i] = news[ids[i]]
		}
		ids = ids[len(page):]
		unknown, err := api.TellUnsent(ctx, u.machine, page, len(ids) == 0)
		if err != nil {
			return err
		}
		for _, one := range page {
			if one.Unsent == 0 || slices.Contains(unknown, one.SessionID) {
				delete(u.told, one.SessionID)
			} else {
				u.told[one.SessionID] = one
			}
		}
		if len(ids) == 0 {
			u.toldAt = u.now()
			return nil
		}
	}
}

// known is whether core has the session's row, as far as this run knows.
func (u *Uploader) known(session string) bool {
	return u.o.Known == nil || u.held[session] || u.o.Known(session)
}

func (u *Uploader) readTold(ctx context.Context, api UnsentAPI) (map[string]registry.Unsent, error) {
	told := map[string]registry.Unsent{}
	after := ""
	for {
		list, more, err := api.UnsentFiles(ctx, u.machine, after, pageSize)
		if err != nil {
			return nil, err
		}
		for _, one := range list {
			told[one.SessionID] = one
			after = one.SessionID
		}
		if !more || len(list) == 0 {
			return told, nil
		}
	}
}
