package ghrotate

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/ghsecrets"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/sbfleet"
)

const madeUp = "made-up-token-value"

// rig is a worker over a fake core and a fake GitHub that write down what they are asked.
type rig struct {
	t      *testing.T
	w      *Worker
	now    time.Time
	calls  []string
	logs   bytes.Buffer
	target sbfleet.Target
	// next is what core reveals.
	next sbfleet.Revealed
	// secretAt is GitHub's updated_at of the secret, zero when it does not exist.
	secretAt           time.Time
	setErr, readErr    error
	readBackErr        error // of the read after a write
	claimErr, coreErr  error
	recordErr          error
	failed             string
	lost               bool
	overwriteOnObserve bool
	overwriteOnReveal  bool

	// runs is what GitHub lists as failed, and ran the runs it reads one by one.
	runs               []ghsecrets.Run
	ran                map[int64]ghsecrets.Run
	failures           map[int64][]ghsecrets.Failure
	runsErr, jobsErr   error
	limitErr, rerunErr error
	readRunErr         error
	again, check       []sbfleet.Attempt
	resets             time.Time
}

func ptr[T any](v T) *T { return &v }

func newRig(t *testing.T) *rig {
	t.Helper()
	r := &rig{t: t, now: time.Date(2026, 12, 24, 1, 0, 0, 0, time.UTC),
		target: sbfleet.Target{ID: "t1", GitHub: sbfleet.GitHubTarget{Owner: "acme", Repo: ptr("widgets"),
			Name: "CLAUDE_CODE_OAUTH_TOKEN", Wants: ptr("first-set")}},
		next: sbfleet.Revealed{Credential: &sbfleet.Credential{ID: "c1"}, Epoch: 3, Reason: "first-set", Secret: madeUp}}
	var err error
	r.w, err = New((*fakeCore)(r), (*fakeGitHub)(r), Options{Logger: slog.New(slog.NewTextHandler(&r.logs, nil)),
		Now: func() time.Time { return r.now }})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *rig) call(format string, args ...any) {
	r.calls = append(r.calls, fmt.Sprintf(format, args...))
}

// step runs one step and answers what it called.
func (r *rig) step() []string {
	r.t.Helper()
	r.calls = nil
	r.w.Step(context.Background())
	if strings.Contains(r.logs.String(), madeUp) {
		r.t.Fatalf("the log holds the value: %s", r.logs.String())
	}
	return r.calls
}

func (r *rig) want(got []string, want ...string) {
	r.t.Helper()
	if !slices.Equal(got, want) {
		r.t.Fatalf("called %q, want %q", got, want)
	}
}

// held is the target after a set: core wants nothing for it.
func (r *rig) held() {
	r.target.CredentialID, r.target.GitHub.Wants = ptr("c1"), nil
	r.secretAt = r.now
}

// shown is a secret's updated_at as the calls show it.
func shown(at *time.Time) string {
	if at == nil {
		return "gone"
	}
	return at.Format(time.TimeOnly)
}

type fakeCore rig

func (c *fakeCore) Claim(context.Context) ([]sbfleet.Target, error) {
	if c.claimErr != nil {
		return nil, c.claimErr
	}
	return []sbfleet.Target{c.target}, nil
}

func (c *fakeCore) Credential(_ context.Context, id string, at *time.Time) (sbfleet.Revealed, error) {
	(*rig)(c).call("credential %s %s", id, shown(at))
	if c.overwriteOnReveal {
		c.target.GitHub.OverwrittenAt, c.target.GitHub.Wants = ptr(c.now), nil
		return sbfleet.Revealed{}, sbfleet.ErrNotWanted
	}
	return c.next, c.coreErr
}

func (c *fakeCore) Record(_ context.Context, id string, set sbfleet.Revealed, at time.Time) (sbfleet.Target, error) {
	(*rig)(c).call("record %s %s %d %s", id, set.Credential.ID, set.Epoch, at.Format(time.TimeOnly))
	return c.target, c.recordErr
}

func (c *fakeCore) Observed(_ context.Context, id string, at *time.Time) (sbfleet.Target, error) {
	(*rig)(c).call("observed %s %s", id, shown(at))
	if c.overwriteOnObserve {
		c.target.GitHub.OverwrittenAt, c.target.GitHub.Wants = ptr(c.now), nil
	}
	return c.target, nil
}

func (c *fakeCore) Failed(_ context.Context, id, message string, lost bool) (sbfleet.Target, error) {
	(*rig)(c).call("failed %s", id)
	c.failed, c.lost = message, lost
	return c.target, nil
}

func (c *fakeCore) Limited(_ context.Context, id string, a sbfleet.Attempt, started, reset time.Time) (sbfleet.Target, error) {
	(*rig)(c).call("limited %s %d/%d %s", id, a.RunID, a.Number, started.Format(time.TimeOnly))
	c.resets = reset
	if c.limitErr == nil {
		c.target.GitHub.Wants = ptr("credential-cooling-down")
	}
	return c.target, c.limitErr
}

