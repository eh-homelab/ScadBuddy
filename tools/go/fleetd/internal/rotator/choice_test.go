package rotator

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
)

// A person's say over the machine's login (#11537, #11538): the rescan poll carries a login they
// chose, which fleetd moves each config dir to, and the machine's lock, which core keeps.

const choiceKey = "POST /machines/" + machineID + "/login-choice"

func (f *fakeCore) set(change func()) { f.mu.Lock(); defer f.mu.Unlock(); change() }

func choose(id string) *LoginSay { return &LoginSay{Seq: 1, Chosen: &id} }

// listen has r hear core's say once, as its poll does, with r's loop running.
func (e *env) listen(r *Rotator) {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	core := e.opts.Core.(*HTTPCore)
	st, err := core.RescanState(ctx)
	if err != nil {
		e.t.Fatal(err)
	}
	r.hear(ctx, core, st.Login)
}

// result is what fleetd told core of the choice: the one dir's result, or "" when it told nothing.
func (e *env) result() string {
	e.t.Helper()
	told := e.core.bodies(choiceKey)
	if len(told) == 0 {
		return ""
	}
	results := told[len(told)-1].body["results"].([]any)
	if len(results) != 1 || results[0].(map[string]any)["config_dir"] != e.cfg {
		e.t.Fatalf("results %v", results)
	}
	return results[0].(map[string]any)["result"].(string)
}

func TestAChosenLoginMovesTheDirByTheRotationsPath(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"third"}
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.rescan(r)
	e.core.reset()
	e.core.set(func() { e.core.say = choose("new") })
	e.listen(r)
	equalKeys(t, e.core.keys(), []string{"GET /machines/" + machineID + "/rescan", "POST /leases", "PUT /leases/old",
		"DELETE /leases/old", "POST /rotations", choiceKey})
	if got := e.login(); got != newLogin {
		t.Fatalf("login %s", got)
	}
	lease := e.core.bodies("POST /leases")[0].body
	if lease["chosen"] != "new" || fmt.Sprint(lease["replacing"]) != "map[credential_id:old lease_epoch:1]" {
		t.Errorf("lease body %v", lease)
	}
	if why := e.core.bodies("POST /rotations")[0].body["reason"]; why != chosenReason {
		t.Errorf("rotation reason %v", why)
	}
	if e.result() != choiceMoved {
		t.Errorf("result %q", e.result())
	}
	// Core has the choice as run: the next poll does nothing.
	e.core.reset()
	e.listen(r)
	equalKeys(t, e.core.keys(), []string{"GET /machines/" + machineID + "/rescan"})
}

func TestAChosenLoginTheDirHasIsReportedAndChangesNothing(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.core.set(func() { e.core.say = choose("old") })
	e.listen(r)
	if e.result() != choiceAlready || len(e.core.bodies("POST /leases")) != 0 || e.login() != oldLogin {
		t.Fatalf("result %q, calls %v", e.result(), e.core.keys())
	}
}

// The sessions that stopped on the old login's limit are told to continue after a person's move too.
func TestAChoiceTellsTheStoppedSessionsToContinue(t *testing.T) {
	e := newEnv(t, true)
	e.core.recoversAt = "2026-10-25T10:00:00Z"
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.run(r)
	e.core.set(func() { e.core.say = choose("new") })
	e.listen(r)
	e.rescan(r)
	if len(e.core.bodies("POST /rotations/00000000-0000-4000-8000-0000000000aa/continue")) != 1 {
		t.Fatalf("no continue: %v", e.core.keys())
	}
}

// A login that is not in the pool has its only copy in the dir, so a choice does not replace it.
func TestAChoiceNeverReplacesALoginThePoolLacks(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-z")
	before := e.login()
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.core.set(func() { e.core.say = choose("new") })
	e.listen(r)
	if e.result() != choiceNotInPool || e.login() != before {
		t.Fatalf("result %q, login %s", e.result(), e.login())
	}
}

func TestADirWithNoLoginGetsTheChosenOne(t *testing.T) {
	e := newEnv(t, false)
	if err := os.Remove(filepath.Join(e.cfg, ".credentials.json")); err != nil {
		t.Fatal(err)
	}
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.core.set(func() { e.core.say = choose("third") })
	e.listen(r)
	if e.result() != choiceMoved || e.login() != thirdLogin {
		t.Fatalf("result %q, login %s", e.result(), e.login())
	}
}

func TestAChoiceCoreCannotGiveIsReported(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.core.queue("POST /leases", answer{status: 409, reason: "login-unusable"})
	e.core.set(func() { e.core.say = choose("new") })
	e.listen(r)
	if e.result() != choiceUnusable || e.login() != oldLogin {
		t.Fatalf("result %q", e.result())
	}
}

