package upload

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// unsentCore is fakeCore with core's counts of the unsent files (#11588).
type unsentCore struct {
	*fakeCore
	kept  map[string]registry.Unsent
	tells [][]registry.Unsent
	dones int
	reads int
	noRow string // a session core has no row of
	err   error  // the answer to every write, when set
}

func (c *unsentCore) UnsentFiles(_ context.Context, _, after string, limit int) ([]registry.Unsent, bool, error) {
	c.reads++
	var out []registry.Unsent
	for _, one := range c.kept {
		if one.SessionID > after {
			out = append(out, one)
		}
	}
	slices.SortFunc(out, func(a, b registry.Unsent) int { return cmpText(a.SessionID, b.SessionID) })
	if len(out) > limit {
		return out[:limit], true, nil
	}
	return out, false, nil
}

func cmpText(a, b string) int {
	if a < b {
		return -1
	}
	return 1
}

func (c *unsentCore) TellUnsent(_ context.Context, _ string, sessions []registry.Unsent, done bool) ([]string, error) {
	if c.err != nil {
		return nil, c.err
	}
	c.tells = append(c.tells, sessions)
	var unknown []string
	for _, one := range sessions {
		switch {
		case one.SessionID == c.noRow:
			unknown = append(unknown, one.SessionID)
		case one.Unsent == 0:
			delete(c.kept, one.SessionID)
		default:
			c.kept[one.SessionID] = one
		}
	}
	if done {
		c.dones++
	}
	return unknown, nil
}

func newUnsentCore(t *testing.T) (*unsentCore, *Uploader, *time.Time) {
	t.Helper()
	core := &unsentCore{fakeCore: newCore(), kept: map[string]registry.Unsent{}}
	u := newUploader(core.fakeCore)
	u.api = core
	at, _ := clocked(u, core.fakeCore)
	u.fullAt = *at
	return core, u, at
}

// Core hears of each session with a file it does not hold: how many, and how many are not sent as
// they are. A session with every file in core is not named.
func TestCoreIsToldWhatIsOnlyHere(t *testing.T) {
	core, u, at := newUnsentCore(t)
	u.swept, u.sweptAt = map[string]bool{sessionD: true}, *at
	core.refuse = map[string]bool{"uploads/bad.txt": true}
	core.kept[sessionC] = registry.Unsent{SessionID: sessionC, Files: 3, Unsent: 3} // its files are gone since
	u.unsendable = map[string]int{sessionB: 2}
	dir := t.TempDir()
	files := []discover.File{
		file(t, dir, "uploads/live.txt", "l", true, 0),
		in(file(t, dir, "uploads/good.txt", "g", false, time.Hour), sessionB),
		in(file(t, dir, "uploads/bad.txt", "b", false, time.Hour), sessionB),
		in(file(t, dir, "uploads/swept.txt", "s", false, time.Hour), sessionD),
	}
	pass(t, u, files...)
	want := map[string]registry.Unsent{
		sessionB: {SessionID: sessionB, Files: 4, Unsent: 3, Held: 3},
		sessionD: {SessionID: sessionD, Files: 1, Unsent: 1, Held: 1},
	}
	if fmt.Sprint(core.kept) != fmt.Sprint(want) {
		t.Fatalf("core has %v, want %v", core.kept, want)
	}

	// Files that wait for a next pass are no held ones, and the next pass says when they are sent.
	*at = at.Add(tellEvery)
	waits := file(t, dir, "uploads/waits.txt", "w", true, 0)
	core.fails = attempts
	_ = u.Pass(context.Background(), append(files, waits))
	if got := core.kept[session]; got != (registry.Unsent{SessionID: session, Files: 2, Unsent: 1}) {
		t.Fatalf("core has %v of the live session", got)
	}
	core.fails = 0
	*at = at.Add(tellEvery)
	pass(t, u, append(files, waits)...)
	if got, ok := core.kept[session]; ok {
		t.Fatalf("core still has %v of the live session", got)
	}
}

// A paste that a swept session and another one used is under the swept one, and not sent: it is held for both.
func TestASharedPasteOfASweptSessionIsHeldForBoth(t *testing.T) {
	core, u, at := newUnsentCore(t)
	u.swept, u.sweptAt = map[string]bool{sessionD: true}, *at
	paste := in(file(t, t.TempDir(), "paste-cache/a.txt", "p", false, time.Hour), sessionD)
	paste.Sessions = []string{sessionD, sessionB}
	pass(t, u, paste)
	for _, id := range paste.Sessions {
		if core.kept[id] != (registry.Unsent{SessionID: id, Files: 1, Unsent: 1, Held: 1}) {
			t.Errorf("core has %v of %s", core.kept[id], id)
		}
	}
}

// sweptUnsentCore is unsentCore with core's list of the sessions its retention swept.
type sweptUnsentCore struct {
	*unsentCore
	*sweptCore
}

func (c *sweptUnsentCore) Files(ctx context.Context, m, id string, after int64, limit int) ([]registry.FileState, bool, error) {
	return c.unsentCore.Files(ctx, m, id, after, limit)
}

func (c *sweptUnsentCore) BeginUpload(ctx context.Context, m, id string, b registry.Begin) (registry.Began, error) {
	return c.unsentCore.BeginUpload(ctx, m, id, b)
}

