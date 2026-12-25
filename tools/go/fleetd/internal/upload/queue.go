package upload

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/statefile"
)

// The queue (#11763): every file a scan listed that core is not known to hold, by session and path,
// with when it was first queued, in Options.QueueFile. It is written with no answer from core, so what
// waits is on disk while core is down and while its setting is off. A file leaves it when core holds
// it, when core's retention swept its session, or when a full scan lists it no more. After a restart
// the files that waited go first (resume). What is sent, and in which order, is still the pass's.

const (
	// queueSaveEvery is how often the queue is written while it changes, and queueSavePer what each
	// file in it adds to that: a queue of a hundred thousand files is megabytes. The last scan's
	// changes that a crash loses are found again by the next one.
	queueSaveEvery = 10 * time.Second
	queueSavePer   = time.Millisecond
	// resumeSessions is the most sessions whose queued files go before core's states are read whole:
	// each costs a read of its own.
	resumeSessions = 50
)

// queueFile is Options.QueueFile's JSON: by session and path, when the file was first queued, in Unix
// seconds.
type queueFile struct {
	Sessions map[string]map[string]int64 `json:"sessions"`
}

// openQueue reads the queue an earlier run left. One that does not read is made again from the scans.
func (u *Uploader) openQueue() {
	u.queue = map[string]int64{}
	u.opened = u.now()
	if u.o.QueueFile == "" {
		return
	}
	b, err := os.ReadFile(u.o.QueueFile)
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	var saved queueFile
	if err == nil {
		err = json.Unmarshal(b, &saved)
	}
	if err != nil {
		slog.Warn("fleetd: reading the queue of unsent files failed; the scans fill it again", "err", err)
		return
	}
	oldest := u.opened.Unix()
	for session, files := range saved.Sessions {
		for path, since := range files {
			u.queue[key(session, path)] = since
			oldest = min(oldest, since)
		}
	}
	if len(u.queue) > 0 {
		slog.Info("fleetd: files of an earlier run wait to be sent", "files", len(u.queue), "since", time.Unix(oldest, 0))
	}
}

// queueKey is f's key in the queue: of the session the scan lists it under, not of the one core holds
// a shared paste under (holder), which is known only once core's states are read.
func queueKey(f discover.File) string {
	if len(f.Sessions) > 0 {
		return key(f.Sessions[0], f.Path)
	}
	return key(f.SessionID, f.Path)
}

// enqueue brings the queue up to files, a scan's, and writes it when it is due.
func (u *Uploader) enqueue(files []discover.File) {
	if u.o.QueueFile == "" {
		return
	}
	here := make(map[string]bool, len(files))
	for _, f := range files {
		if f.Size == 0 || !f.Transcript && f.Size > discover.DefaultFileMax {
			continue // nothing that core would take
		}
		k := queueKey(f)
		here[k] = true
		_, queued := u.queue[k]
		switch waits := !u.sentBefore(f) && u.stateOf(f) != Swept; {
		case waits && !queued:
			u.queue[k] = u.now().Unix()
			u.queueDirty = true
		case !waits && queued:
			delete(u.queue, k)
			u.queueDirty = true
		}
	}
	gone := 0
	for k, since := range u.queue {
		if !here[k] && u.fullAt.Unix() > since {
			delete(u.queue, k)
			u.queueDirty = true
			gone++
		}
	}
	if gone > 0 {
		slog.Warn("fleetd: files were gone from this machine before they were sent", "files", gone)
	}
	if u.now().Sub(u.queueSaved) >= queueSaveEvery+time.Duration(len(u.queue))*queueSavePer {
		u.saveQueue()
	}
}

// sentBefore is inCore, and before core's states are read, whether the last run kept f as all in core
// (Options.DoneFile).
func (u *Uploader) sentBefore(f discover.File) bool {
	if u.loaded {
		f.SessionID = u.holder(f)
		return u.inCore(f)
	}
	at := stamp{size: f.Size, mtime: f.ModTime, ino: f.Ino}
	same := func(id string) bool {
		e, ok := u.saved[key(id, f.Path)]
		return ok && e.stamp() == at
	}
	for _, id := range f.Sessions {
		if same(id) {
			return true
		}
	}
	return same(f.SessionID) || u.inCore(f)
}

// saveQueue writes the queue to Options.QueueFile when it changed.
func (u *Uploader) saveQueue() {
	if u.o.QueueFile == "" || !u.queueDirty {
		return
	}
	out := queueFile{Sessions: map[string]map[string]int64{}}
	for k, since := range u.queue {
		session := sessionOf(k)
		if out.Sessions[session] == nil {
			out.Sessions[session] = map[string]int64{}
		}
		out.Sessions[session][k[len(session)+1:]] = since
	}
	b, err := json.Marshal(out)
	if err == nil {
		err = statefile.Write(u.o.QueueFile, b)
	}
	u.queueSaved = u.now() // a failed write waits as long as a good one
	if err != nil {
		slog.Warn("fleetd: writing the queue of unsent files failed", "err", err)
		return
	}
	u.queueDirty = false
}

// resume sends, once a run and before core's states are read whole (load), which takes minutes on a
// machine with tens of thousands of files, the files of files that an earlier run left in the queue. It
// reads core's states of their sessions only. A paste, which core may hold under another session, waits
// for load. The ended sessions' files have the backfill's limits, and one backfill turn.
func (u *Uploader) resume(ctx context.Context, files []discover.File) error {
	if u.resumed || len(u.queue) == 0 {
		return nil
	}
	sessions := map[string]bool{}
	var waiting []discover.File
	for _, live := range []bool{true, false} {
		for _, f := range files {
			since, queued := u.queue[queueKey(f)]
			if f.Live != live || !queued || since > u.opened.Unix() || len(f.Sessions) > 0 {
				continue
			}
			if !sessions[f.SessionID] && len(sessions) == resumeSessions {
				continue
			}
			sessions[f.SessionID] = true
			waiting = append(waiting, f)
		}
	}
	if len(waiting) == 0 {
		return nil
	}
	u.readSwept(ctx)
	for id := range sessions {
		u.stale[id] = true
	}
	if err := u.reload(ctx); err != nil {
		return err
	}
	u.resumed = true
	u.list(waiting)
	u.order(u.files)
	// A newer scan's files are the next pass's: core's states of most are not read yet.
	next := u.next
	u.next = nil
	defer func() { u.next, u.failed, u.stopped = next, nil, nil }()
	u.failed, u.stopped, u.liveSpent = nil, nil, 0
	u.turn = u.now().Add(u.o.BackfillTurn)
	for _, f := range u.files {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !u.first(f) && u.turnOver() {
			break
		}
		if err := u.one(ctx, f); errors.Is(err, errTurnOver) {
			break
		} else if err != nil {
			return err
		}
	}
	return nil
}