// A passing failure is tried again at the next poll, and reported as failed after choiceRetryFor.
func TestAChoiceIsTriedAgainAfterAPassingFailure(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.core.queue("POST /leases", answer{status: 503}, answer{status: 503})
	e.core.set(func() { e.core.say = choose("new") })
	e.listen(r)
	if e.result() != "" || e.login() != oldLogin {
		t.Fatalf("reported %q after one failure", e.result())
	}
	e.clock.add(choiceRetryFor)
	e.listen(r)
	if e.result() != choiceFailed {
		t.Fatalf("result %q after %s", e.result(), choiceRetryFor)
	}

	// A new choice starts over. Its report is sent again without a second move.
	e.core.reset()
	e.core.queue(choiceKey, answer{status: 503})
	next := "new"
	e.core.set(func() { e.core.say = &LoginSay{Seq: 2, Chosen: &next} })
	e.listen(r)
	e.listen(r)
	if n := len(e.core.bodies("POST /leases")); n != 1 || len(e.core.bodies(choiceKey)) != 2 || e.result() != choiceMoved {
		t.Fatalf("%d leases, result %q: %v", n, e.result(), e.core.keys())
	}
}

// A choice that a later one replaced while fleetd ran it is no failure, and the later one is run.
func TestAReplacedChoiceGivesWayToTheLaterOne(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.core.queue("POST /leases", answer{status: 409, reason: "not-chosen"})
	e.core.set(func() { e.core.say = choose("third") })
	e.listen(r)
	if e.result() != "" || e.login() != oldLogin {
		t.Fatalf("result %q, login %s", e.result(), e.login())
	}
	later := "new"
	e.core.set(func() { e.core.say = &LoginSay{Seq: 2, Chosen: &later} })
	e.listen(r)
	if e.result() != choiceMoved || e.login() != newLogin {
		t.Fatalf("result %q, login %s", e.result(), e.login())
	}
}

// Core answers a holding that fleetd never got before it takes a new login: fleetd installs only the
// chosen one.
func TestAnotherHoldingThanTheChosenOneIsReleased(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.core.set(func() { e.core.say, e.core.orphan = choose("new"), "third" })
	e.listen(r)
	if e.login() != oldLogin || len(e.core.bodies("DELETE /leases/third")) != 1 || e.result() != "" {
		t.Fatalf("login %s, calls %v", e.login(), e.core.keys())
	}
	e.listen(r)
	if e.login() != newLogin || e.result() != choiceMoved {
		t.Fatalf("login %s, result %q", e.login(), e.result())
	}
}

// A login chosen at its usage limit (#11623) is kept, though core answers its adoption withheld at a
// restart, until a session meets the limit. From there it rotates as any other, after a restart too.
func TestAChosenLoginAtItsLimitIsKeptUntilASessionMeetsIt(t *testing.T) {
	e := newEnv(t, true)
	e.core.shared["new"] = true
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.core.set(func() { e.core.say = choose("new") })
	e.listen(r)
	if e.result() != choiceMoved || e.login() != newLogin || !e.state0().Lease.Chosen {
		t.Fatalf("result %q, state %+v", e.result(), e.state0().Lease)
	}
	e.core.set(func() {
		e.core.say, e.core.leases = nil, []string{"third"}
		e.core.withheld["new"] = clockStart.Add(time.Hour).Format(time.RFC3339)
	})
	restarted := func() *Rotator {
		r := e.rotator()
		for range 2 {
			e.clock.add(RotateEvery)
			r.Step(context.Background(), e.rows())
		}
		return r
	}
	restarted().Close()
	if e.login() != newLogin {
		t.Fatalf("a restart moved the dir off the chosen login: %v", e.core.keys())
	}

	e.core.set(func() { e.core.locked, e.core.recoversAt = true, clockStart.Add(time.Hour).Format(time.RFC3339) })
	r = restarted()
	e.appendLine(usageLimitLine, limitUUID, e.clock.now())
	r.Step(context.Background(), e.rows())
	if e.login() != newLogin || e.state0().Lease.Chosen {
		t.Fatalf("login %s, state %+v", e.login(), e.state0().Lease)
	}
	r.Close()
	e.core.set(func() { e.core.locked, e.core.recoversAt = false, "" })
	restarted().Close()
	if e.login() != thirdLogin {
		t.Fatalf("the dir stayed at the limit a session met: %v", e.core.keys())
	}
}

