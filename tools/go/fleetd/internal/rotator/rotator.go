// Package rotator reads each live session's transcript for credential events and sends them
// to core (#7988, spec 2026-11-26-fleet-session-registry-and-rotator-design §6.4), and
// moves a config dir to the pool's next Claude login when its login hits a rate limit
// (#7989, §6.6). It calls core's lease, event and rotation routes (#7984).
//
// It never logs a token or a login. The login is read only into memory: from core's lease
// answer, and from .credentials.json for a write-back. Its own files (the state and the
// pending releases) hold ids, epochs and a SHA-256 of a login, never the login.
package rotator

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/claudecreds"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

const (
	// WriteBackTimeout bounds the write-back inside Claude Code's locks: below the 15 s stale
	// time of .storage-write.lock (spec §6.6 step 3).
	WriteBackTimeout = 10 * time.Second
	// RotateEvery: at most one lease attempt a minute per config dir (spec §6.6).
	RotateEvery = time.Minute
	// RenewEvery is how often a held lease is renewed; core ends one after 24 hours.
	RenewEvery = time.Hour
	// NoRecoveryWait is the wait when no login is usable and core names no recovers_at.
	NoRecoveryWait = 10 * time.Minute
	// DefaultCooldown is a rate limit's cooldown when the entry names no reset: the agent's
	// DEFAULT_COOLDOWN_MS (agent/src/harness/credentialErrors.ts).
	DefaultCooldown = time.Minute
	// SwapGrace: an entry written this soon after a login went in is the login before's (a
	// request in flight during the rename).
	SwapGrace = 10 * time.Second

	// cooldownMax keeps a rate limit's until inside core's 7 days.
	cooldownMax = 7*24*time.Hour - time.Minute
	outboxMax   = 1000
	retryMin    = 10 * time.Second
	retryMax    = 10 * time.Minute
	giveUp      = 24 * time.Hour
	historyMax  = 4
)

var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// Options configure a Rotator.
type Options struct {
	Core       Core
	ConfigDirs []string
	// StateDir holds each config dir's state and pending-release files (0700, files 0600).
	StateDir string
	// Home is the user's home: ~/.claude's oauthAccount is in ~/.claude.json, another config
	// dir's in <dir>/.claude.json (Claude Code 2.1.332's code: join(CLAUDE_CONFIG_DIR ||
	// home, ".claude.json")).
	Home string
	// NoRotate: never lease a login and never write .credentials.json or .claude.json.
	// Events are still sent, and a lease an earlier run holds is still written back and
	// renewed.
	NoRotate bool
	// Now is time.Now unless a test sets it.
	Now func() time.Time
}

type tailOf struct {
	path string
	t    *claudecreds.Tail
}

// item is one call to core that is sent again on a transient failure.
type item struct {
	what        string
	send        func(ctx context.Context) error
	first, next time.Time
	tries       int
}

// dir is one config dir's state.
type dir struct {
	path, homeJSON, statePath, pendingPath string

	st       dirState
	pending  []Held
	verified bool // the lease was renewed or written back since start
	stamp    claudecreds.LoginStamp
	// lastExtend is the lease's last renew or write-back.
	lastExtend time.Time
	needRenew  bool
	history    []heldLease

	wantRotate  bool
	coolUntil   time.Time // the current login's rate limit ends
	waitUntil   time.Time // no login is usable until then
	lastAttempt time.Time
	relet       bool // the lease ended: lease again and install over the old login

	tails  map[string]*tailOf
	logged map[string]bool
}

// Rotator is driven by Step, from one goroutine. It is not safe for concurrent use.
type Rotator struct {
	o       Options
	dirs    []*dir
	outbox  []*item
	missing bool
}

