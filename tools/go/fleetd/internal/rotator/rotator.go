// Package rotator reads each live session's transcript for credential events and sends them
// to core (#7988, spec 2026-11-26-fleet-session-registry-and-rotator-design §6.4), and
// moves a config dir to the pool's next Claude login when its login hits a rate limit
// (#7989, §6.6). It calls core's lease, event and rotation routes (#7984).
//
// A lease is optional (owner, 2026-11-28: "login is shared across machines. we try to lease,
// but we fall back to a working one. a lease should be optional"). A dir holds a lease or a
// shared use of a login; Held.Shared tells them apart.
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
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/claudecreds"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/remotecontrol"
)

const (
	// WriteBackTimeout bounds the write-back inside Claude Code's locks. With the profile
	// lookup's lockedProfileTimeout before it, it stays below the 15 s stale time of
	// .storage-write.lock (spec §6.6 step 3).
	WriteBackTimeout = 10 * time.Second
	// RotateEvery: at most one lease attempt a minute per config dir (spec §6.6).
	RotateEvery = time.Minute
	// RenewEvery is how often a held lease is renewed; core ends one after 24 hours. A shared
	// use is not renewed: core keeps it while the machine's registry PUT is under 15 minutes
	// old, and the reporter sends one every --refresh (5 minutes).
	RenewEvery = time.Hour
	// AuthCheckMax is how long an authentication failure waits for the pool's login to be
	// fetched again before it is sent as a failure.
	AuthCheckMax = 10 * time.Minute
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
	// CaptureLogins is core's setting fleet_capture_logins (#9063): a dir's login that is not in
	// the pool is sent to core, bound to this machine, and then adopted. SetCaptureLogins (the
	// start read) and a rescan change it while the rotator runs.
	CaptureLogins bool
	// Hostname names a captured login: "<display name or email> on <hostname>".
	Hostname string
	// Profiles learns the account of a login that does not name it (profile.go). With none, such
	// a login is not captured or written back.
	Profiles Profiles
	// RemoteControl types /remote-control into the tmux pane that shows row's session and answers
	// sent, not-in-tmux or failed (#9413, tmux.RemoteControl). nil (fleetd --no-tmux) types
	// nothing. It runs after a rotation only while core's setting
	// fleet_remote_control_after_rotation is on (SetRemoteControl).
	RemoteControl func(ctx context.Context, row discover.Row) string
	// Commands runs a person's tmux commands (#9413): WatchRescans calls it after each read of
	// the machine's rescan, with how many commands core says wait. nil runs none.
	Commands func(ctx context.Context, waiting int64)
	// RemoteFolders keeps a Remote Control server in each folder core lists (#11804): WatchRescans calls
	// it after each read of the machine's rescan. nil keeps none.
	RemoteFolders func(ctx context.Context, folders *[]remotecontrol.Folder)
	// Reopen opens the sessions of before a reboot (#11817), with core's setting and folders of each
	// read, after RemoteFolders.
	Reopen func(ctx context.Context, allowed *bool, folders *[]remotecontrol.Folder)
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
	waitUntil   time.Time // no login is usable (or the dir's account is not in the pool) until then
	lastAttempt time.Time
	// st.AuthHeld are authentication failures of the dir's current login, held until fleetd has
	// fetched the pool's login again: another machine's refresh may have rotated the refresh
	// token, and then the login has not failed (spec §6.6).

	// limited are the sessions that stopped on the current login's rate limit: the next
	// rotation tells them to continue (#7990).
	limited map[string]bool
	// checks are the rotations' checks still running, oldest first.
	checks []*check
	// captured is the login (account and organization) of the dir that core's capture route
	// answered last since the start or the last rescan (rescan.go forget). That login is not
	// sent again until the next rescan, or until core answered another one (#9063, #9297).
	captured string
	// tokenRefused: core refused fleetd's token on a capture call of the dir, and that refusal
	// was logged as a warning.
	tokenRefused bool
	// noAccountSHA is the hex SHA-256 of the access token that the dir's noAccount once-keys
	// are of.
	noAccountSHA string

	tails  map[string]*tailOf
	logged map[string]bool
}

// Rotator is driven by Step, from one goroutine. It is not safe for concurrent use.
type Rotator struct {
	o       Options
	dirs    []*dir
	outbox  []*item
	missing bool
	// captureOff: core refused a capture (409 capture-off, or no such route); none
	// is sent again until the next rescan (rescan.go forget).
	captureOff bool
	// captureOn is Options.CaptureLogins, then the start read's SetCaptureLogins, then each
	// rescan's setRescanCapture.
	captureOn atomic.Bool
	// captureMu orders SetCaptureLogins and setRescanCapture. rescanSetCapture is whether a
	// rescan set captureOn: then the start read's answer is older and is not used (#9372).
	captureMu        sync.Mutex
	rescanSetCapture bool
	// profiles are the profile endpoint's answers, by the SHA-256 of the access token.
	profiles map[string]profileMemo
	// rescans are the rescans asked of Run (Rescan); Run closes each channel once it ran.
	rescans chan chan struct{}
	// work is what hear has Run do (onLoop).
	work chan func(context.Context)
	// locked is whether a person locked the machine, lockTo the logins it still rotates among, and
	// choice the login choice being run, all as hear last read them, on the goroutine of WatchRescans.
	locked bool
	lockTo []string
	choice *choiceRun
	// remoteControl is core's setting fleet_remote_control_after_rotation, from the start read
	// and each rescan (SetRemoteControl).
	remoteControl   atomic.Bool
	rescanSetRemote bool // under captureMu
	// rows are the live sessions of the last Step, which a rotation types into.
	rows []discover.Row
	// flushing: flush runs, so a call enqueued by a call it sends waits in deferred, and flush
	// sends it in the same pass.
	flushing bool
	deferred []*item
}

