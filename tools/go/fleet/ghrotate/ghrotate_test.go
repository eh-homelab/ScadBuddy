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
	claimErr, coreErr  error
	recordErr          error
	failed             string
	lost               bool
	overwriteOnObserve bool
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

type fakeCore rig

func (c *fakeCore) Claim(context.Context) ([]sbfleet.Target, error) {
	if c.claimErr != nil {
		return nil, c.claimErr
	}
	return []sbfleet.Target{c.target}, nil
}

func (c *fakeCore) Credential(_ context.Context, id string) (sbfleet.Revealed, error) {
	(*rig)(c).call("credential %s", id)
	return c.next, c.coreErr
}

func (c *fakeCore) Record(_ context.Context, id string, set sbfleet.Revealed, at time.Time) (sbfleet.Target, error) {
	(*rig)(c).call("record %s %s %d %s", id, set.Credential.ID, set.Epoch, at.Format(time.TimeOnly))
	return c.target, c.recordErr
}

func (c *fakeCore) Observed(_ context.Context, id string, at *time.Time) (sbfleet.Target, error) {
	seen := "gone"
	if at != nil {
		seen = at.Format(time.TimeOnly)
	}
	(*rig)(c).call("observed %s %s", id, seen)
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

type fakeGitHub rig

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
	r.want(r.step(), "credential t1", "set "+widgets, "read "+widgets, "record t1 c1 3 01:00:00")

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
	r.want(r.step(), "read "+widgets, "observed t1 01:00:00", "credential t1", "set "+widgets, "read "+widgets,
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
			r.want(r.step(), "credential t1")
			r.now = r.now.Add(tc.wait - time.Second)
			r.want(r.step())
			r.now = r.now.Add(time.Second)
			r.want(r.step(), "credential t1")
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
			[]string{"credential t1", "set " + widgets, "failed t1"}, false},
		"no installation": {func(r *rig) { r.setErr = errors.Join(ghsecrets.ErrNotInstalled, errors.New("422")) },
			[]string{"credential t1", "set " + widgets, "failed t1"}, true},
		"no such repository": {func(r *rig) { r.setErr = errors.Join(ghsecrets.ErrNotFound, errors.New("404")) },
			[]string{"credential t1", "set " + widgets, "failed t1"}, true},
		"the read after the write": {func(r *rig) { r.readErr = errors.New("GitHub answered 502") },
			[]string{"credential t1", "set " + widgets, "read " + widgets, "failed t1"}, false},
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
	r.want(r.step(), "credential t1")
	// A write that core did not record is written again: core keeps it pending.
	r.coreErr, r.recordErr = nil, errors.New("core answered 503")
	r.want(r.step(), "credential t1", "set "+widgets, "read "+widgets, "record t1 c1 3 01:00:00")
	r.want(r.step())
	r.now = r.now.Add(retryAfter)
	r.recordErr = nil
	r.want(r.step(), "credential t1", "set "+widgets, "read "+widgets, "record t1 c1 3 01:05:00")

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