func (c *fakeCore) Reruns(context.Context, string) (rerun, check []sbfleet.Attempt, err error) {
	rerun, check, c.again = c.again, c.check, nil
	return rerun, check, c.coreErr
}

func (c *fakeCore) RanAgain(_ context.Context, id string, a sbfleet.Attempt, outcome string) error {
	(*rig)(c).call("%s %s %d/%d", outcome, id, a.RunID, a.Number)
	c.check = nil
	return nil
}

type fakeGitHub rig

func (g *fakeGitHub) FailedRuns(_ context.Context, owner, repo, file, etag string) ([]ghsecrets.Run, string, error) {
	if g.runsErr != nil {
		return nil, "", g.runsErr
	}
	now := fmt.Sprint(g.runs)
	if etag == now {
		return nil, etag, ghsecrets.ErrNotModified
	}
	(*rig)(g).call("list %s/%s %s", owner, repo, file)
	return g.runs, now, nil
}

func (g *fakeGitHub) ReadRun(_ context.Context, _, _ string, id int64) (ghsecrets.Run, error) {
	if g.readRunErr != nil {
		return ghsecrets.Run{}, g.readRunErr
	}
	run, ok := g.ran[id]
	if !ok {
		return run, ghsecrets.ErrNotFound
	}
	return run, nil
}

func (g *fakeGitHub) Failures(_ context.Context, r ghsecrets.Run) ([]ghsecrets.Failure, error) {
	(*rig)(g).call("errors of %d/%d", r.ID, r.Attempt)
	return g.failures[r.ID], g.jobsErr
}

func (g *fakeGitHub) Rerun(_ context.Context, r ghsecrets.Run) error {
	(*rig)(g).call("rerun %d/%d", r.ID, r.Attempt)
	return g.rerunErr
}

func (g *fakeGitHub) Set(_ context.Context, t ghsecrets.Target, value []byte) error {
	(*rig)(g).call("set %s", t)
	if string(value) != madeUp {
		g.t.Errorf("set %q", value)
	}
	if g.setErr == nil {
		g.secretAt = g.now
	}
	return g.setErr
}

func (g *fakeGitHub) UpdatedAt(_ context.Context, t ghsecrets.Target) (time.Time, error) {
	(*rig)(g).call("read %s", t)
	if n := len(g.calls); g.readBackErr != nil && n > 1 && strings.HasPrefix(g.calls[n-2], "set ") {
		return time.Time{}, g.readBackErr
	}
	if g.readErr != nil {
		return time.Time{}, g.readErr
	}
	if g.secretAt.IsZero() {
		return time.Time{}, ghsecrets.ErrNotFound
	}
	return g.secretAt, nil
}

const widgets = "repo acme/widgets secret CLAUDE_CODE_OAUTH_TOKEN"

func TestAFirstSetIsWrittenAndRecordedWithGitHubsTime(t *testing.T) {
	r := newRig(t)
	r.want(r.step(), "read "+widgets, "observed t1 gone", "credential t1 gone", "set "+widgets, "read "+widgets,
		"record t1 c1 3 01:00:00")

	// Then the secret is only read, once a check.
	r.held()
	r.want(r.step())
	r.now = r.now.Add(checkEvery)
	r.want(r.step(), "read "+widgets, "observed t1 01:00:00")
	r.want(r.step())
}

func TestARotationReadsTheSecretFirst(t *testing.T) {
	r := newRig(t)
	r.held()
	r.want(r.step(), "read "+widgets, "observed t1 01:00:00")
	// It wants another credential before its next check: it does not wait for that.
	r.target.GitHub.Wants, r.next.Credential.ID = ptr("credential-cooling-down"), "c2"
	r.now = r.now.Add(Every)
	r.want(r.step(), "read "+widgets, "observed t1 01:00:00", "credential t1 01:00:00", "set "+widgets, "read "+widgets,
		"record t1 c2 3 01:02:00")
}

func TestASecretSomeoneElseWroteIsNotReplaced(t *testing.T) {
	r := newRig(t)
	r.held()
	r.target.GitHub.Wants = ptr("credential-cooling-down")
	r.overwriteOnObserve = true
	r.want(r.step(), "read "+widgets, "observed t1 01:00:00")
	// Nor is it looked at again, until a person resumes it.
	r.now = r.now.Add(time.Hour)
	r.want(r.step())
}

func TestAnOverwriteThatCoreFindsAtTheRevealIsLogged(t *testing.T) {
	r := newRig(t)
	r.held()
	r.target.GitHub.Wants = ptr("credential-cooling-down")
	r.overwriteOnReveal = true
	r.want(r.step(), "read "+widgets, "observed t1 01:00:00", "credential t1 01:00:00", "observed t1 01:00:00")
	if n := strings.Count(r.logs.String(), "someone else wrote the secret"); n != 1 {
		t.Fatalf("warned %d times: %s", n, r.logs.String())
	}
	r.now = r.now.Add(time.Hour)
	r.want(r.step())
}

func TestADeletedSecretIsObservedAsGone(t *testing.T) {
	r := newRig(t)
	r.held()
	r.secretAt = time.Time{}
	r.want(r.step(), "read "+widgets, "observed t1 gone")
}