// New loads each config dir's state.
func New(o Options) (*Rotator, error) {
	if o.Now == nil {
		o.Now = time.Now
	}
	if err := os.MkdirAll(o.StateDir, 0o700); err != nil {
		return nil, err
	}
	r := &Rotator{o: o}
	for _, p := range o.ConfigDirs {
		d := &dir{path: p, statePath: statePath(o.StateDir, p), pendingPath: pendingPath(o.StateDir, p),
			homeJSON: filepath.Join(p, ".claude.json"), tails: map[string]*tailOf{}, logged: map[string]bool{}}
		if o.Home != "" && filepath.Clean(p) == filepath.Join(o.Home, ".claude") {
			d.homeJSON = filepath.Join(o.Home, ".claude.json")
		}
		if err := readJSON(d.statePath, &d.st); err != nil {
			return nil, err
		}
		if err := readJSON(d.pendingPath, &d.pending); err != nil {
			return nil, err
		}
		d.st.ConfigDir = p
		if d.st.Lease != nil {
			d.history = []heldLease{*d.st.Lease}
		}
		r.dirs = append(r.dirs, d)
	}
	return r, nil
}

// Run steps at once, on each new set of rows and every interval, until ctx ends.
func (r *Rotator) Run(ctx context.Context, rows <-chan []discover.Row, interval time.Duration) {
	defer r.Close()
	tick := time.NewTicker(interval)
	defer tick.Stop()
	var last []discover.Row
	r.Step(ctx, last)
	for {
		select {
		case <-ctx.Done():
			return
		case last = <-rows:
		case <-tick.C:
		}
		r.Step(ctx, last)
	}
}

// Close closes every transcript.
func (r *Rotator) Close() {
	for _, d := range r.dirs {
		for id, t := range d.tails {
			_ = t.t.Close()
			delete(d.tails, id)
		}
	}
}

// Step does one pass over every config dir: the pending releases, the lease's upkeep, the
// transcripts' new lines, the calls to send again, then a rotation where one is due.
func (r *Rotator) Step(ctx context.Context, rows []discover.Row) {
	byDir := map[string][]discover.Row{}
	for _, row := range rows {
		byDir[row.ConfigDir] = append(byDir[row.ConfigDir], row)
	}
	for _, d := range r.dirs {
		r.retryPending(ctx, d)
		r.resume(ctx, d)
		r.upkeep(ctx, d)
		r.readTails(d, byDir[d.path])
	}
	r.flush(ctx)
	if r.o.NoRotate {
		return
	}
	for _, d := range r.dirs {
		if d.st.Lease == nil {
			r.maybeInstall(ctx, d)
		} else {
			r.maybeRotate(ctx, d)
		}
	}
	// The rotations just recorded, and the releases' follow-ups, go out now.
	r.flush(ctx)
}

func (r *Rotator) now() time.Time { return r.o.Now() }

func (d *dir) once(key string, log func()) {
	if !d.logged[key] {
		d.logged[key] = true
		log()
	}
}

func (d *dir) save() {
	if err := writeJSON(d.statePath, d.st); err != nil {
		slog.Error("fleetd: writing the rotator's state failed", "config_dir", d.path, "err", err)
	}
}

func (d *dir) savePending() {
	if err := writePending(d.pendingPath, d.pending); err != nil {
		slog.Error("fleetd: writing the leases to release failed", "config_dir", d.path, "err", err)
	}
}

// ok notes a call that reached core's rotator routes.
func (r *Rotator) ok() { r.missing = false }

// failed logs a failed call: a route core does not have yet once, the rest each time.
func (r *Rotator) failed(d *dir, what string, err error) {
	if errors.Is(err, registry.ErrRouteMissing) {
		if !r.missing {
			r.missing = true
			slog.Warn("fleetd: rotator routes not on this server yet (core answered 404 with no reason); the registry goes on, and fleetd tries the rotator again at each scan")
		}
		return
	}
	slog.Warn("fleetd: "+what+" failed", "config_dir", d.path, "err", err)
}

// gone tells whether core says the lease is not this machine's at that epoch any more.
func gone(err error) bool {
	switch reasonOf(err) {
	case "lease-stale", "unknown-credential":
		return true
	}
	return false
}

// release ends a lease. When core cannot be reached, the lease goes into the dir's 0600
// pending file, released at each Step and before any new lease for the dir (spec §6.6
// step 3).
func (r *Rotator) release(ctx context.Context, d *dir, h Held) {
	err := r.o.Core.Release(ctx, h)
	if err == nil || gone(err) {
		r.ok()
		return
	}
	r.failed(d, "releasing a lease", err)
	d.pending = append(d.pending, h)
	d.savePending()
}

