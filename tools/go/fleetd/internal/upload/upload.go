// Package upload sends each session's transcripts and files to core's blob store (#8612;
// tools/go/core/README.md "A session's files"). It reads where each upload stands from core
// at its first pass, so a restart resumes from core's offsets, and again after core answers
// offset-mismatch or chunk-differs, and sends only what core
// lacks: a transcript's bytes past core's offset, in chunks that end on a line, and a whole
// file when its bytes differ from core's. A transcript that shrank, or whose bytes under
// core's last chunk changed, starts a new generation at offset 0. Live sessions go first and
// are not capped; the backfill of ended sessions waits for Options.Rate. Each write is
// retried on a transient failure and is idempotent in core, so sending again is safe. A
// session waits until core has its row (Options.Known), and a live file core refused for good
// waits until it changes. Uploads are off by default: Enabled reads core's setting at start, and Run stops for the run
// at core's 409 uploads-off.
package upload

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sort"
	"syscall"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// API is core's session files routes and the blob store's presigned PUT.
type API interface {
	Files(ctx context.Context, machineID string, after int64, limit int) ([]registry.FileState, bool, error)
	BeginUpload(ctx context.Context, machineID, sessionID string, b registry.Begin) (registry.Began, error)
	PutBytes(ctx context.Context, up registry.Upload, body []byte) error
	CommitUpload(ctx context.Context, machineID, sessionID string, c registry.Commit) (registry.FileState, error)
}

const (
	// DefaultChunkMax is core's largest transcript chunk (blobstore.TranscriptChunkMax).
	DefaultChunkMax = 8 << 20
	// DefaultRate caps the backfill of ended sessions, in bytes a second.
	DefaultRate = 1 << 20
	// DefaultIdle is how long an ended transcript stays unchanged before its last line is
	// sent without a newline.
	DefaultIdle = 10 * time.Minute
	// DefaultBackfillTurn is how long one pass backfills ended sessions before it ends, so
	// the next pass sends the live sessions' new bytes first.
	DefaultBackfillTurn = time.Minute
	// unknownWait is how long a session core has no row of is left alone: its row is sent a
	// few at a time (report.DefaultEndedPerScan).
	unknownWait = time.Minute
	// refusedWait is how long an ended file core refused for good (a 4xx) is left alone, so
	// it is not retried and logged at every pass.
	refusedWait = 10 * time.Minute
	// attempts is how many times one write is tried on a transient failure.
	attempts = 4
	pageSize = 500
)

// Options tunes an Uploader.
type Options struct {
	// ChunkMax is the largest transcript chunk (DefaultChunkMax when 0).
	ChunkMax int64
	// Rate caps the ended sessions' bytes a second; 0 is no cap.
	Rate int64
	// Idle is DefaultIdle when 0.
	Idle time.Duration
	// BackfillTurn is DefaultBackfillTurn when 0.
	BackfillTurn time.Duration
	// Known is whether core took the session's row in this run (report.Reporter.Sent). A
	// session it does not name, and of which core holds no file, is not read or sent: core
	// would answer 404 unknown-session. Nil takes every session as known.
	Known func(session string) bool
}

type stamp struct {
	size  int64
	mtime time.Time
	ino   uint64
}

// Uploader keeps what core holds of each file. It is safe for one goroutine.
type Uploader struct {
	api     API
	machine string
	o       Options
	loaded  bool
	states  map[string]registry.FileState
	// done is each file's stat when all of it was in core: an unchanged file is not read.
	done map[string]stamp
	// unknown is when core last answered unknown-session for a session.
	unknown map[string]time.Time
	// refused is when core last refused an ended file for good, by key.
	refused map[string]time.Time
	// refusedLive is the stat of each live file core refused for good, by key: it is not
	// read again until its stat changes.
	refusedLive map[string]stamp
	// held is each session core holds a file of: core has its row.
	held  map[string]bool
	now   func() time.Time
	sleep func(context.Context, time.Duration) error
	sent  func(discover.File)
}

