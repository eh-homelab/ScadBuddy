// Package upload sends each session's transcripts and files to core's blob store (#8612;
// tools/go/core/README.md "A session's files"). It reads where each upload stands from core
// at its first pass, so a restart resumes from core's offsets, and a session's again after core
// answers offset-mismatch or chunk-differs for one of its files, and sends only what core
// lacks: a transcript's bytes past core's offset, in chunks that end on a line, and a whole
// file when its bytes differ from core's. A transcript that shrank, or whose bytes under
// core's last chunk changed, starts a new generation at offset 0. Live sessions go first and
// have no rate cap, their transcripts before their other files, which have a turn of each pass
// (Options.LiveFilesTurn); so do the files a session wrote just before it ended (recentFor). The sessions
// take turns, a file each (order). The
// backfill of the other ended sessions waits for Options.Rate and Options.CommitsPerMinute, gives
// way to core when it answers slowly or is overloaded (answered, #9108), and to what a newer scan
// lists of the first ones (newer). Each write is retried on a transient failure and is idempotent in core,
// so sending again is safe. Files all in core are kept across a restart in Options.DoneFile,
// and what the uploader keeps of a file or session no longer listed is dropped (#8730). A
// session waits until core has its row (Options.Known), and a live file core refused for good
// waits until it changes. An ended session whose uploads core's retention deleted is not sent
// again (swept.go, #9617). A session core asks the files of, for a person who archived or refreshed
// it, goes before them once a scan can answer for it, for a turn of its own, and then shares the live
// files' turn (asked.go, #11410). After a pass core hears which sessions still have files that it does
// not hold (unsent.go, #11588). The files that core does not hold wait in a queue on disk, and go
// first after a restart (queue.go, #11763), with copies of the small tmp files while core is down
// (copy.go, #11769).
// Uploads are off by default: Run asks core's setting before its first pass, and again while it is off
// (setting.go).
package upload

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"os"
	"strings"
	"syscall"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/statefile"
)

// API is core's session files routes and the blob store's presigned PUT.
type API interface {
	Files(ctx context.Context, machineID, sessionID string, after int64, limit int) ([]registry.FileState, bool, error)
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
	// DefaultBackfillTurn is how long one pass backfills ended sessions before it ends, from
	// when it reaches them. The time a newer scan's files take in between is not counted (newer).
	DefaultBackfillTurn = 2 * time.Minute
	// DefaultLiveFilesTurn is how long one pass sends the live sessions' files that are no
	// transcript, a newer scan's included. A scratchpad can hold a hundred thousand of them (a
	// clone, a build's cache): with no turn a pass lasts for hours, and until it ends no ended
	// session, and no transcript's new line, is sent (#11541).
	DefaultLiveFilesTurn = time.Minute
	// unknownWait is how long a session core has no row of is left alone: after a restart its row
	// is sent a few at a time (report.Reporter.Backlog).
	unknownWait = time.Minute
	// refusedWait is how long an ended file core refused for good (a 4xx) is left alone, so
	// it is not retried and logged at every pass.
	refusedWait = 10 * time.Minute
	// recentFor is how long after its last change an ended session's file still goes with the live
	// ones: a session shorter than a pass's backfill has ended before the uploader sees it live.
	recentFor = 10 * time.Minute
	// newsEvery is how often a wait of the backfill looks for a newer scan.
	newsEvery = 2 * time.Second
	// attempts is how many times one write is tried on a transient failure.
	attempts = 4
	pageSize = 1000 // core's most
	// DefaultCommitsPerMinute caps the ended sessions' commits.
	DefaultCommitsPerMinute = 12
	// slowAnswer is how long one of core's answers takes before the backfill gives way to
	// it: the next backfill write waits slowFactor times that answer's time, so the backfill
	// takes at most half of a slow core's time. A commit takes seconds even with little else to
	// do, as core reads and writes the blob store for it, so a longer wait costs days.
	slowAnswer = 500 * time.Millisecond
	slowFactor = 1
	// overloadMin and overloadMax bound the backfill's pause after a 5xx or a 429 from core,
	// which doubles with each one in a row. A longer Retry-After is waited for, up to
	// retryAfterMax.
	overloadMin   = 5 * time.Second
	overloadMax   = 5 * time.Minute
	retryAfterMax = 10 * time.Minute
	// liveRetryAfterMax caps the Retry-After a live file's retry waits for.
	liveRetryAfterMax = 30 * time.Second
	// saveEvery is how often Run writes Options.DoneFile while done changes.
	saveEvery = time.Minute
)