// SetRemoteControl sets whether a rotation types /remote-control into the dir's tmux sessions
// (#9413), from core's setting: from the start read, or from a rescan's read (rescan). A rescan's
// answer is newer, so once one set it the start read's changes nothing and false is answered, as
// SetCaptureLogins does. It is safe to call from any goroutine, also while Run runs.
func (r *Rotator) SetRemoteControl(on, rescan bool) bool {
	r.captureMu.Lock()
	defer r.captureMu.Unlock()
	if !rescan && r.rescanSetRemote {
		return false
	}
	r.rescanSetRemote = r.rescanSetRemote || rescan
	r.remoteControl.Store(on)
	return true
}

// SetCaptureLogins sets the login capture from the start read of core's settings. When a rescan
// set it first, the rescan's answer is newer: SetCaptureLogins changes nothing and returns false.
// It is safe to call from any goroutine, also while Run runs.
func (r *Rotator) SetCaptureLogins(on bool) bool {
	r.captureMu.Lock()
	defer r.captureMu.Unlock()
	if r.rescanSetCapture {
		return false
	}
	r.captureOn.Store(on)
	return true
}

// setRescanCapture sets the login capture from a rescan's read of core's settings. A later
// SetCaptureLogins does not change it.
func (r *Rotator) setRescanCapture(on bool) {
	r.captureMu.Lock()
	defer r.captureMu.Unlock()
	r.rescanSetCapture = true
	r.captureOn.Store(on)
}