func TestAnEmptyPoolIsAskedAgainWhenOneRecovers(t *testing.T) {
	for name, tc := range map[string]struct {
		in   *time.Duration
		wait time.Duration
	}{
		"in a while":    {ptr(5 * time.Minute), 5 * time.Minute},
		"in a week":     {ptr(7 * 24 * time.Hour), noneMax},
		"a moment ago":  {ptr(-time.Second), noneMin},
		"none recovers": {nil, noneMax},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			r.next = sbfleet.Revealed{}
			if tc.in != nil {
				r.next.RecoversAt = ptr(r.now.Add(*tc.in))
			}
			r.want(r.step(), "read "+widgets, "observed t1 gone", "credential t1 gone")
			r.now = r.now.Add(tc.wait - time.Second)
			r.want(r.step())
			r.now = r.now.Add(time.Second)
			r.want(r.step(), "read "+widgets, "observed t1 gone", "credential t1 gone")
		})
	}
}

func TestAFailureIsToldToCoreAndWaits(t *testing.T) {
	for name, tc := range map[string]struct {
		fail  func(r *rig)
		calls []string
		lost  bool
	}{
		"the write": {func(r *rig) { r.setErr = errors.New("GitHub answered 500\nretry") },
			[]string{"read " + widgets, "observed t1 gone", "credential t1 gone", "set " + widgets, "failed t1"}, false},
		"no installation": {func(r *rig) { r.setErr = errors.Join(ghsecrets.ErrNotInstalled, errors.New("422")) },
			[]string{"read " + widgets, "observed t1 gone", "credential t1 gone", "set " + widgets, "failed t1"}, true},
		"no such repository": {func(r *rig) { r.setErr = errors.Join(ghsecrets.ErrNotFound, errors.New("404")) },
			[]string{"read " + widgets, "observed t1 gone", "credential t1 gone", "set " + widgets, "failed t1"}, true},
		"the read before the write": {func(r *rig) { r.readErr = errors.New("GitHub answered 502") },
			[]string{"read " + widgets, "failed t1"}, false},
		"an uninstalled App before a check": {func(r *rig) {
			r.held()
			r.readErr = errors.Join(ghsecrets.ErrNotInstalled, ghsecrets.ErrNotFound)
		}, []string{"read " + widgets, "failed t1"}, true},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			tc.fail(r)
			r.want(r.step(), tc.calls...)
			if r.lost != tc.lost || r.failed == "" || strings.ContainsAny(r.failed, "\n") {
				t.Fatalf("told core %q, lost %v", r.failed, r.lost)
			}
			r.now = r.now.Add(retryAfter - time.Second)
			r.want(r.step())
			r.now = r.now.Add(time.Second)
			r.want(r.step(), tc.calls...)
		})
	}
}

func TestCoresRefusals(t *testing.T) {
	r := newRig(t)
	r.coreErr = sbfleet.ErrNotWanted
	r.want(r.step(), "read "+widgets, "observed t1 gone", "credential t1 gone", "observed t1 gone")
	if strings.Contains(r.logs.String(), "someone else") {
		t.Fatalf("a target that wants nothing is logged as overwritten: %s", r.logs.String())
	}
	// A write that core did not record is written again: core keeps it pending.
	r.coreErr, r.recordErr = nil, errors.New("core answered 503")
	r.want(r.step(), "read "+widgets, "observed t1 gone", "credential t1 gone", "set "+widgets, "read "+widgets,
		"record t1 c1 3 01:00:00")
	r.want(r.step())
	r.now = r.now.Add(retryAfter)
	r.recordErr = nil
	// Core learns the time of the write it did not record.
	r.want(r.step(), "read "+widgets, "observed t1 01:00:00", "credential t1 01:00:00", "set "+widgets, "read "+widgets,
		"record t1 c1 3 01:05:00")

	// Nor is one that the worker could not read back recorded.
	r.now, r.readBackErr = r.now.Add(Every), errors.New("GitHub answered 502")
	r.want(r.step(), "read "+widgets, "observed t1 01:05:00", "credential t1 01:05:00", "set "+widgets, "read "+widgets,
		"failed t1")

	r.claimErr = errors.New("core is down")
	r.want(r.step())
}

func TestAnOrganisationSecretKeepsItsVisibility(t *testing.T) {
	got := secret(sbfleet.Target{GitHub: sbfleet.GitHubTarget{Owner: "acme", Name: "T", Visibility: ptr("selected"),
		SelectedRepositoryIDs: []int64{7}}})
	if got.Repo != "" || got.Visibility != "selected" || !slices.Equal(got.SelectedRepositoryIDs, []int64{7}) {
		t.Fatalf("%+v", got)
	}
}

func TestPlain(t *testing.T) {
	if got := plain("a\nb\x7fc"); got != "a b c" {
		t.Errorf("%q", got)
	}
	if got := plain(strings.Repeat("é", errorMax+5)); len([]rune(got)) != errorMax {
		t.Errorf("%d characters", len([]rune(got)))
	}
}