// Options tunes an Uploader.
type Options struct {
	// ChunkMax is the largest transcript chunk (DefaultChunkMax when 0).
	ChunkMax int64
	// Rate caps the ended sessions' bytes a second; 0 is no cap.
	Rate int64
	// CommitsPerMinute caps the ended sessions' commits; 0 is no cap.
	CommitsPerMinute int
	// DoneFile is where the files that are all in core are kept across a restart, by their
	// stat and core's state of them then; "" keeps them in memory only.
	DoneFile string
	// QueueFile is the SQLite database where the files that core does not hold yet are kept across a
	// restart (queue.go); "" keeps no queue.
	QueueFile string
	// CopyRoot is the scan's tmp root (discover.Options.TmpRoot), whose files have copies in the queue
	// while core cannot take them (copy.go); "" keeps none.
	CopyRoot string
	// CopyMax and CopyTotal are the most bytes of one copy and of all (DefaultCopyMax and
	// DefaultCopyTotal when 0).
	CopyMax, CopyTotal int64
	// Settings reads core's fleet settings, whose SessionFilesUpload turns uploads on (setting.go). Nil
	// takes it as on.
	Settings func(context.Context) (registry.Settings, error)
	// Idle is DefaultIdle when 0.
	Idle time.Duration
	// BackfillTurn is DefaultBackfillTurn when 0.
	BackfillTurn time.Duration
	// LiveFilesTurn is DefaultLiveFilesTurn when 0.
	LiveFilesTurn time.Duration
	// Known is whether core took the session's row (report.Reporter.Sent). A
	// session it does not name, and of which core holds no file, is not read or sent: core
	// would answer 404 unknown-session. Nil takes every session as known.
	Known func(session string) bool
	// Rescan is called when core asks for a session's files (asked.go): it makes the next scan
	// read the ended sessions too. Nil waits for the scan that does.
	Rescan func()
	// Wrote, when set, is called at the end of each upload of a transcript's chunk or a file,
	// tried again included, with its bytes and whether core has it now (standing.go).
	Wrote func(live bool, bytes int64, ok bool)
	// Stands, when set, is called at the end of each pass that read core's states, with where the
	// live sessions' files and the ended ones' stand (standing.go).
	Stands func(live, ended Standing)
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
	states  map[string]coreState
	// stale is each session whose states in core are to be read again (reload): core said that
	// one is not what states has, or a person asks for the session's files. None of its files is
	// sent meanwhile.
	stale map[string]bool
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
	held map[string]bool
	// swept is each session core's retention swept, as last read at sweptAt (swept.go): none
	// of its files is sent while it has ended.
	swept   map[string]bool
	sweptAt time.Time
	// asked is each session core asks the files of, as last read at askedAt (asked.go);
	// askedFailed is whether that read failed.
	asked       map[string]*push
	askedAt     time.Time
	askedFailed bool
	// told is each session's count that core holds, null until it is read; tellAt is when core may be
	// told again, toldAt when it last was, and tellFailed whether that failed (unsent.go).
	told           map[string]registry.Unsent
	tellAt, toldAt time.Time
	tellFailed     bool
	// fullAt and unsendable are the last scan's Result.FullAt and Result.Unsendable.
	fullAt     time.Time
	unsendable map[string]int
	// next takes the newest scan when one is there and never waits: Run's scans during a pass.
	// Nil has none.
	next func() (discover.Result, bool)
	// ahead is a scan next gave that no pass has taken yet (peek).
	ahead *discover.Result
	// The pass's own: files is what it lists, of the newest scan it took (list, newer); an ended
	// session's file that changed after recent goes with the live ones; turn is when its backfill
	// ends; failed is the first failure of a live file, which the pass answers; stopped is what
	// ends the pass from within a wait of the backfill; sending is the key of the backfill's file
	// that is under way, which newer leaves to the next pass.
	files           []discover.File
	sending         string
	recent, turn    time.Time
	liveSpent       time.Duration // on the files that wait for the live files' turn (liveFile)
	inReady         bool          // sendReady runs: its own turn, not the live files'
	failed, stopped error
	// calm is when the backfill may write to core again after a slow or overloaded answer
	// (see answered); overload is the pause after the last 5xx or 429 in a row.
	calm     time.Time
	overload time.Duration
	// nextCommit is when the backfill may commit again (Options.CommitsPerMinute).
	nextCommit time.Time
	// dirty is whether done changed since it was last written to Options.DoneFile.
	dirty    bool
	seeded   bool
	lastSave time.Time
	// saved is Options.DoneFile as the last run left it, until core's states are read (seed).
	saved map[string]doneEntry
	// queue is the queued files (queue.go), and copies those with a copy, copied bytes together
	// (copy.go), as store has them but for the keys in changed. A nil store keeps them in memory only.
	// flushed is when the queue was last written.
	flushed time.Time
	// storeFailed and copiesFull are whether that was logged; opened is when this run read the queue,
	// and resumed whether resume had its turn.
	store                            *store
	queue                            map[string]int64
	copies                           map[string]discover.File
	copied                           int64
	changed                          map[string]bool
	storeFailed, copiesFull, resumed bool
	opened                           time.Time
	// on is whether core takes uploads; else its setting is asked at settingAt, and offFor is the logged
	// reason (setting.go). down is whether that is because core did not answer.
	// wanted is whether the setting was on when it was last read, by an earlier run too, and unsaved
	// whether the database has yet to take that.
	on, down, wanted, unsaved bool
	settingAt                 time.Time
	offFor                    string
	now                       func() time.Time
	sleep                     func(context.Context, time.Duration) error
	sent                      func(discover.File)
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
	if o.LiveFilesTurn <= 0 {
		o.LiveFilesTurn = DefaultLiveFilesTurn
	}
	if o.CopyMax <= 0 {
		o.CopyMax = DefaultCopyMax
	}
	if o.CopyTotal <= 0 {
		o.CopyTotal = DefaultCopyTotal
	}
	u := &Uploader{api: api, machine: machine, o: o, states: map[string]coreState{}, stale: map[string]bool{},
		done: map[string]stamp{}, unknown: map[string]time.Time{}, refused: map[string]time.Time{},
		refusedLive: map[string]stamp{}, held: map[string]bool{}, now: time.Now, sleep: sleepCtx, sent: func(discover.File) {}}
	u.readDone()
	u.openQueue()
	return u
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

// sessionOf is the session of a key.
func sessionOf(k string) string { id, _, _ := strings.Cut(k, "\x00"); return id }

var (
	// errAgain is a file to try at the next pass: core does not know its session yet, or its
	// state moved (the states are read again).
	errAgain = errors.New("try again at the next pass")
	// errTurnOver is an ended file's write that waits for a next pass: the pass's backfill
	// turn ended, or core is slow or overloaded past it (see yield).
	errTurnOver = errors.New("the backfill turn is over")
	// ErrUploadsOff is core's 409 uploads-off: its setting fleet_session_files_upload is off.
	// Nothing more is sent until it is on (allowed).
	ErrUploadsOff = errors.New("core refuses uploads (409 uploads-off)")
)

// settingsAttempts is how many times Enabled asks core on a transient failure.
const settingsAttempts = 5

// ReadSettings reads core's fleet settings (GET …/fleet-rotator/settings), and again on a
// transient failure, at most settingsAttempts times. fleetd reads them with it once, at start, for the
// uploads and the rotator's login capture (#9063); while uploads are off the uploader reads them again every settingEvery (setting.go). sleep is nil for a real wait.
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

// Run sends the files of each scan that comes on scans, the newest only, until ctx ends or scans
// is closed. While core takes no uploads (allowed) it only queues each scan's files. A failed pass
// waits, from 5 s up to 5 minutes.
func (u *Uploader) Run(ctx context.Context, scans <-chan discover.Result) {
	defer u.flush()
	defer u.save()
	u.next = func() (discover.Result, bool) {
		select {
		case scan, ok := <-scans:
			if !ok {
				u.next = nil // closed: Run's own read ends the run
			}
			return scan, ok
		default:
			return discover.Result{}, false
		}
	}
	pause := time.Duration(0)
	for {
		scan, ok := u.take()
		if !ok {
			select {
			case <-ctx.Done():
				return
			case scan, ok = <-scans:
				if !ok {
					return
				}
			}
		}
		files := u.scanned(scan)
		if !u.on {
			u.enqueue(files) // before core is asked, which can take minutes
			if !u.allowed(ctx) {
				if u.down {
					u.keepCopies(files)
				}
				continue
			}
		}
		err := u.Pass(ctx, files)
		if u.dirty && u.now().Sub(u.lastSave) >= saveEvery {
			u.save()
		}
		switch {
		case errors.Is(err, ErrUploadsOff):
			u.off("core refuses them (409 uploads-off)", nil)
			u.down = false
			u.wants(false)
		case err != nil && ctx.Err() == nil:
			pause = min(max(2*pause, 5*time.Second), 5*time.Minute)
			slog.Warn("fleetd: an upload pass failed; trying again", "after", pause, "err", err)
			u.keepCopies(files)
			if u.rest(ctx, pause) != nil {
				return
			}
		default:
			pause = 0
			if u.overload > 0 {
				u.keepCopies(files)
			}
		}
	}
}

// Pass sends what core lacks of files, those of the sessions core asks for first once the scan can
// answer for them, then the live sessions', and tells core where the asked ones stand (asked.go). It answers the first
// failure of a live file, or of the pass itself, that is not one to try at the next pass; an
// ended file's failure is logged only, so one bad old file never slows the live uploads. It
// answers ErrUploadsOff at once. A refusal of the credential (see credential) ends the pass
// and is its error, for a live file or an ended one.
func (u *Uploader) Pass(ctx context.Context, files []discover.File) error {
	defer u.flush()
	u.enqueue(files)
	if !u.loaded {
		if err := u.resume(ctx, files); err != nil {
			return fmt.Errorf("sending the files an earlier run queued: %w", err)
		}
		if err := u.load(ctx); err != nil {
			return fmt.Errorf("reading core's upload states: %w", err)
		}
	}
	u.list(files) // readAsked looks here for the files of a new one
	u.readSwept(ctx)
	u.readAsked(ctx)
	if err := u.reload(ctx); err != nil {
		return fmt.Errorf("reading core's upload states: %w", err)
	}
	u.list(files)
	u.prune(u.files)
	err := u.sendAll(ctx)
	if ctx.Err() == nil && !errors.Is(err, ErrUploadsOff) {
		u.answerAsked(ctx, u.files)
		u.tellUnsent(ctx, u.files)
		if u.o.Stands != nil {
			u.o.Stands(u.standing(u.files))
		}
	}
	u.enqueue(u.files)
	u.files = nil
	return err
}

// list makes files the pass's, each under the session core holds it under.
func (u *Uploader) list(files []discover.File) {
	u.recent = u.now().Add(-recentFor)
	u.files = append([]discover.File(nil), files...)
	for i := range u.files {
		u.files[i].SessionID = u.holder(u.files[i])
	}
}

// sendAll is Pass's sends, in the order of rank.
func (u *Uploader) sendAll(ctx context.Context) error {
	files := u.files // newer replaces u.files, and the backfill goes on with these
	u.order(files)
	u.failed, u.stopped, u.liveSpent = nil, nil, 0
	// The backfill's turn starts when the pass reaches it: the live uploads before it can take
	// longer than the turn, and would leave a busy machine's ended sessions unsent for good.
	u.turn = time.Time{}
	if err := u.sendReady(ctx, files); err != nil {
		return err
	}
	backfill := false
	for _, f := range files {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if f.Live {
			// A person waits for an asked session's answer: the pass ends as soon as a scan
			// can give it. The live files left are the next pass's.
			u.readAsked(ctx)
			if u.canAnswer() {
				break
			}
		}
		if !backfill && !u.first(f) {
			// The asked sessions' files are behind it: core hears of them before the turn, and
			// a push that waits for a newer scan leaves the turn to a next pass.
			backfill = true
			u.turn = u.now().Add(u.o.BackfillTurn)
			if u.answerAsked(ctx, files) {
				break
			}
		}
		if !u.first(f) {
			// The rest at the next pass, after the live sessions and the asked ones. No
			// ended file is opened or read for a turn that is over.
			if u.turnOver() || u.readAsked(ctx) {
				break
			}
			u.news(ctx)
		}
		err := u.stopped
		if err == nil {
			err = u.one(ctx, f)
		}
		if errors.Is(err, errTurnOver) {
			break // the turn ended, or core is slow or overloaded: the rest at a next pass
		}
		if err != nil {
			return err
		}
	}
	if u.stopped != nil && !errors.Is(u.stopped, errTurnOver) {
		return u.stopped
	}
	return u.failed
}

// sendReady sends the files of the asked sessions that the pass's scan can answer for, for
// askedTurn at most, and answers for them.
func (u *Uploader) sendReady(ctx context.Context, files []discover.File) error {
	u.inReady = true
	defer func() { u.inReady = false }()
	end := u.now().Add(askedTurn)
	found := false
	for _, f := range files {
		if !u.ready(f) {
			continue
		}
		found = true
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !u.now().Before(end) {
			return nil // the rest after the live files
		}
		if err := u.one(ctx, f); err != nil {
			return err
		}
	}
	if found {
		u.answerAsked(ctx, files)
	}
	return nil
}

// peek keeps the newest scan in ahead, if one is there, until take has it.
func (u *Uploader) peek() {
	if u.next == nil {
		return
	}
	if scan, ok := u.next(); ok {
		u.ahead = &scan
	}
}

// take is the newest scan no pass has had, if there is one.
func (u *Uploader) take() (discover.Result, bool) {
	u.peek()
	if u.ahead == nil {
		return discover.Result{}, false
	}
	scan := *u.ahead
	u.ahead = nil
	return scan, true
}

// news is newer, whose error ends the pass at the backfill's next file or write.
func (u *Uploader) news(ctx context.Context) {
	if u.stopped == nil {
		u.stopped = u.newer(ctx)
	}
}

// newer takes a scan that came during the backfill, if one did, and sends its files that go
// first, so a live session's new lines, and those of a session that ended meanwhile, do not wait
// for the turn to end. The turn is put off by the time that took. Its error ends the pass:
// errTurnOver when the next pass has to read core's states again, or to wait after a live file's
// failure.
func (u *Uploader) newer(ctx context.Context) error {
	if u.next == nil || u.failed != nil {
		return nil
	}
	scan, ok := u.take()
	if !ok {
		return nil
	}
	start := u.now()
	u.list(u.scanned(scan))
	u.prune(u.files)
	var first []discover.File
	for _, f := range u.files {
		if u.first(f) && key(f.SessionID, f.Path) != u.sending && !(u.liveFile(f) && u.liveOver()) {
			first = append(first, f)
		}
	}
	u.order(first)
	for _, f := range first {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if u.readAsked(ctx) || u.canAnswer() {
			return errTurnOver // as in sendAll: a person waits
		}
		if err := u.one(ctx, f); err != nil {
			return err
		}
	}
	u.turn = u.turn.Add(u.now().Sub(start))
	if u.failed != nil || len(u.stale) > 0 || u.answerAsked(ctx, u.files) {
		return errTurnOver
	}
	return nil
}

// one sends what core lacks of f. It answers only an error that ends the pass: errTurnOver, for
// an ended file whose write waits for a next pass, ErrUploadsOff, a refusal of the credential, or
// ctx's. Another failure is logged, and a live file's is kept in failed.
func (u *Uploader) one(ctx context.Context, f discover.File) error {
	if u.liveFile(f) {
		if u.liveOver() || u.inCore(f) {
			return nil // the rest at the next pass
		}
		defer func(start time.Time) { u.liveSpent += u.now().Sub(start) }(u.now())
	}
	if at, ok := u.unknown[f.SessionID]; ok && u.now().Sub(at) < unknownWait {
		return nil
	}
	if u.stale[f.SessionID] {
		return nil // the next pass reads core's states of it first
	}
	if !f.Live && !u.askedFor(f) && u.swept[f.SessionID] {
		return nil // core's retention deleted its uploads (#9617)
	}
	if u.o.Known != nil && !u.held[f.SessionID] && !u.askedFor(f) && !u.o.Known(f.SessionID) {
		return nil // core has no row of it yet: the reporter sends it first
	}
	k := key(f.SessionID, f.Path)
	if !f.Live {
		// Its session ended: an ended file waits refusedWait, not until it changes.
		delete(u.refusedLive, k)
	}
	if at, ok := u.refused[k]; ok && !f.Live && u.now().Sub(at) < refusedWait {
		return nil
	}
	if !u.first(f) {
		u.sending = k
		defer func() { u.sending = "" }()
	}
	var st stamp
	var err error
	if f.Transcript {
		st, err = u.transcript(ctx, f)
	} else {
		st, err = u.file(ctx, f)
	}
	if errors.Is(err, ErrUploadsOff) || errors.Is(err, errTurnOver) {
		return err
	}
	if err != nil && ctx.Err() != nil {
		return ctx.Err() // shutdown cut the pass short: no warning for it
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
	if refused(err) {
		u.dropCopy(k)
		u.flush()
	}
	if err != nil && !errors.Is(err, errAgain) {
		slog.Warn("fleetd: uploading a session file failed", "session", f.SessionID, "path", f.Path, "err", err)
		if credentialErr(err) {
			// Every other file of the pass sends the same credential: stop the pass, and
			// answer the error, so Run waits before the next pass, live file or ended.
			if u.failed != nil {
				return u.failed
			}
			return err
		}
		// A live file core refused for good is logged, not the pass's error, so Run's
		// pause does not grow for every other session.
		if u.failed == nil && f.Live && !refused(err) {
			u.failed = err
		}
	}
	return nil
}

// holder is the session f goes up under: the first of f.Sessions that core holds f under, so
// a paste core holds is not sent again under another session; else f.SessionID.
func (u *Uploader) holder(f discover.File) string {
	for _, id := range f.Sessions {
		if _, ok := u.states[key(id, f.Path)]; ok {
			return id
		}
	}
	return f.SessionID
}

// load reads core's states of every file of the machine's sessions, once a run: on a machine with
// tens of thousands of files that takes minutes.
func (u *Uploader) load(ctx context.Context) error {
	states, err := u.read(ctx, "")
	if err != nil {
		return err
	}
	u.states, u.loaded = states, true
	if !u.seeded {
		u.seeded = true
		u.seed()
	}
	return nil
}

// reload reads core's states of the stale sessions' files again, and of no other's. A core from
// before the filter lists every session's for each: its first list then serves them all.
func (u *Uploader) reload(ctx context.Context) error {
	for id := range u.stale {
		states, err := u.read(ctx, id)
		if err != nil {
			return err
		}
		for k := range states {
			if sessionOf(k) != id {
				u.states = states
				clear(u.stale)
				return nil
			}
		}
		maps.DeleteFunc(u.states, func(k string, _ coreState) bool { return sessionOf(k) == id })
		maps.Copy(u.states, states)
		delete(u.stale, id)
	}
	return nil
}

// read is core's states of the session's files, or of every session's when it is "".
func (u *Uploader) read(ctx context.Context, session string) (map[string]coreState, error) {
	states := map[string]coreState{}
	var after int64
	for {
		var list []registry.FileState
		var more bool
		err := u.retry(ctx, true, func() (err error) {
			list, more, err = u.api.Files(ctx, u.machine, session, after, pageSize)
			return err
		})
		if err != nil {
			return nil, err
		}
		for _, s := range list {
			after = max(after, s.ID)
			u.held[s.SessionID] = true
			states[key(s.SessionID, s.Path)] = stateOf(s)
		}
		if !more || len(list) == 0 {
			return states, nil
		}
	}
}

// prune drops what the uploader keeps of a file or a session that files no longer lists.
func (u *Uploader) prune(files []discover.File) {
	keys := make(map[string]bool, len(files))
	sessions := map[string]bool{}
	for _, f := range files {
		keys[key(f.SessionID, f.Path)] = true
		sessions[f.SessionID] = true
	}
	for k := range u.done {
		if !keys[k] {
			delete(u.done, k)
			u.dirty = true
		}
	}
	// An asked session's stay: the scan can be from before it, and they were read just now.
	asked := func(session string) bool { return u.asked[session] != nil }
	for k := range u.states {
		if !keys[k] && !asked(sessionOf(k)) {
			delete(u.states, k)
		}
	}
	for k := range u.refused {
		if !keys[k] {
			delete(u.refused, k)
		}
	}
	for k := range u.refusedLive {
		if !keys[k] {
			delete(u.refusedLive, k)
		}
	}
	for s := range u.unknown {
		if !sessions[s] {
			delete(u.unknown, s)
		}
	}
	for s := range u.held {
		if !sessions[s] && !asked(s) {
			delete(u.held, s)
		}
	}
	for s := range u.stale {
		if !sessions[s] && !asked(s) {
			delete(u.stale, s)
		}
	}
}

// markDone keeps that all of the file of k was in core at st, and takes it off the queue.
func (u *Uploader) markDone(k string, st stamp) {
	session, path, _ := strings.Cut(k, "\x00")
	u.unqueue(queueKey(session, path))
	if u.now().Sub(u.flushed) >= flushEvery {
		u.flush()
	}
	if d, ok := u.done[k]; !ok || d != st {
		u.done[k] = st
		u.dirty = true
	}
}

// doneEntry is one file of Options.DoneFile: its stat when all of it was in core, and core's
// state of it then.
type doneEntry struct {
	Size       int64  `json:"size"`
	MTimeNS    int64  `json:"mtime_ns"`
	Ino        uint64 `json:"ino"`
	Generation int64  `json:"generation"`
	Uploaded   int64  `json:"uploaded_bytes"`
	SHA256     string `json:"file_sha256,omitempty"`
}

func entryOf(st stamp, s coreState) doneEntry {
	e := doneEntry{Size: st.size, MTimeNS: st.mtime.UnixNano(), Ino: st.ino, Generation: s.generation,
		Uploaded: s.uploaded}
	if s.hasSHA {
		e.SHA256 = hex.EncodeToString(s.sha[:])
	}
	return e
}

// coreState is what the uploader keeps of core's state of one file: the fields it reads, and
// the digests as bytes, in one value with no pointer. The session id and path are in its key.
// sha holds the one digest a file has: core's schema gives a transcript no file digest
// (fleet_session_files' CHECK), and core writes chunks for transcripts only.
type coreState struct {
	generation, uploaded int64
	sha                  [sha256.Size]byte
	// hasSHA: sha is the file's digest. hasLast: lastOffset, lastSize and sha are core's last
	// chunk. lastOK: that chunk's digest was one; no bytes match one that was not.
	hasSHA, hasLast, lastOK bool
	lastOffset, lastSize    int64
}

func stateOf(s registry.FileState) coreState {
	c := coreState{generation: s.Generation, uploaded: s.UploadedBytes}
	if l := s.LastChunk; l != nil {
		c.hasLast, c.lastOffset, c.lastSize = true, l.Offset, l.Size
		c.sha, c.lastOK = digestOf(l.SHA256)
	} else if s.FileSHA256 != nil {
		c.sha, c.hasSHA = digestOf(*s.FileSHA256)
	}
	return c
}

// digestOf is a hex SHA-256 as bytes, and whether it is one.
func digestOf(h string) ([sha256.Size]byte, bool) {
	var d [sha256.Size]byte
	if hex.DecodedLen(len(h)) != len(d) {
		return d, false
	}
	_, err := hex.Decode(d[:], []byte(h))
	return d, err == nil
}

func (e doneEntry) stamp() stamp {
	return stamp{size: e.Size, mtime: time.Unix(0, e.MTimeNS), ino: e.Ino}
}

// doneFile is Options.DoneFile's JSON: each file's doneEntry, by key.
type doneFile struct {
	Files map[string]doneEntry `json:"files"`
}

// readDone reads Options.DoneFile, for seed and for the queue until core's states are read.
func (u *Uploader) readDone() {
	if u.o.DoneFile == "" {
		return
	}
	b, err := os.ReadFile(u.o.DoneFile)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("fleetd: reading the uploaded files' stats failed; every file is read again", "err", err)
		}
		return
	}
	var kept doneFile
	if err := json.Unmarshal(b, &kept); err != nil {
		slog.Warn("fleetd: the uploaded files' stats do not parse; every file is read again", "err", err)
		return
	}
	u.saved = kept.Files
}

