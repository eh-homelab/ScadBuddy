package upload

import (
	"cmp"
	"context"
	"io"
	"log/slog"
	"maps"
	"slices"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
)

// The copies (#11769): a session's scratchpad and task files are under the tmp root, and can be deleted
// before core took them. While core cannot take uploads (its setting does not read, or a pass failed or
// met an overloaded core), the queue keeps the bytes of the small ones that wait. While core's setting is
// off, or was when it was last read, it keeps none. A copy goes with its file's row: once core holds the file, or its session is swept.
// When a scan lists the file no more, the copy stands in for it (withCopies), so it is sent as the file
// would be: in its order, and within its limits.

const (
	// DefaultCopyMax and DefaultCopyTotal cap one copy and all of them. On one machine (2026-12-25) 99.7 %
	// of the files under the tmp root were at most DefaultCopyMax, and those that changed in a day were
	// 256 MB together.
	DefaultCopyMax   = 1 << 20
	DefaultCopyTotal = 256 << 20
	// copyBatch is about how many bytes of copies one transaction writes.
	copyBatch = 8 << 20
	// copyEvery is how often a wait after a failed pass looks for a newer scan, whose files are queued and
	// copied.
	copyEvery = 30 * time.Second
)

// scanned takes a scan as the newest, and is its files and those that only a copy is left of.
func (u *Uploader) scanned(scan discover.Result) []discover.File {
	u.fullAt, u.unsendable = scan.FullAt, scan.Unsendable
	return u.withCopies(scan.Files)
}

// withCopies is files, and the file of each copy that files does not list.
func (u *Uploader) withCopies(files []discover.File) []discover.File {
	if len(u.copies) == 0 {
		return files
	}
	here, live := make(map[string]bool, len(files)), map[string]bool{}
	for _, f := range files {
		here[queueKey(f.SessionID, f.Path)] = true
		if f.Live {
			live[f.SessionID] = true
		}
	}
	out := slices.Clip(files)
	for k, f := range u.copies {
		if !here[k] {
			f.Live = live[f.SessionID]
			out = append(out, f)
		}
	}
	return out
}

// rest waits for d after a failed pass, and queues and copies the files of the scans that come
// meanwhile.
func (u *Uploader) rest(ctx context.Context, d time.Duration) error {
	for d > 0 {
		step := min(d, copyEvery)
		if err := u.sleep(ctx, step); err != nil {
			return err
		}
		if d -= step; d == 0 {
			break // the next pass takes it
		}
		was := u.ahead
		if u.peek(); u.ahead != was {
			files := u.scanned(*u.ahead)
			u.enqueue(files)
			u.keepCopies(files)
		}
	}
	return nil
}

// stampOfFile is f's stat in the scan.
func stampOfFile(f discover.File) stamp { return stamp{size: f.Size, mtime: f.ModTime, ino: f.Ino} }

// keepCopies copies the files of files that wait in the queue, are small, and are under the tmp root, the
// live sessions' and the newest first, until the copies are Options.CopyTotal. A copy whose file changed is
// made again.
func (u *Uploader) keepCopies(files []discover.File) {
	if u.store == nil || u.o.CopyRoot == "" || !u.wanted {
		return
	}
	var todo []discover.File
	for _, f := range files {
		k := queueKey(f.SessionID, f.Path)
		if f.Root != u.o.CopyRoot || f.Transcript || f.Size == 0 || f.Size > u.o.CopyMax {
			continue
		}
		if _, queued := u.queue[k]; !queued || u.stateOf(f) != Waiting {
			continue
		}
		if c, kept := u.copies[k]; !kept || stampOfFile(c) != stampOfFile(f) {
			todo = append(todo, f)
		}
	}
	slices.SortStableFunc(todo, func(a, b discover.File) int {
		if a.Live != b.Live {
			if a.Live {
				return -1
			}
			return 1
		}
		return cmp.Compare(b.ModTime.UnixNano(), a.ModTime.UnixNano())
	})
	batch, size, total, left := map[string]fileCopy{}, int64(0), u.copied, 0
	for _, f := range todo {
		k := queueKey(f.SessionID, f.Path)
		if total+f.Size-u.copies[k].Size > u.o.CopyTotal {
			left++ // not read, as it would be at each scan
			continue
		}
		c, ok := u.copyOf(f)
		if !ok {
			continue
		}
		more := c.file.Size - u.copies[k].Size
		if total+more > u.o.CopyTotal {
			left++
			continue
		}
		batch[k] = c
		size, total = size+c.file.Size, total+more
		if size >= copyBatch {
			if !u.writeCopies(batch) {
				return
			}
			batch, size, total = map[string]fileCopy{}, 0, u.copied
		}
	}
	if len(batch) > 0 && !u.writeCopies(batch) {
		return
	}
	if left > 0 && !u.copiesFull {
		slog.Warn("fleetd: the queue takes no more copies of tmp files: one deleted before core takes it is lost",
			"without_a_copy", left, "copied_bytes", u.copied, "most", u.o.CopyTotal)
	}
	u.copiesFull = left > 0
}