func (r *Rotator) retryPending(ctx context.Context, d *dir) {
	if len(d.pending) == 0 {
		return
	}
	var keep []Held
	for _, h := range d.pending {
		err := r.o.Core.Release(ctx, h)
		if err == nil || gone(err) {
			r.ok()
			slog.Info("fleetd: released a lease left from before", "config_dir", d.path, "credential", h.CredentialID)
			continue
		}
		r.failed(d, "releasing a pending lease", err)
		keep = append(keep, h)
	}
	if len(keep) != len(d.pending) {
		d.pending = keep
		d.savePending()
	}
}

// resume finishes a rotation a stop cut short, and checks the dir's lease with core once.
func (r *Rotator) resume(ctx context.Context, d *dir) {
	if d.st.Next != nil {
		login, err := claudecreds.ReadLogin(d.path)
		if err == nil && loginHash(login) == d.st.NextLogin {
			// The new login is in the file: the rotation got past its rename.
			if d.st.Lease != nil {
				d.pending = append(d.pending, d.st.Lease.Held)
			}
			n := *d.st.Next
			n.Since = r.now()
			d.st.Lease = &n
			d.history = append(d.history, n)
		} else {
			d.pending = append(d.pending, d.st.Next.Held)
		}
		d.st.Next, d.st.NextLogin = nil, ""
		d.save()
		d.savePending()
		r.retryPending(ctx, d)
	}
	if d.st.Lease == nil || d.verified {
		return
	}
	epoch, err := r.o.Core.Renew(ctx, d.st.Lease.Held)
	switch {
	case err == nil:
		r.ok()
		d.st.Lease.Epoch = epoch
		d.verified, d.lastExtend = true, r.now()
		// A zero stamp reads as a change: the login is written back once at start.
		d.stamp = claudecreds.LoginStamp{}
		d.save()
	case gone(err):
		r.leaseLost(d)
	default:
		r.failed(d, "checking the lease", err)
	}
}

// leaseLost forgets a lease core says has ended. fleetd then leases again and installs
// the new login over the old one, unless the dir now holds a login of another account
// (a person's /login), which it leaves as it is.
func (r *Rotator) leaseLost(d *dir) {
	if d.st.Lease == nil {
		return
	}
	slog.Warn("fleetd: core says the config dir's lease has ended (lease-stale); fleetd stops using it",
		"config_dir", d.path, "credential", d.st.Lease.CredentialID)
	account := d.st.Lease.AccountUUID
	d.st.Lease, d.verified, d.history, d.wantRotate = nil, false, nil, false
	d.save()
	if r.o.NoRotate {
		return
	}
	if noLogin(d.path) || fileAccount(d.path) == account {
		d.relet = true
	}
}

// fileAccount is the dir's claudeAiOauth.accountUuid, or "".
func fileAccount(dir string) string {
	login, err := claudecreds.ReadLogin(dir)
	if err != nil {
		return ""
	}
	var a loginAccount
	_ = json.Unmarshal(login, &a)
	return a.AccountUUID
}

// upkeep writes the login back after each refresh by Claude Code and renews the lease.
func (r *Rotator) upkeep(ctx context.Context, d *dir) {
	if !d.verified || d.st.Lease == nil {
		return
	}
	changed, stamp, err := claudecreds.LoginChanged(d.path, d.stamp)
	if err != nil {
		d.once("no-login", func() {
			slog.Warn("fleetd: the config dir's login does not read; nothing is written back", "config_dir", d.path, "err", err)
		})
	} else if changed {
		login, err := claudecreds.ReadLogin(d.path)
		if err != nil {
			return
		}
		if !r.writeBack(ctx, d, login) {
			return
		}
		d.stamp = stamp
	}
	if d.st.Lease == nil || (!d.needRenew && r.now().Sub(d.lastExtend) < RenewEvery) {
		return
	}
	epoch, err := r.o.Core.Renew(ctx, d.st.Lease.Held)
	switch {
	case err == nil:
		r.ok()
		d.st.Lease.Epoch, d.lastExtend, d.needRenew = epoch, r.now(), false
		d.save()
	case gone(err):
		r.leaseLost(d)
	default:
		r.failed(d, "renewing the lease", err)
	}
}