// The choice holds for the cooldown it was made in. When another machine's sessions bring the login to
// its limit later, a restart rotates the dir as any other.
func TestALaterCooldownOfAChosenLoginRotates(t *testing.T) {
	for _, c := range []struct {
		name string
		// between runs after a restart in the first cooldown, and before one in the next.
		between func(e *env, restart func())
	}{
		{"a restart saw it usable", func(e *env, restart func()) {
			e.core.set(func() { delete(e.core.withheld, "new") })
			restart()
		}},
		{"the cooldown's end passed", func(e *env, _ func()) { e.clock.add(time.Hour) }},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := newEnv(t, true)
			e.core.shared["new"] = true
			r := e.rotator()
			e.start(r)
			e.run(r)
			e.core.set(func() { e.core.say = choose("new") })
			e.listen(r)
			restart := func() {
				r := e.rotator()
				for range 2 {
					e.clock.add(RotateEvery)
					r.Step(context.Background(), e.rows())
				}
				r.Close()
			}
			cools := func() {
				e.core.set(func() { e.core.withheld["new"] = e.clock.now().Add(time.Hour).Format(time.RFC3339) })
			}
			e.core.set(func() { e.core.say, e.core.leases = nil, []string{"third"} })
			cools()
			restart()
			if e.login() != newLogin {
				t.Fatalf("a restart in the chosen cooldown moved the dir: %v", e.core.keys())
			}
			c.between(e, restart)
			if e.login() != newLogin {
				t.Fatalf("a usable login was moved: %v", e.core.keys())
			}
			cools()
			restart()
			if e.login() != thirdLogin {
				t.Fatalf("the dir stayed on the login in its later cooldown: %v", e.core.keys())
			}
		})
	}
}

func TestNoRotateRunsNoChoice(t *testing.T) {
	e := newEnv(t, true)
	e.opts.NoRotate = true
	r := e.rotator()
	e.start(r)
	e.run(r)
	e.core.set(func() { e.core.say = choose("new") })
	e.listen(r)
	if e.result() != choiceNoRotate || e.login() != oldLogin {
		t.Fatalf("result %q", e.result())
	}
}

// A locked machine's login reaches its limit: the event is sent, the dir keeps its login until core
// says it recovers, and an unlock rotates it at the next poll, not at that time.
func TestALockedMachineWaitsAndAnUnlockRotatesItAtOnce(t *testing.T) {
	e := newEnv(t, true)
	e.core.set(func() {
		e.core.locked, e.core.recoversAt, e.core.say = true, "2026-10-25T10:00:00Z", &LoginSay{Locked: true}
	})
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	if len(e.core.bodies("POST /events")) != 1 || len(e.core.bodies("POST /leases")) != 1 || e.login() != oldLogin {
		t.Fatalf("calls %v, login %s", e.core.keys(), e.login())
	}
	e.clock.add(2 * time.Minute)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /leases")); n != 1 {
		t.Fatalf("%d leases asked while locked, want 1", n)
	}

	e.run(r)
	e.listen(r)
	e.core.set(func() {
		e.core.locked, e.core.recoversAt, e.core.leases, e.core.say = false, "", []string{"new"}, &LoginSay{}
	})
	e.listen(r)
	if e.login() != newLogin {
		t.Fatalf("login %s after the unlock: %v", e.login(), e.core.keys())
	}
}

// A set of logins (#11548), and a changed one, end a locked machine's wait, once each: core may have one to give now.
func TestALockToASetEndsTheWait(t *testing.T) {
	e := newEnv(t, true)
	say := func(set ...string) {
		e.core.set(func() { e.core.say = &LoginSay{Locked: true, LockTo: set} })
	}
	say()
	e.core.set(func() { e.core.locked, e.core.recoversAt = true, "2026-10-25T10:00:00Z" })
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.run(r)
	asked := func() int { return len(e.core.bodies("POST /leases")) }
	e.listen(r)
	if asked() != 1 {
		t.Fatalf("%d leases asked, want 1", asked())
	}
	say("old", "third")
	e.listen(r)
	e.listen(r)
	if asked() != 2 || e.login() != oldLogin {
		t.Fatalf("%d leases asked after the set, want 2; login %s", asked(), e.login())
	}
	// Back to a plain lock: core has nothing more to give, so the wait goes on.
	say()
	e.listen(r)
	if asked() != 2 {
		t.Fatalf("%d leases asked after the set ended, want 2", asked())
	}
	say("new", "old")
	e.core.set(func() { e.core.locked, e.core.recoversAt, e.core.leases = false, "", []string{"new"} })
	e.listen(r)
	if e.login() != newLogin {
		t.Fatalf("login %s after the set changed: %v", e.login(), e.core.keys())
	}
}

// An older core's poll names no say.
func TestAnOlderCoreHasNoSay(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	r.Step(context.Background(), []discover.Row{})
	e.listen(r)
	if e.result() != "" {
		t.Fatalf("result %q", e.result())
	}
}