// New is an Uploader of machine's files to api.
func New(api API, machine string, o Options) *Uploader {
	if o.ChunkMax <= 0 {
		o.ChunkMax = DefaultChunkMax
	}
	if o.Idle <= 0 {
		o.Idle = DefaultIdle
	}
	if o.BackfillTurn <= 0 {
		o.BackfillTurn = DefaultBackfillTurn
	}
	return &Uploader{api: api, machine: machine, o: o, states: map[string]registry.FileState{},
		done: map[string]stamp{}, unknown: map[string]time.Time{}, refused: map[string]time.Time{},
		refusedLive: map[string]stamp{}, held: map[string]bool{}, now: time.Now, sleep: sleepCtx, sent: func(discover.File) {}}
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func key(session, path string) string { return session + "\x00" + path }

var (
	// errAgain is a file to try at the next pass: core does not know its session yet, or its
	// state moved (the states are read again).
	errAgain = errors.New("try again at the next pass")
	// ErrUploadsOff is core's 409 uploads-off: its setting fleet_session_files_upload is off.
	// Nothing more is sent this run.
	ErrUploadsOff = errors.New("core refuses uploads (409 uploads-off)")
)

// settingsAttempts is how many times Enabled asks core on a transient failure.
const settingsAttempts = 5

// ReadSettings reads core's fleet settings (GET …/fleet-rotator/settings), and again on a
// transient failure, at most settingsAttempts times. fleetd reads them once, at start, for the
// uploads and the rotator's login capture (#9063). sleep is nil for a real wait.
func ReadSettings(ctx context.Context, read func(context.Context) (registry.Settings, error),
	sleep func(context.Context, time.Duration) error) (registry.Settings, error) {
	if sleep == nil {
		sleep = sleepCtx
	}
	var s registry.Settings
	var err error
	for i := 0; i < settingsAttempts; i++ {
		if s, err = read(ctx); err == nil || !transient(ctx, err) {
			break
		}
		if i < settingsAttempts-1 {
			if serr := sleep(ctx, time.Duration(1<<i)*time.Second); serr != nil {
				err = serr
				break
			}
		}
	}
	return s, err
}

// Enabled says whether this run uploads, and logs once which and why. Uploads are off by
// default: only core's setting true turns them on (GET …/fleet-rotator/settings, asked once,
// at start, again on a transient failure). noUpload (--no-upload), a 404 (a core that does
// not serve the setting), false, or a failure that lasts mean off. sleep is nil for a real
// wait.
func Enabled(ctx context.Context, read func(context.Context) (registry.Settings, error), noUpload bool,
	sleep func(context.Context, time.Duration) error) bool {
	if noUpload {
		slog.Info("fleetd: uploads are off: --no-upload")
		return false
	}
	s, err := ReadSettings(ctx, read, sleep)
	switch {
	case errors.Is(err, registry.ErrRouteMissing):
		slog.Info("fleetd: uploads are off: core does not serve the setting (404)")
	case err != nil:
		slog.Warn("fleetd: uploads are off: reading core's setting failed", "err", err)
	case !s.SessionFilesUpload:
		slog.Info("fleetd: uploads are off: core's setting fleet_session_files_upload is off")
	default:
		slog.Info("fleetd: uploads are on: core's setting fleet_session_files_upload is on")
		return true
	}
	return false
}

// Run sends each list of files that comes on files, the newest only, until ctx ends, files
// is closed, or core refuses uploads (409 uploads-off): then it logs that once and stops for
// the run. A failed pass waits, from 5 s up to 5 minutes.
func (u *Uploader) Run(ctx context.Context, files <-chan []discover.File) {
	pause := time.Duration(0)
	for {
		var list []discover.File
		select {
		case <-ctx.Done():
			return
		case l, ok := <-files:
			if !ok {
				return
			}
			list = l
		}
		err := u.Pass(ctx, list)
		switch {
		case errors.Is(err, ErrUploadsOff):
			slog.Info("fleetd: core refuses uploads (409 uploads-off); no uploads this run")
			return
		case err != nil && ctx.Err() == nil:
			pause = min(max(2*pause, 5*time.Second), 5*time.Minute)
			slog.Warn("fleetd: an upload pass failed; trying again", "after", pause, "err", err)
			if u.sleep(ctx, pause) != nil {
				return
			}
		default:
			pause = 0
		}
	}
}

// Pass sends what core lacks of files, the live sessions' first. It answers the first
// failure of a live file, or of the pass itself, that is not one to try at the next pass; an
// ended file's failure is logged only, so one bad old file never slows the live uploads. It
// answers ErrUploadsOff at once. A refusal of the credential (see credential) ends the pass
// and is its error, for a live file or an ended one.
func (u *Uploader) Pass(ctx context.Context, files []discover.File) error {
	if !u.loaded {
		if err := u.load(ctx); err != nil {
			return fmt.Errorf("reading core's upload states: %w", err)
		}
	}
	files = append([]discover.File(nil), files...)
	sort.SliceStable(files, func(i, j int) bool { return files[i].Live && !files[j].Live })
	var first error
	deadline := u.now().Add(u.o.BackfillTurn)
	for _, f := range files {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !f.Live && !u.now().Before(deadline) {
			break // the rest at the next pass, after the live sessions
		}
		if at, ok := u.unknown[f.SessionID]; ok && u.now().Sub(at) < unknownWait {
			continue
		}
		if u.o.Known != nil && !u.held[f.SessionID] && !u.o.Known(f.SessionID) {
			continue // core has no row of it yet: the reporter sends it first
		}
		k := key(f.SessionID, f.Path)
		if !f.Live {
			// Its session ended: an ended file waits refusedWait, not until it changes.
			delete(u.refusedLive, k)
		}
		if at, ok := u.refused[k]; ok && !f.Live && u.now().Sub(at) < refusedWait {
			continue
		}
		var st stamp
		var err error
		if f.Transcript {
			st, err = u.transcript(ctx, f, deadline)
		} else {
			st, err = u.file(ctx, f)
		}
		if errors.Is(err, ErrUploadsOff) {
			return err
		}
		switch {
		case err == nil:
			delete(u.refused, k)
		case refused(err) && f.Live:
			// Read again only once it changes, so it is logged once per change.
			u.refusedLive[k] = st
		case refused(err):
			u.refused[k] = u.now()
		}
		if err != nil && !errors.Is(err, errAgain) {
			slog.Warn("fleetd: uploading a session file failed", "session", f.SessionID, "path", f.Path, "err", err)
			if credentialErr(err) {
				// Every other file of the pass sends the same credential: stop the pass, and
				// answer the error, so Run waits before the next pass, live file or ended.
				if first != nil {
					return first
				}
				return err
			}
			// A live file core refused for good is logged, not the pass's error, so Run's
			// pause does not grow for every other session.
			if first == nil && (f.Live && !refused(err) || ctx.Err() != nil) {
				first = err
			}
		}
	}
	return first
}

func (u *Uploader) load(ctx context.Context) error {
	states := map[string]registry.FileState{}
	var after int64
	for {
		var list []registry.FileState
		var more bool
		err := u.retry(ctx, func() (err error) {
			list, more, err = u.api.Files(ctx, u.machine, after, pageSize)
			return err
		})
		if err != nil {
			return err
		}
		for _, s := range list {
			states[key(s.SessionID, s.Path)] = s
			u.held[s.SessionID] = true
			after = max(after, s.ID)
		}
		if !more || len(list) == 0 {
			break
		}
	}
	u.states, u.loaded = states, true
	return nil
}

func stampOf(st os.FileInfo) stamp {
	s := stamp{size: st.Size(), mtime: st.ModTime()}
	if sys, ok := st.Sys().(*syscall.Stat_t); ok {
		s.ino = uint64(sys.Ino)
	}
	return s
}

// open is the file and its stat, unless all of it is in core since it last changed. It is
// opened with discover.Open, which follows no symlink under the file's root, and a file that
// is gone, became a symlink or is no longer regular since the scan is skipped.
func (u *Uploader) open(f discover.File) (*os.File, stamp, bool, error) {
	h, err := discover.Open(f)
	if err != nil {
		if discover.Refused(err) {
			return nil, stamp{}, false, nil
		}
		return nil, stamp{}, false, err
	}
	st, err := h.Stat()
	if err != nil {
		_ = h.Close()
		return nil, stamp{}, false, err
	}
	s := stampOf(st)
	k := key(f.SessionID, f.Path)
	if d, ok := u.done[k]; ok && d == s {
		_ = h.Close()
		return nil, s, false, nil
	}
	if r, ok := u.refusedLive[k]; ok {
		if r == s {
			_ = h.Close()
			return nil, s, false, nil
		}
		delete(u.refusedLive, k)
	}
	return h, s, true, nil
}

func sum(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }

func readAt(h *os.File, off, n int64) ([]byte, error) {
	b := make([]byte, n)
	got, err := h.ReadAt(b, off)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	return b[:got], nil
}

// transcript sends the bytes past core's offset. An ended one stops at the pass's backfill
// deadline, between chunks; the next pass goes on from core's new offset. It also answers the
// file's stat.
func (u *Uploader) transcript(ctx context.Context, f discover.File, deadline time.Time) (stamp, error) {
	h, st, ok, err := u.open(f)
	if !ok || err != nil {
		return st, err
	}
	defer h.Close()
	k := key(f.SessionID, f.Path)
	s, known := u.states[k]
	gen, off := s.Generation, s.UploadedBytes
	if known && u.rewritten(h, st.size, s) {
		gen, off = s.Generation+1, 0
		slog.Info("fleetd: a transcript shrank or was rewritten; sending it again as a new generation",
			"session", f.SessionID, "path", f.Path, "generation", gen)
	}
	endedIdle := !f.Live && u.now().Sub(st.mtime) >= u.o.Idle
	told := false
	for off < st.size {
		if !f.Live && !u.now().Before(deadline) {
			return st, nil // the turn is over: the rest at a next pass
		}
		n := min(u.o.ChunkMax, st.size-off)
		buf, err := readAt(h, off, n)
		if err != nil {
			return st, err
		}
		if int64(len(buf)) < n { // it shrank while it was read: the next pass sees it
			return st, nil
		}
		cut := int64(lastNewline(buf) + 1)
		switch {
		case off+n == st.size && endedIdle:
			cut = n
		case cut == 0 && n == u.o.ChunkMax:
			cut = n // one line longer than a chunk: cut it, rather than never send it
		case cut == 0:
			return st, nil // a line not ended yet, sent once it is
		}
		if !told {
			u.sent(f)
			told = true
		}
		next, err := u.send(ctx, f, registry.Begin{Path: f.Path, Generation: gen, Offset: off,
			Size: cut, SHA256: sum(buf[:cut])}, buf[:cut])
		if err != nil {
			return st, err
		}
		u.states[k] = next
		off += cut
	}
	u.done[k] = st
	return st, nil
}

// rewritten is whether the file is not what core holds: shorter than core's bytes, or other
// bytes where core's last chunk is.
func (u *Uploader) rewritten(h *os.File, size int64, s registry.FileState) bool {
	if size < s.UploadedBytes {
		return true
	}
	if s.LastChunk == nil {
		return false
	}
	b, err := readAt(h, s.LastChunk.Offset, s.LastChunk.Size)
	return err == nil && (int64(len(b)) != s.LastChunk.Size || sum(b) != s.LastChunk.SHA256)
}

func lastNewline(b []byte) int {
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] == '\n' {
			return i
		}
	}
	return -1
}