// writeBack sends the live login to the leased row, and says whether core took it.
func (r *Rotator) writeBack(ctx context.Context, d *dir, login json.RawMessage) bool {
	c, cancel := context.WithTimeout(ctx, WriteBackTimeout)
	epoch, err := r.o.Core.WriteBack(c, d.st.Lease.Held, login)
	cancel()
	switch {
	case err == nil:
		r.ok()
		d.st.Lease.Epoch, d.lastExtend = epoch, r.now()
		d.save()
		return true
	case gone(err):
		r.leaseLost(d)
	case reasonOf(err) == "another-account":
		// A person logged the dir in to another account: that login is theirs.
		slog.Warn("fleetd: the config dir now holds a login of another account; fleetd releases its lease and leaves the login as it is",
			"config_dir", d.path, "credential", d.st.Lease.CredentialID)
		h := d.st.Lease.Held
		d.st.Lease, d.verified, d.history, d.wantRotate = nil, false, nil, false
		d.save()
		r.release(ctx, d, h)
	default:
		r.failed(d, "writing the login back", err)
	}
	return false
}

// readTails polls each live session's transcript in the dir and queues its events.
func (r *Rotator) readTails(d *dir, rows []discover.Row) {
	live := map[string]bool{}
	for _, row := range rows {
		if row.TranscriptPath == "" {
			continue
		}
		live[row.SessionID] = true
		t := d.tails[row.SessionID]
		if t == nil || t.path != row.TranscriptPath {
			if t != nil {
				_ = t.t.Close()
			}
			// A new Tail starts at the file's end: only lines written from now on count.
			t = &tailOf{path: row.TranscriptPath, t: claudecreds.NewTail(row.TranscriptPath)}
			d.tails[row.SessionID] = t
		}
		events, err := t.t.Poll()
		for _, ev := range events {
			r.event(d, row.SessionID, ev)
		}
		if err != nil {
			slog.Warn("fleetd: reading a transcript failed", "session", row.SessionID, "err", err)
		}
	}
	for id, t := range d.tails {
		if !live[id] {
			_ = t.t.Close()
			delete(d.tails, id)
		}
	}
}

// credAt is the lease whose login was in the dir when the entry was written.
func (d *dir) credAt(ts time.Time) *heldLease {
	for i := len(d.history) - 1; i >= 0; i-- {
		h := d.history[i]
		if ts.IsZero() || h.Since.IsZero() || !ts.Before(h.Since.Add(SwapGrace)) || i == 0 && !ts.Before(h.Since) {
			return &d.history[i]
		}
	}
	return nil
}

// epochOf is the row's health epoch as core last answered it.
func (d *dir) epochOf(id string, fallback int) int {
	if d.st.Lease != nil && d.st.Lease.CredentialID == id {
		return d.st.Lease.Epoch
	}
	for i := len(d.history) - 1; i >= 0; i-- {
		if d.history[i].CredentialID == id {
			return d.history[i].Epoch
		}
	}
	return fallback
}