// seed takes the files Options.DoneFile names as done when core's state of each is still what
// it was when the file was written: a file whose stat has not changed since is not read.
func (u *Uploader) seed() {
	for k, e := range u.saved {
		if s, ok := u.states[k]; ok && entryOf(e.stamp(), s) == e {
			u.done[k] = e.stamp()
		}
	}
	u.saved = nil
}

// save writes done, with core's state of each file, to Options.DoneFile when it changed.
func (u *Uploader) save() {
	if u.o.DoneFile == "" || !u.dirty {
		return
	}
	out := doneFile{Files: make(map[string]doneEntry, len(u.done))}
	for k, st := range u.done {
		if s, ok := u.states[k]; ok {
			out.Files[k] = entryOf(st, s)
		}
	}
	b, err := json.Marshal(out)
	if err == nil {
		err = statefile.Write(u.o.DoneFile, b)
	}
	if err != nil {
		slog.Warn("fleetd: writing the uploaded files' stats failed", "err", err)
		return
	}
	u.dirty, u.lastSave = false, u.now()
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
// is gone, became a symlink or is no longer regular since the scan is skipped, with no stat.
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
func (u *Uploader) transcript(ctx context.Context, f discover.File) (stamp, error) {
	h, st, ok, err := u.open(f)
	if !ok || err != nil {
		return st, err
	}
	defer h.Close()
	k := key(f.SessionID, f.Path)
	s, known := u.states[k]
	gen, off := s.generation, s.uploaded
	if known && u.rewritten(h, st.size, s) {
		gen, off = s.generation+1, 0
		slog.Info("fleetd: a transcript shrank or was rewritten; sending it again as a new generation",
			"session", f.SessionID, "path", f.Path, "generation", gen)
	}
	// An asked session's process has ended: its last line is as long as it gets.
	endedIdle := !f.Live && (u.askedFor(f) || u.now().Sub(st.mtime) >= u.o.Idle)
	told := false
	for off < st.size {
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
		if err := u.wait(ctx, f); err != nil {
			return st, err // the rest at a next pass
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
		u.states[k] = stateOf(next)
		off += cut
	}
	u.markDone(k, st)
	return st, nil
}

// rewritten is whether the file is not what core holds: shorter than core's bytes, or other
// bytes where core's last chunk is.
func (u *Uploader) rewritten(h *os.File, size int64, s coreState) bool {
	if size < s.uploaded {
		return true
	}
	if !s.hasLast {
		return false
	}
	b, err := readAt(h, s.lastOffset, s.lastSize)
	return err == nil && (int64(len(b)) != s.lastSize || !s.lastOK || sha256.Sum256(b) != s.sha)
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
	k := key(f.SessionID, f.Path)
	h, st, ok, err := u.open(f)
	if err != nil {
		return st, err
	}
	var body []byte
	if ok {
		defer h.Close()
		if st.size == 0 || st.size > discover.DefaultFileMax {
			u.dropCopy(k) // it is not what the file is
			u.flush()
			return st, nil
		}
		if body, err = readAt(h, 0, st.size); err != nil {
			return st, err
		}
	} else {
		if st != (stamp{}) {
			return st, nil // unchanged since core took or refused it
		}
		if body, st, ok = u.fromCopy(f); !ok {
			return st, nil
		}
	}
	raw := sha256.Sum256(body)
	digest := hex.EncodeToString(raw[:])
	if s, known := u.states[k]; known && s.hasSHA && s.sha == raw {
		u.markDone(k, st)
		return st, nil
	}
	if err := u.wait(ctx, f); err != nil {
		return st, err
	}
	u.sent(f)
	next, err := u.send(ctx, f, registry.Begin{Path: f.Path, MediaType: f.MediaType,
		Size: int64(len(body)), SHA256: digest}, body)
	if err != nil {
		return st, err
	}
	u.states[k] = stateOf(next)
	u.markDone(k, st)
	return st, nil
}

// send uploads body as b and answers the file's state: begin, PUT, commit, all tried again
// on a transient failure. A chunk core holds already is not PUT again. An ended session's
// bytes wait for the rate once, after core began their upload, so a refused begin costs no
// wait, and its commit waits for Options.CommitsPerMinute. An ended session's write that core
// answers with a 5xx or a 429 is not tried again in place: the backfill waits (see answered).
func (u *Uploader) send(ctx context.Context, f discover.File, b registry.Begin, body []byte) (registry.FileState, error) {
	delete(u.unknown, f.SessionID)
	var out registry.FileState
	ahead := u.first(f)
	waited := ahead || u.o.Rate <= 0
	recorded := false
	err := u.retry(ctx, ahead, func() error {
		start := u.now()
		began, err := u.api.BeginUpload(ctx, u.machine, f.SessionID, b)
		u.answered(u.now().Sub(start), err)
		if err != nil {
			return err
		}
		recorded = began.Recorded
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
			if err := u.pause(ctx, time.Duration(int64(len(body))*int64(time.Second)/u.o.Rate)); err != nil {
				return err
			}
		}
		if err := u.api.PutBytes(ctx, *began.Upload, body); err != nil {
			u.answered(0, err) // a PUT's time follows its size: only its overload counts
			return err
		}
		if !ahead {
			// Waited once: a newer scan's live commits in the pause put nextCommit off again, and
			// a session that keeps writing would hold this one back for good.
			if wait := u.nextCommit.Sub(u.now()); wait > 0 {
				if err := u.pause(ctx, wait); err != nil {
					return err
				}
			}
		}
		start = u.now()
		out, err = u.api.CommitUpload(ctx, u.machine, f.SessionID, registry.Commit{Path: b.Path,
			Generation: b.Generation, Offset: b.Offset, UploadID: began.Upload.UploadID})
		u.answered(u.now().Sub(start), err)
		if u.o.CommitsPerMinute > 0 {
			u.nextCommit = u.now().Add(time.Minute / time.Duration(u.o.CommitsPerMinute))
		}
		return err
	})
	if !recorded {
		u.wrote(ctx, f, b.Size, err)
	}
	if !ahead && overloaded(err) {
		return out, errAgain // at a next pass, once core is calm
	}
	var p *registry.ProblemError
	if errors.As(err, &p) {
		switch p.Reason {
		case "uploads-off":
			return out, ErrUploadsOff
		case "unknown-session":
			u.unknown[f.SessionID] = u.now()
			return out, errAgain
		case "offset-mismatch", "chunk-differs":
			u.stale[f.SessionID] = true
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

// retry runs do, and again on a transient failure, at most attempts times. It waits 1 s, then
// twice as long each time, or the answer's Retry-After when that is longer, up to
// liveRetryAfterMax. With live false, an overloaded answer (see overloaded) is not tried again.
func (u *Uploader) retry(ctx context.Context, live bool, do func() error) error {
	var err error
	for i := 0; i < attempts; i++ {
		if err = do(); err == nil || !transient(ctx, err) || !live && overloaded(err) {
			return err
		}
		if i < attempts-1 {
			wait := time.Duration(1<<i) * time.Second
			var p *registry.ProblemError
			if errors.As(err, &p) && p.RetryAfter > wait {
				wait = min(p.RetryAfter, liveRetryAfterMax)
			}
			if serr := u.sleep(ctx, wait); serr != nil {
				return serr
			}
		}
	}
	return err
}

// overloaded is core's (or the blob store's) answer that it has too much to do: a 5xx or a 429.
func overloaded(err error) bool {
	var p *registry.ProblemError
	return errors.As(err, &p) && (p.Status >= 500 || p.Status == 429)
}

// answered holds the backfill back after one of core's answers that took d: until slowFactor
// times d has passed when d is at least slowAnswer, and after an overloaded answer for a
// pause that doubles with each one in a row, from overloadMin up to overloadMax, or for its
// Retry-After (up to retryAfterMax) when that is longer. A live file's writes never wait for
// it.
func (u *Uploader) answered(d time.Duration, err error) {
	end := u.now()
	if overloaded(err) {
		u.overload = min(max(2*u.overload, overloadMin), overloadMax)
		wait := u.overload
		var p *registry.ProblemError
		if errors.As(err, &p) {
			wait = max(wait, min(p.RetryAfter, retryAfterMax))
		}
		if end.Add(wait).After(u.calm) {
			u.calm = end.Add(wait)
		}
		slog.Info("fleetd: core is overloaded; the backfill of ended sessions waits", "for", wait, "err", err)
		return
	}
	if err == nil {
		u.overload = 0
	}
	if d >= slowAnswer && end.Add(slowFactor*d).After(u.calm) {
		u.calm = end.Add(slowFactor * d)
	}
}

// wait is yield for an ended file's next write, which is checked first: a file that needs no
// write does not wait. It answers errTurnOver when the write waits for a next pass, for a newly
// asked session's files too. A file that goes first never waits.
func (u *Uploader) wait(ctx context.Context, f discover.File) error {
	if u.first(f) {
		return nil
	}
	if u.readAsked(ctx) {
		return errTurnOver
	}
	u.news(ctx)
	if u.stopped != nil {
		return errTurnOver
	}
	ok, err := u.yield(ctx)
	if err != nil {
		return err
	}
	if !ok || u.stopped != nil {
		return errTurnOver
	}
	return nil
}

// yield waits until the backfill may write again (see answered). It answers false, at once,
// when the pass's backfill turn ends first: the rest waits for a next pass.
func (u *Uploader) yield(ctx context.Context) (bool, error) {
	if u.turnOver() {
		return false, nil
	}
	if now := u.now(); now.Before(u.calm) {
		if err := u.pause(ctx, u.calm.Sub(now)); err != nil {
			return false, err
		}
	}
	return true, nil
}

// pause is the backfill's sleep of d, which sends a newer scan's first files as they come.
func (u *Uploader) pause(ctx context.Context, d time.Duration) error {
	if u.next == nil {
		return u.sleep(ctx, d)
	}
	for end := u.now().Add(d); ; {
		left := end.Sub(u.now())
		if left <= 0 {
			return nil
		}
		if err := u.sleep(ctx, min(left, newsEvery)); err != nil {
			return err
		}
		if u.news(ctx); u.stopped != nil {
			return nil // the pass ends; a write that waits here for its rate or commit time still goes
		}
	}
}

// turnOver is whether the pass's backfill turn is over: it ended, or core is slow or overloaded
// past it (see answered).
func (u *Uploader) turnOver() bool { return !u.now().Before(u.turn) || u.calm.After(u.turn) }