func (u *Uploader) file(ctx context.Context, f discover.File) (stamp, error) {
	h, st, ok, err := u.open(f)
	if !ok || err != nil {
		return st, err
	}
	defer h.Close()
	if st.size == 0 || st.size > discover.DefaultFileMax {
		return st, nil
	}
	body, err := readAt(h, 0, st.size)
	if err != nil {
		return st, err
	}
	k := key(f.SessionID, f.Path)
	digest := sum(body)
	if s, known := u.states[k]; known && s.FileSHA256 != nil && *s.FileSHA256 == digest {
		u.done[k] = st
		return st, nil
	}
	u.sent(f)
	next, err := u.send(ctx, f, registry.Begin{Path: f.Path, MediaType: f.MediaType,
		Size: int64(len(body)), SHA256: digest}, body)
	if err != nil {
		return st, err
	}
	u.states[k] = next
	u.done[k] = st
	return st, nil
}

// send uploads body as b and answers the file's state: begin, PUT, commit, all tried again
// on a transient failure. A chunk core holds already is not PUT again. An ended session's
// bytes wait for the rate once, after core began their upload, so a refused begin costs no
// wait.
func (u *Uploader) send(ctx context.Context, f discover.File, b registry.Begin, body []byte) (registry.FileState, error) {
	delete(u.unknown, f.SessionID)
	var out registry.FileState
	waited := f.Live || u.o.Rate <= 0
	err := u.retry(ctx, func() error {
		began, err := u.api.BeginUpload(ctx, u.machine, f.SessionID, b)
		if err != nil {
			return err
		}
		if began.Recorded {
			if began.File != nil {
				out = *began.File
			}
			if f.Transcript && out.UploadedBytes < b.Offset+b.Size {
				// Core's state is behind the chunk it holds: this chunk is now the last one,
				// so the next rewrite check reads its bytes.
				out.Generation, out.UploadedBytes = b.Generation, b.Offset+b.Size
				out.LastChunk = &registry.Chunk{Offset: b.Offset, Size: b.Size, SHA256: b.SHA256}
			}
			return nil
		}
		if !waited {
			waited = true
			if err := u.sleep(ctx, time.Duration(int64(len(body))*int64(time.Second)/u.o.Rate)); err != nil {
				return err
			}
		}
		if err := u.api.PutBytes(ctx, *began.Upload, body); err != nil {
			return err
		}
		out, err = u.api.CommitUpload(ctx, u.machine, f.SessionID, registry.Commit{Path: b.Path,
			Generation: b.Generation, Offset: b.Offset, UploadID: began.Upload.UploadID})
		return err
	})
	var p *registry.ProblemError
	if errors.As(err, &p) {
		switch p.Reason {
		case "uploads-off":
			return out, ErrUploadsOff
		case "unknown-session":
			u.unknown[f.SessionID] = u.now()
			return out, errAgain
		case "offset-mismatch", "chunk-differs":
			u.loaded = false
			return out, errAgain
		}
	}
	if err == nil {
		u.held[f.SessionID] = true
	}
	return out, err
}