// copyOf reads f with its stat, following no symlink (discover.Open). It has none of a file that is gone,
// empty or larger than Options.CopyMax.
func (u *Uploader) copyOf(f discover.File) (fileCopy, bool) {
	h, err := discover.Open(f)
	if err != nil {
		return fileCopy{}, false
	}
	defer h.Close()
	st, err := h.Stat()
	if err != nil || st.Size() > u.o.CopyMax {
		return fileCopy{}, false
	}
	body, err := io.ReadAll(io.LimitReader(h, u.o.CopyMax+1))
	if err != nil || len(body) == 0 || int64(len(body)) > u.o.CopyMax {
		return fileCopy{}, false
	}
	// The stat is from before the read: a file that changed meanwhile is copied again at the next scan.
	at := stampOf(st)
	f.Size, f.ModTime, f.Ino = int64(len(body)), at.mtime, at.ino
	return fileCopy{f, body}, true
}

func (u *Uploader) writeCopies(batch map[string]fileCopy) bool {
	err := u.store.keep(batch)
	if damaged(err) && u.remake(err) {
		err = u.store.keep(batch)
	}
	if !u.wroteStore(err) {
		return false
	}
	for k, c := range batch {
		u.copied += c.file.Size - u.copies[k].Size
		u.copies[k] = c.file
	}
	return true
}

// dropCopy drops the copy of k. The caller flushes.
func (u *Uploader) dropCopy(k string) {
	if c, kept := u.copies[k]; kept {
		delete(u.copies, k)
		u.copied -= c.Size
		u.changed[k] = true
	}
}

// wants keeps whether core's setting is on, for the runs that cannot read it too. Once it is off the copies
// are dropped. What the database did not take goes with the next read of the setting.
func (u *Uploader) wants(on bool) {
	u.unsaved = u.unsaved || u.wanted != on
	u.wanted = on
	if u.unsaved && u.store != nil {
		u.unsaved = !u.wroteStore(u.store.setUploadsOn(on))
	}
	if on || len(u.copies) == 0 {
		return
	}
	for k := range maps.Clone(u.copies) {
		u.dropCopy(k)
	}
	if u.flush() {
		u.wroteStore(u.store.checkpoint())
	}
}

// fromCopy is the copy of f, which is gone from its path, unless core holds it or refused it.
func (u *Uploader) fromCopy(f discover.File) ([]byte, stamp, bool) {
	k := key(f.SessionID, f.Path)
	c, kept := u.copies[k]
	if !kept {
		return nil, stamp{}, false
	}
	st := stampOfFile(c)
	if d, ok := u.done[k]; ok && d == st {
		return nil, st, false
	}
	if r, ok := u.refusedLive[k]; ok && r == st {
		return nil, st, false
	}
	body, err := u.store.body(k)
	if err != nil || int64(len(body)) != c.Size {
		slog.Warn("fleetd: reading a copy in the queue failed", "session", f.SessionID, "path", f.Path,
			"size", len(body), "expected", c.Size, "err", err)
		switch {
		case damaged(err):
			u.remake(err)
		case err == nil:
			u.dropCopy(k) // not the bytes it was made of
		}
		u.flush()
		return nil, st, false
	}
	return body, st, true
}