// event queues one transcript event for POST /events. A transient one is dropped (spec
// §6.4). A rate limit of the dir's current login asks for a rotation.
func (r *Rotator) event(d *dir, sessionID string, ev claudecreds.Event) {
	if ev.Kind == claudecreds.KindTransient || !uuidPattern.MatchString(ev.UUID) {
		return
	}
	cred := d.credAt(ev.Timestamp)
	if cred == nil {
		d.once("no-lease-events", func() {
			slog.Info("fleetd: a credential event in a config dir where fleetd holds no lease is not sent", "config_dir", d.path)
		})
		return
	}
	session := ev.SessionID
	if !uuidPattern.MatchString(session) {
		session = sessionID
	}
	if !uuidPattern.MatchString(session) {
		session = ""
	}
	id, epoch := cred.CredentialID, cred.Epoch
	until := ev.Reset
	if ev.Kind == claudecreds.KindRateLimit && until.IsZero() {
		until = r.now().Add(DefaultCooldown)
	}
	if ev.Kind == claudecreds.KindRateLimit && d.st.Lease != nil && id == d.st.Lease.CredentialID {
		d.wantRotate = true
		if until.After(d.coolUntil) {
			d.coolUntil = until
		}
		slog.Info("fleetd: the config dir's login hit a rate limit", "config_dir", d.path, "session", session,
			"credential", id, "until", until.UTC().Format(time.RFC3339), "reset_source", string(ev.ResetSource))
	}
	body := EventBody{EntryUUID: ev.UUID, SessionID: session, CredentialID: id, Kind: string(ev.Kind),
		Reason: reason(ev)}
	if ev.Kind == claudecreds.KindRateLimit {
		body.ResetSource = string(ev.ResetSource)
	}
	r.enqueue("sending a credential event", func(ctx context.Context) error {
		b := body
		b.Epoch = d.epochOf(id, epoch)
		if ev.Kind == claudecreds.KindRateLimit {
			// Core takes an until from now to 7 days on.
			now := r.now()
			u := until
			if u.Before(now.Add(time.Second)) {
				u = now.Add(time.Second)
			}
			if u.After(now.Add(cooldownMax)) {
				u = now.Add(cooldownMax)
			}
			s := u.UTC().Format(time.RFC3339)
			b.Until = &s
		}
		dup, err := r.o.Core.Event(ctx, b)
		if err == nil && !dup && d.st.Lease != nil && d.st.Lease.CredentialID == id {
			d.needRenew = true // the row's health epoch may have moved on
		}
		return err
	})
}

// reason is the event's category, its apiError, and its text (at most 500 bytes).
func reason(ev claudecreds.Event) string {
	s := ev.Category
	if ev.APIError != "" {
		s += " (" + ev.APIError + ")"
	}
	if ev.Text != "" {
		s += ": " + ev.Text
	}
	return s
}

func (r *Rotator) enqueue(what string, send func(context.Context) error) {
	now := r.now()
	if len(r.outbox) >= outboxMax {
		slog.Warn("fleetd: too many calls to core wait; the oldest is dropped", "what", r.outbox[0].what)
		r.outbox = r.outbox[1:]
	}
	r.outbox = append(r.outbox, &item{what: what, send: send, first: now, next: now})
}

// flush sends each queued call that is due. A transient failure is sent again with
// backoff, for up to a day; core keeps one event per entry uuid, so a repeat is safe.
func (r *Rotator) flush(ctx context.Context) {
	var keep []*item
	for _, it := range r.outbox {
		now := r.now()
		if now.Before(it.next) {
			keep = append(keep, it)
			continue
		}
		err := it.send(ctx)
		if err == nil {
			r.ok()
			continue
		}
		if !transient(err) {
			slog.Warn("fleetd: "+it.what+" failed; core refused it, so it is not sent again", "err", err)
			continue
		}
		if now.Sub(it.first) > giveUp {
			slog.Warn("fleetd: "+it.what+" failed for a day; it is dropped", "err", err)
			continue
		}
		if errors.Is(err, registry.ErrRouteMissing) {
			if !r.missing {
				r.missing = true
				slog.Warn("fleetd: rotator routes not on this server yet (core answered 404 with no reason); the registry goes on, and fleetd tries the rotator again at each scan")
			}
		} else {
			slog.Warn("fleetd: "+it.what+" failed; it is sent again later", "err", err)
		}
		wait := retryMin << min(it.tries, 6)
		it.tries++
		it.next = now.Add(min(wait, retryMax))
		keep = append(keep, it)
	}
	r.outbox = keep
}

func (r *Rotator) due(d *dir) bool {
	now := r.now()
	if now.Before(d.waitUntil) || (!d.lastAttempt.IsZero() && now.Sub(d.lastAttempt) < RotateEvery) {
		return false
	}
	return len(d.pending) == 0
}

// maybeRotate rotates the dir once its login is rate limited, a minute after the last
// attempt at the soonest, and not before core said a login is usable again.
func (r *Rotator) maybeRotate(ctx context.Context, d *dir) {
	if !d.verified || !d.wantRotate {
		return
	}
	if !d.coolUntil.IsZero() && !r.now().Before(d.coolUntil) {
		// The limit has passed: the dir's own login is usable again.
		d.wantRotate, d.coolUntil, d.waitUntil = false, time.Time{}, time.Time{}
		return
	}
	if !r.due(d) {
		return
	}
	r.rotate(ctx, d)
}