// New loads each config dir's state.
func New(o Options) (*Rotator, error) {
	if o.Now == nil {
		o.Now = time.Now
	}
	if err := os.MkdirAll(o.StateDir, 0o700); err != nil {
		return nil, err
	}
	r := &Rotator{o: o, profiles: map[string]profileMemo{}, rescans: make(chan chan struct{}),
		work: make(chan func(context.Context))}
	r.captureOn.Store(o.CaptureLogins)
	for _, p := range o.ConfigDirs {
		d := &dir{path: p, statePath: statePath(o.StateDir, p), pendingPath: pendingPath(o.StateDir, p),
			homeJSON: filepath.Join(p, ".claude.json"), tails: map[string]*tailOf{}, logged: map[string]bool{},
			limited: map[string]bool{}}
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

// Run steps at once, on each new set of rows, every interval and after each rescan (Rescan),
// until ctx ends.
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
		case done := <-r.rescans:
			r.forget()
			r.Step(ctx, last)
			close(done)
			continue
		case f := <-r.work:
			f(ctx)
			continue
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
	r.rows = rows
	byDir := map[string][]discover.Row{}
	for _, row := range rows {
		byDir[row.ConfigDir] = append(byDir[row.ConfigDir], row)
	}
	for _, d := range r.dirs {
		r.retryPending(ctx, d)
		r.resume(ctx, d)
		r.upkeep(ctx, d)
		r.readTails(d, byDir[d.path])
		r.checkAuth(ctx, d)
		r.driveCheck(ctx, d)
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

// release ends a lease or a shared use. When core cannot be reached, it goes into the dir's 0600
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
	if d.st.Lease.Shared {
		r.resumeShared(ctx, d)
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

// resumeShared checks a shared use an earlier run held, once at start. It adopts the row again
// (adoptBy: by the stored refresh token's hash first, then by the file's), so it never
// overwrites the file. The login is written back once: core takes it only when it is newer, and
// on 409 older-login fleetd installs the stored one.
func (r *Rotator) resumeShared(ctx context.Context, d *dir) {
	if r.o.NoRotate {
		// No new lease or use with --no-rotate: the use is kept as it is, and a write-back
		// says whether core still has it.
		d.verified, d.stamp = true, claudecreds.LoginStamp{}
		return
	}
	login, err := claudecreds.ReadLogin(d.path)
	holds := refreshSHA(login)
	if err != nil || holds == "" {
		r.leaseLost(d)
		return
	}
	ans, proof, err := r.adoptBy(ctx, d, holds, d.st.Lease.StoredSHA)
	switch {
	case err == nil && ans.Lease != nil:
		r.ok()
		r.take(d, ans.Lease, proof)
		d.stamp = claudecreds.LoginStamp{}
		r.withheldAdoption(d, ans)
	case err == nil || gone(err) || reasonOf(err) == "not-held":
		r.leaseLost(d)
	default:
		r.failed(d, "checking the shared login", err)
	}
}

// take makes l the dir's lease or shared use, with its login already in the dir; stored is the
// SHA-256 of the refresh token core stores for the row.
func (r *Rotator) take(d *dir, l *Lease, stored string) {
	h := heldLease{Held: l.Held, Epoch: l.Epoch, Since: r.now(), AccountUUID: accountOf(l),
		OrganizationUUID: orgOf(l), StoredSHA: stored}
	if d.st.Lease != nil && d.st.Lease.CredentialID == h.CredentialID {
		h.Since, h.Chosen, h.ChosenUntil = d.st.Lease.Since, d.st.Lease.Chosen, d.st.Lease.ChosenUntil
	}
	d.st.Lease, d.st.LostStoredSHA = &h, ""
	d.save()
	if n := len(d.history); n == 0 || d.history[n-1].CredentialID != h.CredentialID {
		d.history = append(d.history, h)
	} else {
		d.history[n-1] = h
	}
	d.verified, d.lastExtend, d.waitUntil = true, r.now(), time.Time{}
}

// leaseLost forgets a lease or shared use core says has ended, but keeps its stored_sha256
// (LostStoredSHA). At the next step fleetd adopts the row again (adopt: by that hash first,
// since Claude Code may have refreshed the dir's login while the use was lapsing, then by the
// file's own), and the file stays as it is. It installs a login only in a dir with none
// (maybeInstall).
func (r *Rotator) leaseLost(d *dir) {
	if d.st.Lease == nil {
		return
	}
	slog.Warn("fleetd: core says the config dir's lease or shared use has ended (lease-stale); fleetd stops using it",
		"config_dir", d.path, "credential", d.st.Lease.CredentialID)
	if d.st.Lease.StoredSHA != "" {
		d.st.LostStoredSHA = d.st.Lease.StoredSHA
	}
	// Held authentication failures stay: checkAuth sends them now that the dir holds no lease.
	d.st.Lease, d.verified, d.history, d.wantRotate = nil, false, nil, false
	d.save()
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
		if !r.writeBack(ctx, d, login, stamp) {
			return
		}
	}
	if d.st.Lease == nil || d.st.Lease.Shared || (!d.needRenew && r.now().Sub(d.lastExtend) < RenewEvery) {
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

// writeBack sends the live login (whose file stamp is stamp) to the row the dir leases or uses,
// and says whether it is done with this login: core took it, or core holds a newer one, which
// fleetd installed. When it is done, d.stamp is the file's stamp now.
func (r *Rotator) writeBack(ctx context.Context, d *dir, login json.RawMessage, stamp claudecreds.LoginStamp) bool {
	if d.st.Lease.Shared && d.st.Lease.StoredSHA == "" {
		// fleetd does not know the stored login (an older state file): fetch it first.
		return r.newerLogin(ctx, d, login, stamp, "the stored login was not known")
	}
	// A login that names no account gets the account its access token is of (profile.go): core
	// takes a write-back of a row with an account only with that account in the login.
	sent, _, err := r.withAccount(ctx, login)
	if err != nil {
		r.noAccount(d, "writing back", login, err)
		return false
	}
	login = sent
	var own loginAccount
	_ = json.Unmarshal(login, &own)
	if l := d.st.Lease; l.AccountUUID != "" && !sameLogin(l.AccountUUID, l.OrganizationUUID, own) {
		// A person logged the dir in to another account or organization (a Team seat and a Max
		// plan of one account are two logins): never write it back over the held row.
		r.anotherLogin(ctx, d)
		return false
	}
	c, cancel := context.WithTimeout(ctx, WriteBackTimeout)
	epoch, err := r.o.Core.WriteBack(c, d.st.Lease.Held, login, d.st.Lease.StoredSHA)
	cancel()
	switch {
	case err == nil:
		r.ok()
		d.st.Lease.StoredSHA = refreshSHA(login)
		if !d.st.Lease.Shared {
			d.st.Lease.Epoch, d.lastExtend = epoch, r.now()
		} else if epoch != 0 {
			d.st.Lease.Epoch = epoch
		}
		d.save()
		d.stamp = stamp
		return true
	case gone(err):
		r.leaseLost(d)
	case reasonOf(err) == "older-login":
		// Another machine wrote a newer login of this row (it refreshed it): install that one.
		return r.newerLogin(ctx, d, login, stamp, "core holds a newer login of the row")
	case reasonOf(err) == "leased-elsewhere":
		// A machine leases the row now: only its write-backs are taken. The dir keeps its login.
		d.once("leased-elsewhere-"+d.st.Lease.CredentialID, func() {
			slog.Warn("fleetd: a machine leases the shared login now, so core takes no write-back from this dir; the dir keeps its login",
				"config_dir", d.path, "credential", d.st.Lease.CredentialID)
		})
		d.stamp = stamp
		return true
	case reasonOf(err) == "another-account", reasonOf(err) == "account-changed":
		r.anotherLogin(ctx, d)
	default:
		r.failed(d, "writing the login back", err)
	}
	return false
}

// anotherLogin releases the dir's lease or shared use when the dir holds a login of another
// account or organization: a person logged the dir in to it, and that login is theirs. The dir
// keeps it; the next step adopts it, or, with captures on, captures it as its own row.
func (r *Rotator) anotherLogin(ctx context.Context, d *dir) {
	slog.Warn("fleetd: the config dir now holds a login of another account or organization; fleetd releases its lease and leaves the login as it is",
		"config_dir", d.path, "credential", d.st.Lease.CredentialID)
	h := d.st.Lease.Held
	d.st.Lease, d.verified, d.history, d.wantRotate = nil, false, nil, false
	d.save()
	r.release(ctx, d, h)
}

// newerLogin fetches the row's stored login for a write-back that core did not take. With
// --no-rotate fleetd installs nothing: it logs that once and is done with this login, so the
// same write-back is not sent at every step.
func (r *Rotator) newerLogin(ctx context.Context, d *dir, login json.RawMessage, stamp claudecreds.LoginStamp, why string) bool {
	if r.o.NoRotate {
		d.once("no-rotate-newer-"+d.st.Lease.CredentialID, func() {
			slog.Warn("fleetd: core did not take the dir's login, and with --no-rotate fleetd installs none; the dir keeps its login",
				"config_dir", d.path, "credential", d.st.Lease.CredentialID, "why", why)
		})
		d.stamp = stamp
		return true
	}
	switch r.refetch(ctx, d, why, login) {
	case refetchDone:
		return true
	case refetchWithheld:
		// Core reveals no login of a row that is disabled or cooling down: the dir keeps its own.
		d.stamp = stamp
		return true
	}
	return false
}

// refetched is what refetch did.
type refetched int

const (
	// refetchFailed: the dir holds nothing fetched (core down, the use lost, or no install).
	refetchFailed refetched = iota
	// refetchDone: the dir holds the pool's login of its own row now.
	refetchDone
	// refetchWithheld: core still holds the dir's row but answered no login, since the row (or
	// its account) is disabled or cooling down. Nothing is installed; the dir keeps its login.
	refetchWithheld
)

// refetch asks core again for the dir's login (the row's current one) and installs it when it
// is not the one in the dir, and only while the dir still holds held (when given). It says
// whether that finished: the dir holds the pool's login of its own row now. When core answers
// another row, core no longer holds the dir's use: fleetd releases that answer and treats the
// use as lost (a move to another row goes only through the rotation path). When core answers
// the dir's row with no login (the row is disabled or cooling down), nothing is installed. It
// asks with holding_only (Core.Holding), so core takes nothing new: a dir core holds nothing for
// is 409 holds-nothing, and the use is lost.
func (r *Rotator) refetch(ctx context.Context, d *dir, why string, held json.RawMessage) refetched {
	if d.st.Lease == nil || r.o.NoRotate {
		return refetchFailed
	}
	// Asked again, core answers what the dir holds with the row's current login.
	ans, err := r.o.Core.Holding(ctx, d.path)
	switch {
	case gone(err) || reasonOf(err) == "holds-nothing":
		r.ok()
		r.leaseLost(d)
		return refetchFailed
	case err != nil:
		r.failed(d, "fetching the pool's login again", err)
		return refetchFailed
	case ans.Lease == nil:
		r.ok()
		r.leaseLost(d)
		return refetchFailed
	}
	r.ok()
	if ans.Lease.CredentialID != d.st.Lease.CredentialID {
		// Only a core before #8751 answers another row here (it takes no holding_only): it held
		// nothing for the dir, so the plain POST /leases made a new lease or use of another row.
		// It is released at once: only a rotation moves a dir to another row.
		slog.Warn("fleetd: asked again for the dir's login, core answered another row; fleetd installs nothing and treats the dir's use as ended",
			"config_dir", d.path, "credential", d.st.Lease.CredentialID, "answered", ans.Lease.CredentialID)
		r.release(ctx, d, ans.Lease.Held)
		r.leaseLost(d)
		return refetchFailed
	}
	if ans.Lease.Withheld {
		slog.Info("fleetd: asked again for the dir's login, core reveals none: the row is disabled or cooling down; the dir keeps its login",
			"config_dir", d.path, "credential", d.st.Lease.CredentialID, "why", why)
		return refetchWithheld
	}
	stored := refreshSHA(ans.Lease.Login)
	if stored != "" && fileToken(d.path) == stored {
		// The dir holds the stored refresh token already (core may serialize it otherwise).
		r.take(d, ans.Lease, stored)
		_, d.stamp, _ = claudecreds.LoginChanged(d.path, claudecreds.LoginStamp{})
		return refetchDone
	}
	var keep func() error
	if held != nil {
		keep = func() error {
			if !fileHolds(d.path, held) {
				return errors.New("the dir's login changed since fleetd read it")
			}
			return nil
		}
	}
	stamp, err := install(ctx, d.path, ans.Lease.Login, keep)
	if err != nil {
		slog.Warn("fleetd: installing the pool's login failed", "config_dir", d.path, "err", err)
		return refetchFailed
	}
	r.take(d, ans.Lease, stored)
	d.stamp = stamp
	slog.Info("fleetd: installed the pool's login of the dir's row", "config_dir", d.path,
		"credential", ans.Lease.CredentialID, "why", why)
	return refetchDone
}

// install writes login to the dir's .credentials.json under Claude Code's locks, when keep (if
// given) still says yes under them, and answers the file's new stamp.
func install(ctx context.Context, dir string, login json.RawMessage, keep func() error) (claudecreds.LoginStamp, error) {
	locks, err := claudecreds.AcquireLoginLocks(ctx, dir)
	if err != nil {
		return claudecreds.LoginStamp{}, err
	}
	defer locks.Release()
	if keep != nil {
		if err := keep(); err != nil {
			return claudecreds.LoginStamp{}, err
		}
	}
	if err := claudecreds.WriteLogin(locks, dir, login); err != nil {
		return claudecreds.LoginStamp{}, err
	}
	_, stamp, err := claudecreds.LoginChanged(dir, claudecreds.LoginStamp{})
	return stamp, err
}

// checkAuth settles the dir's held authentication failures: it fetches the pool's login
// again first. When that is a login the dir did not have (another machine's refresh rotated
// the refresh token), fleetd installs it and the failures are not sent. Otherwise they are sent
// as failures. When core cannot be reached they wait, for up to AuthCheckMax.
func (r *Rotator) checkAuth(ctx context.Context, d *dir) {
	if len(d.st.AuthHeld) == 0 {
		return
	}
	held := d.st.AuthHeld
	send := func() {
		d.st.AuthHeld, d.st.AuthSince = nil, time.Time{}
		d.save()
		for _, b := range held {
			r.enqueueEvent(d, b, time.Time{})
		}
	}
	if r.o.NoRotate || d.st.Lease == nil || held[0].CredentialID != d.st.Lease.CredentialID {
		// No lease to ask about, or the failures are of a login the dir no longer leases.
		send()
		return
	}
	before, _ := claudecreds.ReadLogin(d.path)
	switch r.refetch(ctx, d, "an authentication failure", before) {
	case refetchWithheld:
		// The row is disabled or cooling down: the failure is real, or moot.
		send()
		return
	case refetchFailed:
		if d.st.Lease == nil || r.now().Sub(d.st.AuthSince) >= AuthCheckMax {
			send()
		}
		return
	}
	if sha := refreshSHA(before); sha != "" && fileToken(d.path) == sha {
		// The pool holds the dir's own refresh token: it really failed.
		send()
		return
	}
	slog.Info("fleetd: an authentication failure was a rotated refresh token; the pool's login is in the dir now, so no failure is sent",
		"config_dir", d.path, "credential", d.st.Lease.CredentialID)
	d.st.AuthHeld, d.st.AuthSince = nil, time.Time{}
	d.save()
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
		// Answers are read only while the session's check waits for one.
		t.t.Answers = d.watching(row.SessionID)
		events, err := t.t.Poll()
		for _, ev := range events {
			r.observe(d, row.SessionID, ev)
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
	if ev.Kind == claudecreds.KindTransient || ev.Kind == claudecreds.KindAnswer || !uuidPattern.MatchString(ev.UUID) {
		return
	}
	cred := d.credAt(ev.Timestamp)
	if cred == nil {
		d.once("no-lease-events", func() {
			slog.Info("fleetd: a credential event in a config dir where fleetd holds no lease or shared use is not sent", "config_dir", d.path)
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
		if d.st.Lease.Chosen {
			d.st.Lease.Chosen, d.st.Lease.ChosenUntil = false, time.Time{}
			d.save()
		}
		// The check names and watches a session by its registry row's id, which core keeps
		// host rows by and readTails reads answers by; the entry's own id only when the row's is
		// not a UUID.
		if uuidPattern.MatchString(sessionID) {
			d.limited[sessionID] = true
		} else if session != "" {
			d.limited[session] = true
		}
		if until.After(d.coolUntil) {
			d.coolUntil = until
		}
		slog.Info("fleetd: the config dir's login hit a rate limit", "config_dir", d.path, "session", session,
			"credential", id, "until", until.UTC().Format(time.RFC3339), "reset_source", string(ev.ResetSource))
	}
	body := EventBody{EntryUUID: ev.UUID, SessionID: session, CredentialID: id, Kind: string(ev.Kind),
		Reason: reason(ev), Epoch: epoch, ConfigDir: d.path}
	if ev.Kind == claudecreds.KindRateLimit {
		body.ResetSource = string(ev.ResetSource)
	}
	if ev.Kind == claudecreds.KindPermanent && d.st.Lease != nil && d.st.Lease.Shared && id == d.st.Lease.CredentialID {
		// A shared use's permanent failure counts only from the stored login: core checks this.
		if login, err := claudecreds.ReadLogin(d.path); err == nil {
			body.HoldsSHA256 = refreshSHA(login)
		}
	}
	if ev.Category == "authentication_failed" && d.st.Lease != nil && id == d.st.Lease.CredentialID {
		// Fetch the pool's login again before this counts as a failure (checkAuth).
		if len(d.st.AuthHeld) == 0 {
			d.st.AuthSince = r.now()
		}
		d.st.AuthHeld = append(d.st.AuthHeld, body)
		d.save()
		return
	}
	r.enqueueEvent(d, body, until)
}

// enqueueEvent queues POST /events for body; until is a rate limit's reset.
func (r *Rotator) enqueueEvent(d *dir, body EventBody, until time.Time) {
	id, epoch := body.CredentialID, body.Epoch
	rateLimit := body.Kind == string(claudecreds.KindRateLimit)
	r.enqueue("sending a credential event", func(ctx context.Context) error {
		b := body
		b.Epoch = d.epochOf(id, epoch)
		if rateLimit {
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
	it := &item{what: what, send: send, first: now, next: now}
	if r.flushing {
		// flushOnce replaces the outbox when it ends, so the cap is applied then (trimOutbox).
		r.deferred = append(r.deferred, it)
		return
	}
	r.outbox = append(r.outbox, it)
	r.trimOutbox()
}

// trimOutbox drops the oldest queued calls past outboxMax, and names each one it drops.
func (r *Rotator) trimOutbox() {
	for len(r.outbox) > outboxMax {
		slog.Warn("fleetd: too many calls to core wait; the oldest is dropped", "what", r.outbox[0].what)
		r.outbox = r.outbox[1:]
	}
}

// flush sends each queued call that is due. A transient failure is sent again with
// backoff, for up to a day; core keeps one event per entry uuid, so a repeat is safe. A call
// that a sent call enqueues (a rotation's Remote Control record) goes out in the same flush.
func (r *Rotator) flush(ctx context.Context) {
	if r.flushOnce(ctx) {
		r.flushOnce(ctx)
	}
}

// flushOnce sends the due calls once, and tells whether a sent call enqueued another.
func (r *Rotator) flushOnce(ctx context.Context) (more bool) {
	r.flushing = true
	defer func() {
		r.flushing = false
		more = len(r.deferred) > 0
		r.outbox = append(r.outbox, r.deferred...)
		r.deferred = nil
		r.trimOutbox()
	}()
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
	return more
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
		d.limited = map[string]bool{}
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

// maybeInstall gives a dir fleetd holds nothing for a login. A dir with a login of an account
// in the pool is adopted: a lease of that account's row when one is free, else a shared use,
// and the file stays as it is. A dir whose login is not in the pool is left alone (logged once;
// asked again every NoRecoveryWait). A dir with no login gets a lease or a shared use, installed.
func (r *Rotator) maybeInstall(ctx context.Context, d *dir) {
	if st, err := os.Stat(d.path); err != nil || !st.IsDir() {
		return
	}
	if !noLogin(d.path) {
		r.adopt(ctx, d)
		return
	}
	if !r.due(d) {
		return
	}
	r.give(ctx, d, "")
}

// give installs a login in a dir that has none: the login chosen, or with "" the one core picks. It
// answers what came of it as chooseIn does.
func (r *Rotator) give(ctx context.Context, d *dir, chosen string) string {
	d.lastAttempt = r.now()
	ans, err := r.ask(ctx, d, nil, chosen)
	if result, ok := r.choiceRefused(err); ok {
		return result
	}
	if err != nil {
		r.failed(d, "asking for a lease", err)
		return ""
	}
	r.ok()
	if ans.Lease == nil {
		r.wait(d, ans)
		return ""
	}
	if ans.Lease.Withheld {
		r.releaseWithheld(ctx, d, ans.Lease)
		return ""
	}
	if r.notChosen(ctx, d, ans.Lease, chosen) {
		return ""
	}
	n := ans.Lease
	next := heldLease{Held: n.Held, Epoch: n.Epoch, AccountUUID: accountOf(n), OrganizationUUID: orgOf(n),
		StoredSHA: refreshSHA(n.Login), Chosen: chosen != ""}
	d.st.Next, d.st.NextLogin = &next, loginHash(n.Login)
	d.save()
	var stamp claudecreds.LoginStamp
	locks, err := claudecreds.AcquireLoginLocks(ctx, d.path)
	if err == nil {
		// A /login made while fleetd asked is a person's: keep it.
		if !noLogin(d.path) {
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
		return ""
	}
	if err != nil {
		_, stamp, _ = claudecreds.LoginChanged(d.path, claudecreds.LoginStamp{})
	}
	next.Since = r.now()
	d.st.Lease, d.st.Next, d.st.NextLogin, d.st.LostStoredSHA = &next, nil, "", ""
	d.save()
	d.history = []heldLease{next}
	d.verified, d.stamp, d.lastExtend, d.waitUntil = true, stamp, r.now(), time.Time{}
	slog.Info("fleetd: installed a login from the pool", "config_dir", d.path, "credential", n.CredentialID,
		"shared", n.Shared)
	r.oauthAccount(d, n)
	why := "a config dir with no login"
	if chosen != "" {
		why = chosenReason
	}
	r.record(d, nil, n.CredentialID, why, nil)
	return choiceMoved
}

// chosenReason is a rotation's reason when a person chose the login (#11537).
const chosenReason = "chosen by a person"

// ask asks core for the dir's next login: the one a person chose, or with "" the one core picks.
func (r *Rotator) ask(ctx context.Context, d *dir, replacing *Held, chosen string) (LeaseAnswer, error) {
	if chosen != "" {
		return r.o.Core.LeaseChosen(ctx, d.path, replacing, chosen)
	}
	return r.o.Core.Lease(ctx, d.path, replacing)
}

// choiceRefused tells whether core refused the login a person chose, and what that makes of the choice:
// "" when a later choice replaced it, which fleetd hears of at its next poll.
func (r *Rotator) choiceRefused(err error) (string, bool) {
	switch reasonOf(err) {
	case "login-unusable":
		r.ok()
		return choiceUnusable, true
	case "not-chosen":
		r.ok()
		slog.Info("fleetd: a later choice replaced the login a person chose for this machine")
		return "", true
	}
	return "", false
}

// notChosen releases a login that is not the chosen one, and tells whether it was: core answers a
// holding of the dir from an earlier answer that never arrived before it takes a new one.
func (r *Rotator) notChosen(ctx context.Context, d *dir, l *Lease, chosen string) bool {
	if chosen == "" || l.CredentialID == chosen {
		return false
	}
	slog.Info("fleetd: core answered another holding of the dir than the login a person chose; fleetd releases it and asks again",
		"config_dir", d.path, "credential", l.CredentialID, "chosen", chosen)
	r.release(ctx, d, l.Held)
	return true
}

// adoptBy asks core to adopt the dir's row. holds is the SHA-256 of the file's refresh token,
// stored that of the token core stores for the row the dir held last, as fleetd last knew it
// ("" when none). Core matches only the stored token's hash. When the dir's login is newer than
// the stored one (Claude Code refreshed it while the holding lapsed), only stored matches: it
// is tried first, and holds only when core answers 409 not-held to it. It answers the hash core
// took (proof), which is then the row's stored_sha256.
func (r *Rotator) adoptBy(ctx context.Context, d *dir, holds, stored string) (LeaseAnswer, string, error) {
	if stored != "" && stored != holds {
		ans, err := r.o.Core.Adopt(ctx, d.path, stored)
		if reasonOf(err) != "not-held" {
			return ans, stored, err
		}
	}
	ans, err := r.o.Core.Adopt(ctx, d.path, holds)
	return ans, holds, err
}

// adopt takes the pool's row of the dir's login for the dir, without writing the file. fleetd
// proves the dir holds the stored login with the SHA-256 of its refresh token (never the token),
// or, after a lease or use ended, the SHA-256 of the stored token it last knew (adoptBy), and
// core reveals nothing. A lease's login is written back at the next step. So is a shared use's
// adopted by the last-known stored hash: the dir's login is newer, and the write-back names that
// hash as previous_sha256. A shared use adopted by the file's own hash is written back after the
// next refresh, when core takes it only if it is later.
func (r *Rotator) adopt(ctx context.Context, d *dir) {
	login, err := claudecreds.ReadLogin(d.path)
	holds := refreshSHA(login)
	if err != nil || holds == "" {
		d.once("no-refresh-token", func() {
			slog.Info("fleetd: the config dir's Claude login does not read; fleetd leaves it as it is", "config_dir", d.path)
		})
		return
	}
	if !r.due(d) {
		return
	}
	d.lastAttempt = r.now()
	ans, proof, err := r.adoptBy(ctx, d, holds, d.st.LostStoredSHA)
	if reasonOf(err) == "not-held" && r.capture(ctx, d, login) {
		// The pool holds the dir's login now, bound to this machine: adopt it by its hash.
		ans, err = r.o.Core.Adopt(ctx, d.path, holds)
		proof = holds
	}
	if reasonOf(err) == "not-held" {
		r.ok()
		d.waitUntil = r.now().Add(NoRecoveryWait)
		d.once("not-held", func() {
			slog.Info("fleetd: the config dir's Claude login is not one in the pool; fleetd leaves it as it is and rotates nothing there",
				"config_dir", d.path)
		})
		return
	}
	if err != nil {
		r.failed(d, "adopting the config dir's login", err)
		return
	}
	r.ok()
	if ans.Lease == nil {
		r.wait(d, ans)
		return
	}
	r.take(d, ans.Lease, proof)
	d.history = []heldLease{*d.st.Lease}
	if ans.Lease.Shared && proof == holds {
		_, d.stamp, _ = claudecreds.LoginChanged(d.path, claudecreds.LoginStamp{})
	} else {
		d.stamp = claudecreds.LoginStamp{}
	}
	delete(d.logged, "not-held")
	slog.Info("fleetd: adopted the config dir's login; the file is kept", "config_dir", d.path,
		"credential", ans.Lease.CredentialID, "shared", ans.Lease.Shared)
	r.withheldAdoption(d, ans)
}

// withheldAdoption treats an adoption core answered withheld (the dir's login is cooling down,
// or disabled) as a rate limit until its recovers_at: fleetd keeps the holding, so the dir's
// refreshes are still written back and it can be released, and rotates the dir to a usable
// login at the next attempt (#8751). Once recovers_at passes, the dir keeps its own login. One that a
// person chose while it cooled down stays for that cooldown, until a session meets its limit (#11623):
// once core answers it usable, or the cooldown's end has passed, a new cooldown rotates it as any other.
func (r *Rotator) withheldAdoption(d *dir, ans LeaseAnswer) {
	if ans.Lease == nil {
		return
	}
	if l := d.st.Lease; l.Chosen {
		same := l.ChosenUntil.IsZero() || r.now().Before(l.ChosenUntil)
		if ans.Lease.Withheld && ans.RecoversAt != nil && same {
			l.ChosenUntil = *ans.RecoversAt
			d.save()
			return
		}
		l.Chosen, l.ChosenUntil = false, time.Time{}
		d.save()
	}
	if !ans.Lease.Withheld {
		return
	}
	d.wantRotate, d.coolUntil = true, time.Time{}
	if ans.RecoversAt != nil {
		d.coolUntil = *ans.RecoversAt
	}
	slog.Info("fleetd: the adopted login is disabled or cooling down; fleetd rotates the dir to a usable one",
		"config_dir", d.path, "credential", ans.Lease.CredentialID)
}

// releaseWithheld ends a holding core answered withheld to a request for a new login (a dir with
// no login, or a rotation's successor). A withheld answer takes nothing new, so the holding is
// one the dir already had from an answer that never arrived, which fleetd never recorded. It is
// released so that core picks a usable row at the next attempt (#8751).
func (r *Rotator) releaseWithheld(ctx context.Context, d *dir, l *Lease) {
	slog.Info("fleetd: core answered a holding of the dir that is disabled or cooling down; fleetd releases it and asks again",
		"config_dir", d.path, "credential", l.CredentialID, "shared", l.Shared)
	r.release(ctx, d, l.Held)
}

// rotate is spec §6.6 steps 1 to 7: lease the next login (replacing the current one), then
// under Claude Code's locks write the live login back to the old row and install the new one,
// then release the old lease, record the rotation, and (check.go) tell the sessions that
// stopped on the limit to continue.
func (r *Rotator) rotate(ctx context.Context, d *dir) { r.move(ctx, d, "") }

// move is rotate, to the login a person chose when chosen is not "" (#11537). It answers what came
// of it as chooseIn does.
func (r *Rotator) move(ctx context.Context, d *dir, chosen string) string {
	d.lastAttempt = r.now()
	old := *d.st.Lease
	// A live login that names no account gets its token's account before any lease is taken
	// (profile.go). When fleetd does not learn it, the write-back inside the locks cannot be
	// sent, so no lease is taken and the dir keeps its login. The answer is kept for the token,
	// so the lookup inside the locks is normally not sent again.
	if live, err := claudecreds.ReadLogin(d.path); err == nil {
		c, cancel := context.WithTimeout(ctx, profileTimeout)
		_, _, err = r.withAccount(c, live)
		cancel()
		if err != nil {
			r.noAccount(d, "rotating", live, err)
			return ""
		}
	}
	ans, err := r.ask(ctx, d, &old.Held, chosen)
	if gone(err) {
		r.leaseLost(d)
		return ""
	}
	if result, ok := r.choiceRefused(err); ok {
		return result
	}
	if err != nil {
		r.failed(d, "asking for the next lease", err)
		return ""
	}
	r.ok()
	if ans.Lease == nil {
		r.wait(d, ans)
		return ""
	}
	if ans.Lease.Withheld {
		r.releaseWithheld(ctx, d, ans.Lease)
		return ""
	}
	if r.notChosen(ctx, d, ans.Lease, chosen) {
		return ""
	}
	n := ans.Lease
	next := heldLease{Held: n.Held, Epoch: n.Epoch, AccountUUID: accountOf(n), OrganizationUUID: orgOf(n),
		StoredSHA: refreshSHA(n.Login), Chosen: chosen != ""}
	d.st.Next, d.st.NextLogin = &next, loginHash(n.Login)
	d.save()
	var wbErr error
	stamp, err := claudecreds.Rotate(ctx, d.path, func(live json.RawMessage) error {
		// A live login that names no account gets its token's account (profile.go); without
		// it the write-back is not sent, and the rotation does not happen. The lookup and the
		// write-back each have their own bound: lockedProfileTimeout plus WriteBackTimeout stays
		// under the 15 s stale time of Claude Code's .storage-write.lock.
		pc, pcancel := context.WithTimeout(ctx, lockedProfileTimeout)
		live, _, err := r.withAccount(pc, live)
		pcancel()
		if err != nil {
			wbErr = err
			return err
		}
		c, cancel := context.WithTimeout(ctx, WriteBackTimeout)
		defer cancel()
		epoch, err := r.o.Core.WriteBack(c, old.Held, live, old.StoredSHA)
		if reasonOf(err) == "older-login" || reasonOf(err) == "leased-elsewhere" {
			// The row holds a newer login (another machine refreshed it), or a machine leases it
			// and its write-backs keep it: nothing to save.
			return nil
		}
		if err != nil {
			wbErr = err
			return err
		}
		if epoch != 0 {
			old.Epoch = epoch
		}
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
		return ""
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
	slog.Info("fleetd: rotated the config dir's login", "config_dir", d.path, "from", old.CredentialID, "to", n.CredentialID,
		"shared", n.Shared)
	// Step 5: only now, with the locks released, may another machine take the old login (or
	// the dir's shared use of it end).
	r.release(ctx, d, old.Held)
	r.oauthAccount(d, n)
	from := old.CredentialID
	// Step 7: the sessions that stopped on the limit are told to continue once the rotation is
	// recorded (#7990, check.go).
	var told []string
	for s := range d.limited {
		told = append(told, s)
	}
	sort.Strings(told)
	d.limited = map[string]bool{}
	// #9413: the keys go out now, once, before the record that needs core.
	why := "rate limit"
	if chosen != "" {
		why = chosenReason
	}
	r.record(d, &from, n.CredentialID, why, told, r.typeRemoteControl(ctx, d)...)
	return choiceMoved
}

// typeRemoteControl types /remote-control into each live session of the dir while core's
// setting is on and tmux is not off, and answers each session's result.
func (r *Rotator) typeRemoteControl(ctx context.Context, d *dir) []RemoteControlResult {
	if r.o.RemoteControl == nil || !r.remoteControl.Load() {
		return nil
	}
	var out []RemoteControlResult
	for _, row := range r.rows {
		if row.ConfigDir != d.path || row.PID <= 0 {
			continue
		}
		result := r.o.RemoteControl(ctx, row)
		slog.Info("fleetd: /remote-control after the rotation", "config_dir", d.path, "session", row.SessionID,
			"result", result)
		out = append(out, RemoteControlResult{SessionID: row.SessionID, Result: result, At: stamp(r.now())})
	}
	return out
}

// wait records that core gives the dir no login (none is usable, or a person locked the machine),
// until core's recovers_at.
func (r *Rotator) wait(d *dir, ans LeaseAnswer) {
	d.waitUntil = r.now().Add(NoRecoveryWait)
	if ans.RecoversAt != nil && ans.RecoversAt.After(r.now()) {
		d.waitUntil = *ans.RecoversAt
	}
	what := "no Claude login in the pool is usable; waiting"
	if ans.Locked {
		what = "a person locked this machine, and core has no login it may give the dir; waiting"
	}
	slog.Info("fleetd: "+what, "config_dir", d.path, "until", d.waitUntil.UTC().Format(time.RFC3339))
}

// fileHolds tells whether the dir's login is exactly login.
func fileHolds(dir string, login json.RawMessage) bool {
	got, err := claudecreds.ReadLogin(dir)
	return err == nil && loginHash(got) == loginHash(login)
}

// fileToken is the SHA-256 of the dir's refresh token, or "". Two logins with one refresh
// token are one login, however core serializes them.
func fileToken(dir string) string {
	got, err := claudecreds.ReadLogin(dir)
	if err != nil {
		return ""
	}
	return refreshSHA(got)
}

// loginAccount is a claudeAiOauth login's account, organization and subscription.
type loginAccount struct {
	AccountUUID      string `json:"accountUuid"`
	OrganizationUUID string `json:"organizationUuid"`
	SubscriptionType string `json:"subscriptionType"`
}

func accountOf(l *Lease) string {
	if l.AccountUUID != nil {
		return *l.AccountUUID
	}
	var a loginAccount
	_ = json.Unmarshal(l.Login, &a)
	return a.AccountUUID
}

// orgOf is the lease's organization: its row's, else its login's, else "".
func orgOf(l *Lease) string {
	if l.OrganizationUUID != nil {
		return *l.OrganizationUUID
	}
	var a loginAccount
	_ = json.Unmarshal(l.Login, &a)
	return a.OrganizationUUID
}

// sameLogin tells whether login is the login of a row of account acct and organization org, as
// core's write-back decides it (tools/go/core/internal/secrets sameLogin): the accounts match,
// and the organizations match too unless the row names none. A login that names no
// organization never matches a row that names one.
func sameLogin(acct, org string, login loginAccount) bool {
	if !strings.EqualFold(acct, login.AccountUUID) {
		return false
	}
	return org == "" || (login.OrganizationUUID != "" && strings.EqualFold(org, login.OrganizationUUID))
}

// oauthAccount sets oauthAccount in the dir's .claude.json, best effort (spec §6.6 step 6):
// sessions switch on .credentials.json alone; this starts their faster account check.
func (r *Rotator) oauthAccount(d *dir, l *Lease) {
	var a loginAccount
	_ = json.Unmarshal(l.Login, &a)
	id := accountOf(l)
	if id == "" {
		return
	}
	acct := map[string]any{"accountUuid": id}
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
	// Without an approval, a live session of another account sends nothing and waits at
	// Claude Code's account dialog (#10960). The approval's key needs the organization.
	org, _ := acct["organizationUuid"].(string)
	if org == "" {
		return
	}
	added, err := claudecreds.ApproveAccountMoves(d.homeJSON, id, org)
	if err != nil {
		slog.Warn("fleetd: approving Claude Code's account moves failed; a session of another account may wait at its account dialog", "config_dir", d.path, "err", err)
	} else if added > 0 {
		slog.Info("fleetd: approved Claude Code's account moves to the new login", "config_dir", d.path, "added", added)
	}
}

// record queues POST /rotations. Once it is recorded, the check of told (the sessions that
// stopped on the limit) starts at the next step.
func (r *Rotator) record(d *dir, from *string, to, why string, told []string, typed ...RemoteControlResult) {
	body := RotationBody{ConfigDir: d.path, FromCredentialID: from, ToCredentialID: to, Reason: why,
		RotatedAt: r.now().UTC().Format(time.RFC3339Nano)}
	r.enqueue("recording a rotation", func(ctx context.Context) error {
		id, err := r.o.Core.Rotation(ctx, body)
		if err == nil && len(told) > 0 && id != "" {
			r.startCheck(d, id, told)
		}
		if rc, ok := r.o.Core.(RemoteControlCore); ok && err == nil && len(typed) > 0 && id != "" {
			r.enqueue("recording the Remote Control after a rotation", func(ctx context.Context) error {
				return rc.PutRemoteControl(ctx, id, typed)
			})
		}
		if reasonOf(err) == "rotated-at-in-future" {
			// fleetd has no clock but its own, so it does not send another time. The refusal is final.
			slog.Warn("fleetd: core refused a rotation because its rotated_at is in the future; this machine's "+
				"clock is probably ahead of core's. The rotation is not recorded and its sessions are not told "+
				"to continue. Set the machine's clock (NTP).", "config_dir", d.path, "rotated_at", body.RotatedAt)
		}
		return err
	})
}
