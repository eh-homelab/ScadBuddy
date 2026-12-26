package upload

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
)

// The queue (#11763): every file a scan listed that core is not known to hold, by session and path
// (a paste by its path alone), with when it was first queued, in the database Options.QueueFile (store.go, #11769). It is written with
// no answer from core, so what waits is on disk while core is down and while its setting is off. A file
// leaves it when core holds it, when core's retention swept its session, or when a full scan lists it no
// more and it has no copy (copy.go). After a restart the files that waited go first (resume). What is
// sent, and in which order, is still the pass's.

// resumeSessions is the most sessions whose queued files go before core's states are read whole: each
// costs a read of its own.
const resumeSessions = 50

// flushEvery is the least time between two writes of what a pass sent: one for each file of a backfill
// would be tens of thousands. The pass's end writes the rest.
const flushEvery = time.Second

// openQueue reads the queue an earlier run left. One that is damaged is removed, and the scans fill
// a new one; one that does not open is kept in memory only.
func (u *Uploader) openQueue() {
	u.queue, u.copies, u.changed = map[string]int64{}, map[string]discover.File{}, map[string]bool{}
	u.opened = u.now()
	if u.o.QueueFile == "" {
		return
	}
	s, err := openStore(u.o.QueueFile)
	if err == nil {
		u.store = s
		var queue map[string]int64
		var copies map[string]discover.File
		if queue, copies, err = s.load(); err == nil {
			u.queue, u.copies = queue, copies
			u.wanted, err = s.uploadsOn()
		}
	}
	if err != nil && (!damaged(err) || !u.remake(err)) {
		slog.Warn("fleetd: opening the queue of unsent files failed; it is in memory only", "err", err)
		u.Close()
	}
	for _, c := range u.copies {
		u.copied += c.Size
	}
	u.importJSON()
	oldest := u.opened.Unix()
	for _, since := range u.queue {
		oldest = min(oldest, since)
	}
	if len(u.queue) > 0 {
		slog.Info("fleetd: files of an earlier run wait to be sent", "files", len(u.queue), "copies", len(u.copies),
			"since", time.Unix(oldest, 0))
	}
}

// importJSON takes the queue that an earlier fleetd kept as JSON beside the database, and removes it
// once the database has it.
func (u *Uploader) importJSON() {
	name := strings.TrimSuffix(u.o.QueueFile, filepath.Ext(u.o.QueueFile)) + ".json"
	b, err := os.ReadFile(name)
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	var saved struct {
		Sessions map[string]map[string]int64 `json:"sessions"`
	}
	if err == nil {
		err = json.Unmarshal(b, &saved)
	}
	if err != nil {
		slog.Warn("fleetd: reading the JSON queue of unsent files failed; the scans fill the queue again", "err", err)
	}
	for session, files := range saved.Sessions {
		for path, since := range files {
			if k := queueKey(session, path); u.queue[k] == 0 {
				u.queue[k], u.changed[k] = since, true
			}
		}
	}
	if u.flush() {
		if err := os.Remove(name); err != nil {
			slog.Warn("fleetd: removing the JSON queue of unsent files failed", "err", err)
		}
	}
}

// flush writes the rows that changed to the database, and is whether it has them all. What a failed write
// leaves goes with the next one.
func (u *Uploader) flush() bool {
	if u.store == nil {
		clear(u.changed)
		return false
	}
	if len(u.changed) == 0 {
		return true
	}
	err := u.store.write(u.changed, u.queue, u.copies)
	if damaged(err) && u.remake(err) {
		err = u.store.write(u.changed, u.queue, u.copies)
	}
	if !u.wroteStore(err) {
		return false
	}
	clear(u.changed)
	u.flushed = u.now()
	return true
}

// wroteStore is whether err is nil. It logs the first failure of those in a row.
func (u *Uploader) wroteStore(err error) bool {
	if err != nil && !u.storeFailed {
		slog.Warn("fleetd: writing the queue of unsent files failed", "err", err)
	}
	u.storeFailed = err != nil
	return err == nil
}

// remake removes the damaged database and makes a new one, which has none of the queue's rows yet: flush
// writes them. The copies are lost: a damaged database kept beside it would hold them after core's
// setting is off. It is whether that worked; if not, the queue is in memory only.
func (u *Uploader) remake(why error) bool {
	u.Close()
	err := removeStore(u.o.QueueFile)
	if err == nil {
		if u.store, err = openStore(u.o.QueueFile); err == nil {
			u.unsaved = !u.wroteStore(u.store.setUploadsOn(u.wanted))
		}
	}
	u.copies, u.copied = map[string]discover.File{}, 0
	for k := range u.queue {
		u.changed[k] = true
	}
	slog.Warn("fleetd: the queue of unsent files is damaged; its copies are lost, and the scans fill a new one",
		"damage", why, "err", err)
	return err == nil
}

// Close closes the queue's database.
func (u *Uploader) Close() {
	if u.store != nil {
		if err := u.store.close(); err != nil {
			slog.Warn("fleetd: closing the queue of unsent files failed", "err", err)
		}
		u.store = nil
	}
}

// unqueue takes k off the queue, with its copy. The caller flushes.
func (u *Uploader) unqueue(k string) {
	if _, queued := u.queue[k]; queued {
		delete(u.queue, k)
		u.changed[k] = true
	}
	u.dropCopy(k)
}

// queueKey is the queue's key of a session's file. A paste has its path alone: the sessions that used it,
// and so the one the scan lists it under, change between scans.
func queueKey(session, path string) string {
	if strings.HasPrefix(path, "paste-cache/") {
		session = ""
	}
	return key(session, path)
}

// enqueue brings the queue up to files, a scan's, and writes what changed.
func (u *Uploader) enqueue(files []discover.File) {
	if u.o.QueueFile == "" {
		return
	}
	here := make(map[string]bool, len(files))
	for _, f := range files {
		k := queueKey(f.SessionID, f.Path)
		here[k] = true
		if f.Size == 0 || !f.Transcript && f.Size > discover.DefaultFileMax {
			u.unqueue(k) // nothing that core would take
			continue
		}
		_, queued := u.queue[k]
		held := f
		held.SessionID = u.holder(f)
		switch waits := !u.sentBefore(f) && u.stateOf(held) != Swept; {
		case waits && !queued:
			u.queue[k] = u.now().Unix()
			u.changed[k] = true
		case !waits:
			u.unqueue(k)
		}
	}
	gone := 0
	for k, since := range u.queue {
		if !here[k] && u.fullAt.Unix() > since {
			u.unqueue(k)
			gone++
		}
	}
	if gone > 0 {
		slog.Warn("fleetd: files were gone from this machine before they were sent", "files", gone)
	}
	u.flush()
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
			since, queued := u.queue[queueKey(f.SessionID, f.Path)]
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