// noLogin tells whether the dir has never logged in.
func noLogin(dir string) bool {
	_, err := claudecreds.ReadLogin(dir)
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, claudecreds.ErrNoLogin)
}

// maybeInstall leases a login for a dir fleetd holds no lease for, only when the dir has
// no login, or its lease ended (relet). A dir with a login fleetd did not lease is left as
// it is: fleetd never overwrites a login it cannot write back.
func (r *Rotator) maybeInstall(ctx context.Context, d *dir) {
	if st, err := os.Stat(d.path); err != nil || !st.IsDir() {
		return
	}
	if !d.relet && !noLogin(d.path) {
		d.once("unmanaged", func() {
			slog.Info("fleetd: the config dir has a Claude login fleetd did not lease; fleetd leaves it as it is and rotates nothing there",
				"config_dir", d.path)
		})
		return
	}
	if !r.due(d) {
		return
	}
	d.lastAttempt = r.now()
	ans, err := r.o.Core.Lease(ctx, d.path, nil)
	if err != nil {
		r.failed(d, "asking for a lease", err)
		return
	}
	r.ok()
	if ans.Lease == nil {
		r.wait(d, ans)
		return
	}
	n := ans.Lease
	next := heldLease{Held: n.Held, Epoch: n.Epoch, AccountUUID: accountOf(n)}
	d.st.Next, d.st.NextLogin = &next, loginHash(n.Login)
	d.save()
	var stamp claudecreds.LoginStamp
	locks, err := claudecreds.AcquireLoginLocks(ctx, d.path)
	if err == nil {
		// A /login made while fleetd asked is a person's: keep it.
		if !d.relet && !noLogin(d.path) {
			err = errors.New("a login appeared in the config dir")
		} else {
			err = claudecreds.WriteLogin(locks, d.path, n.Login)
		}
		if err == nil {
			_, stamp, err = claudecreds.LoginChanged(d.path, claudecreds.LoginStamp{})
		}
		locks.Release()
	}
	if err != nil && !fileHolds(d.path, n.Login) {
		slog.Warn("fleetd: installing a leased login failed; the lease is released", "config_dir", d.path, "err", err)
		d.st.Next, d.st.NextLogin = nil, ""
		d.save()
		r.release(ctx, d, n.Held)
		return
	}
	if err != nil {
		_, stamp, _ = claudecreds.LoginChanged(d.path, claudecreds.LoginStamp{})
	}
	why := "a config dir with no login"
	if d.relet {
		why = "the lease had ended"
	}
	next.Since = r.now()
	d.st.Lease, d.st.Next, d.st.NextLogin = &next, nil, ""
	d.save()
	d.history = []heldLease{next}
	d.verified, d.stamp, d.lastExtend, d.relet, d.waitUntil = true, stamp, r.now(), false, time.Time{}
	slog.Info("fleetd: installed a leased login", "config_dir", d.path, "credential", n.CredentialID)
	r.oauthAccount(d, n)
	r.record(d, nil, n.CredentialID, why)
}