// refused is core's answer that a write will not succeed as sent: a 4xx that is not a
// passing answer (see passing) and not a refusal of the credential (see credential).
func refused(err error) bool {
	var p *registry.ProblemError
	return errors.As(err, &p) && p.Status >= 400 && p.Status < 500 && !passing(p) && !credential(p)
}

// ownerRefusals are core's 403 reasons that name the owner of the session or of the
// machine. A new token does not change them, so they refuse the file for good.
var ownerRefusals = map[string]bool{
	"session-of-another-person": true,
	"machine-of-another-person": true,
	"machine-of-a-proof":        true,
	"machine-of-unknown-owner":  true,
}

// credential is an answer about the credential, not the file: a 401, or a 403 whose reason
// names no owner (no reason, a scope reason, no-machine, or machine-of-another-proof, which
// core answers while the machine's row holds the old token). A rotation of the token file
// can cause it, so the file is tried again at the next pass.
func credential(p *registry.ProblemError) bool {
	return p.Status == 401 || p.Status == 403 && !ownerRefusals[p.Reason]
}

// credentialErr is a refusal of the credential (see credential).
func credentialErr(err error) bool {
	var p *registry.ProblemError
	return errors.As(err, &p) && credential(p)
}

// passing is an answer that a moment later can differ: a 5xx, a 429, a failed PUT, or a 409
// file-busy (core got no row lock or commit slot in time; the same upload commits later).
func passing(p *registry.ProblemError) bool {
	return p.Status >= 500 || p.Status == 429 || p.Reason == "blob-put" || p.Reason == "file-busy"
}

// transient is a failure worth trying again now: no answer, or a passing answer.
// It is decided by ctx, not by the error's type: http.Client's timeout matches
// context.DeadlineExceeded too, and that request is worth trying again while ctx is live.
func transient(ctx context.Context, err error) bool {
	if ctx.Err() != nil || errors.Is(err, context.Canceled) {
		return false
	}
	if errors.Is(err, registry.ErrRouteMissing) {
		return false
	}
	var p *registry.ProblemError
	if errors.As(err, &p) {
		return passing(p)
	}
	return true
}

func (u *Uploader) retry(ctx context.Context, do func() error) error {
	var err error
	for i := 0; i < attempts; i++ {
		if err = do(); err == nil || !transient(ctx, err) {
			return err
		}
		if i < attempts-1 {
			if serr := u.sleep(ctx, time.Duration(1<<i)*time.Second); serr != nil {
				return serr
			}
		}
	}
	return err
}