func (c *sweptUnsentCore) PutBytes(ctx context.Context, up registry.Upload, body []byte) error {
	return c.unsentCore.PutBytes(ctx, up, body)
}

func (c *sweptUnsentCore) CommitUpload(ctx context.Context, m, id string, b registry.Commit) (registry.FileState, error) {
	return c.unsentCore.CommitUpload(ctx, m, id, b)
}

// A file sent before core's retention deleted it counts as held once core lists its session: reading
// that list drops what the uploader kept of it (readSwept). Sent again while the session ran, it
// counts as sent at once, though the list is read again only later.
func TestAFileSentBeforeASweepIsHeld(t *testing.T) {
	core, u, at := newUnsentCore(t)
	swept := &sweptCore{}
	u.api = &sweptUnsentCore{core, swept}
	dir := t.TempDir()
	ended := file(t, dir, "uploads/a.txt", "a", false, time.Hour)
	pass(t, u, ended)
	if len(core.kept) != 0 || core.begins != 1 {
		t.Fatalf("core has %v after %d uploads", core.kept, core.begins)
	}
	core.states, core.chunks = map[string]*registry.FileState{}, map[string]map[[2]int64]registry.Chunk{}
	swept.swept = []string{session}
	*at = at.Add(sweptEvery)
	pass(t, u, ended)
	if got := core.kept[session]; got != (registry.Unsent{SessionID: session, Files: 1, Unsent: 1, Held: 1}) {
		t.Fatalf("core has %v of the swept session", got)
	}
	running := ended
	running.Live = true
	*at = at.Add(tellEvery)
	pass(t, u, running)
	*at = at.Add(tellEvery)
	pass(t, u, ended)
	if len(core.kept) != 0 || core.begins != 2 {
		t.Fatalf("core has %v after %d uploads, once it ran again", core.kept, core.begins)
	}
}

// What did not change is not written again, after a restart either; core only hears now and then
// that the counts still hold.
func TestCoreIsToldOnlyWhatChanged(t *testing.T) {
	core, u, at := newUnsentCore(t)
	core.refuse = map[string]bool{"uploads/bad.txt": true}
	bad := in(file(t, t.TempDir(), "uploads/bad.txt", "b", false, time.Hour), sessionB)
	pass(t, u, bad)
	*at = at.Add(tellEvery)
	pass(t, u, bad)
	if len(core.tells) != 1 || len(core.tells[0]) != 1 || core.dones != 1 {
		t.Fatalf("told %v", core.tells)
	}
	*at = at.Add(tellAnyway)
	pass(t, u, bad)
	if len(core.tells) != 2 || len(core.tells[1]) != 0 || core.dones != 2 {
		t.Fatalf("told %v after a while", core.tells)
	}
	again := newUploader(core.fakeCore)
	again.api, again.now, again.fullAt = core, u.now, u.fullAt
	pass(t, again, bad)
	if len(core.tells) != 3 || len(core.tells[2]) != 0 {
		t.Fatalf("told %v after a restart", core.tells)
	}
}

// Before a full scan the ended sessions' files are not listed: nothing is told, or each would read
// as sent. A session core has no row of is told again, and one this run has not sent is not named.
func TestCoreIsToldOfTheSessionsItKnows(t *testing.T) {
	core, u, at := newUnsentCore(t)
	core.refuse = map[string]bool{"uploads/bad.txt": true}
	core.noRow = sessionB
	bad := in(file(t, t.TempDir(), "uploads/bad.txt", "b", false, time.Hour), sessionB)
	full := u.fullAt
	u.fullAt = time.Time{}
	pass(t, u, bad)
	if core.reads != 0 || len(core.tells) != 0 {
		t.Fatalf("told %v before a full scan", core.tells)
	}
	u.fullAt = full
	pass(t, u, bad)
	*at = at.Add(tellEvery)
	core.noRow = ""
	pass(t, u, bad)
	if core.kept[sessionB].Unsent != 1 {
		t.Fatalf("told %v, core has %v", core.tells, core.kept)
	}
	u.o.Known = func(string) bool { return false }
	*at = at.Add(tellEvery)
	pass(t, u, bad, in(bad, sessionC))
	if _, named := core.kept[sessionC]; named || core.kept[sessionB].Unsent != 1 {
		t.Fatalf("core has %v", core.kept)
	}
}

// Many sessions go in pages, the last of which says that core has them all. After a failure core is
// left alone for a while, then what it holds is read again.
func TestCoreIsToldInPages(t *testing.T) {
	core, u, at := newUnsentCore(t)
	u.unsendable = map[string]int{}
	for i := range tellPage + 1 {
		u.unsendable[fmt.Sprintf("00000000-0000-4000-8000-%012d", i)] = 1
	}
	core.err = errors.New("no answer")
	pass(t, u)
	core.err = nil
	*at = at.Add(tellEvery)
	pass(t, u)
	if len(core.tells) != 0 {
		t.Fatalf("told %d pages right after a failure", len(core.tells))
	}
	*at = at.Add(tellFailedWait)
	pass(t, u)
	if len(core.tells) != 2 || len(core.tells[1]) != 1 || core.dones != 1 || len(core.kept) != tellPage+1 || core.reads != 2 {
		t.Fatalf("%d pages, %d done, %d kept, %d reads", len(core.tells), core.dones, len(core.kept), core.reads)
	}
}