// rotate is spec §6.6 steps 1 to 7 (the continue message, #7990, is not here): lease the
// next login (replacing the current one), then under Claude Code's locks write the live
// login back to the old row and install the new one, then release the old lease.
func (r *Rotator) rotate(ctx context.Context, d *dir) {
	d.lastAttempt = r.now()
	old := *d.st.Lease
	ans, err := r.o.Core.Lease(ctx, d.path, &old.Held)
	if gone(err) {
		r.leaseLost(d)
		return
	}
	if err != nil {
		r.failed(d, "asking for the next lease", err)
		return
	}
	r.ok()
	if ans.Lease == nil {
		r.wait(d, ans)
		return
	}
	n := ans.Lease
	next := heldLease{Held: n.Held, Epoch: n.Epoch, AccountUUID: accountOf(n)}
	d.st.Next, d.st.NextLogin = &next, loginHash(n.Login)
	d.save()
	var wbErr error
	stamp, err := claudecreds.Rotate(ctx, d.path, func(live json.RawMessage) error {
		c, cancel := context.WithTimeout(ctx, WriteBackTimeout)
		defer cancel()
		epoch, err := r.o.Core.WriteBack(c, old.Held, live)
		if err != nil {
			wbErr = err
			return err
		}
		old.Epoch = epoch
		return nil
	}, n.Login)
	if err != nil && fileHolds(d.path, n.Login) {
		// The rename happened; only a step after it failed.
		_, stamp, _ = claudecreds.LoginChanged(d.path, claudecreds.LoginStamp{})
		err = nil
	}
	if err != nil {
		slog.Warn("fleetd: the rotation did not change the login; the old lease is kept and the new one released",
			"config_dir", d.path, "err", err)
		d.st.Next, d.st.NextLogin = nil, ""
		d.save()
		r.release(ctx, d, n.Held)
		if gone(wbErr) {
			r.leaseLost(d)
		}
		return
	}
	next.Since = r.now()
	d.st.Lease, d.st.Next, d.st.NextLogin = &next, nil, ""
	d.save()
	d.history = append(d.history, next)
	if len(d.history) > historyMax {
		d.history = d.history[len(d.history)-historyMax:]
	}
	d.stamp, d.lastExtend = stamp, r.now()
	d.wantRotate, d.coolUntil, d.waitUntil = false, time.Time{}, time.Time{}
	slog.Info("fleetd: rotated the config dir's login", "config_dir", d.path, "from", old.CredentialID, "to", n.CredentialID)
	// Step 5: only now, with the locks released, may another machine take the old login.
	r.release(ctx, d, old.Held)
	r.oauthAccount(d, n)
	from := old.CredentialID
	r.record(d, &from, n.CredentialID, "rate limit")
}

// wait records that no login is usable, until core's recovers_at.
func (r *Rotator) wait(d *dir, ans LeaseAnswer) {
	d.waitUntil = r.now().Add(NoRecoveryWait)
	if ans.RecoversAt != nil && ans.RecoversAt.After(r.now()) {
		d.waitUntil = *ans.RecoversAt
	}
	slog.Info("fleetd: no Claude login in the pool is usable; waiting", "config_dir", d.path,
		"until", d.waitUntil.UTC().Format(time.RFC3339))
}

// fileHolds tells whether the dir's login is exactly login.
func fileHolds(dir string, login json.RawMessage) bool {
	got, err := claudecreds.ReadLogin(dir)
	return err == nil && loginHash(got) == loginHash(login)
}

type loginAccount struct {
	AccountUUID      string `json:"accountUuid"`
	OrganizationUUID string `json:"organizationUuid"`
}

func accountOf(l *Lease) string {
	if l.AccountUUID != nil {
		return *l.AccountUUID
	}
	var a loginAccount
	_ = json.Unmarshal(l.Login, &a)
	return a.AccountUUID
}

// oauthAccount sets oauthAccount in the dir's .claude.json, best effort (spec §6.6 step 6):
// sessions switch on .credentials.json alone; this starts their faster account check.
func (r *Rotator) oauthAccount(d *dir, l *Lease) {
	var a loginAccount
	_ = json.Unmarshal(l.Login, &a)
	acct := map[string]any{}
	if id := accountOf(l); id != "" {
		acct["accountUuid"] = id
	} else {
		return
	}
	if l.OrganizationUUID != nil {
		acct["organizationUuid"] = *l.OrganizationUUID
	} else if a.OrganizationUUID != "" {
		acct["organizationUuid"] = a.OrganizationUUID
	}
	if l.Email != nil {
		acct["emailAddress"] = *l.Email
	}
	if err := claudecreds.UpdateOAuthAccount(d.homeJSON, acct); err != nil {
		slog.Warn("fleetd: updating oauthAccount failed; sessions still switch on .credentials.json", "config_dir", d.path, "err", err)
	}
}

// record queues POST /rotations.
func (r *Rotator) record(d *dir, from *string, to, why string) {
	body := RotationBody{ConfigDir: d.path, FromCredentialID: from, ToCredentialID: to, Reason: why,
		RotatedAt: r.now().UTC().Format(time.RFC3339Nano)}
	r.enqueue("recording a rotation", func(ctx context.Context) error { return r.o.Core.Rotation(ctx, body) })
}
