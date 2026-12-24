package ghrotate

import (
	"errors"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/ghsecrets"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/sbfleet"
)

const limitText = "code review did not complete: You've hit your 5-hour limit · resets 3:20am (UTC)"

// reading is a rig whose secret is set and read by claude.yml, with nothing to check.
func reading(t *testing.T) *rig {
	t.Helper()
	r := newRig(t)
	r.held()
	r.target.GitHub.Workflows = []sbfleet.Reader{{Repo: "widgets", File: "claude.yml"}}
	r.w.checks["t1"] = r.now.Add(24 * 365 * time.Hour)
	r.ran, r.failures = map[int64]ghsecrets.Run{}, map[int64][]ghsecrets.Failure{}
	return r
}

func (r *rig) run(id int64, number int) ghsecrets.Run {
	return ghsecrets.Run{Owner: "acme", Repo: "widgets", ID: id, Attempt: number, Status: "completed",
		Conclusion: "failure", StartedAt: r.now.Add(-10 * time.Minute), HeadRepo: "Acme/widgets"}
}

// fails lists a failed run whose job said message.
func (r *rig) fails(run ghsecrets.Run, message string) {
	r.runs = append([]ghsecrets.Run{run}, r.runs...)
	r.failures[run.ID] = []ghsecrets.Failure{{Message: "Process completed with exit code 1."},
		{Started: r.now.Add(-9 * time.Minute), Ended: r.now.Add(-time.Minute), Message: message}}
}

func TestALimitedRunMovesTheSecretAndIsRunAgain(t *testing.T) {
	r := reading(t)
	r.want(r.step(), "list acme/widgets claude.yml")
	r.fails(r.run(42, 1), limitText)
	r.next.Credential.ID = "c2"
	r.want(r.step(), "list acme/widgets claude.yml", "errors of 42/1", "limited t1 42/1 00:51:00",
		"read "+widgets, "observed t1 01:00:00", "credential t1 01:00:00", "set "+widgets, "read "+widgets, "record t1 c2 3 01:00:00")
	if want := time.Date(2026, 12, 24, 3, 20, 0, 0, time.UTC); !r.resets.Equal(want) {
		t.Errorf("resets %s, want %s", r.resets, want)
	}

	// Core lets the run go; its errors are read once.
	r.target.GitHub.Wants, r.again = nil, []sbfleet.Attempt{{Repo: "widgets", RunID: 42, Number: 1}}
	r.ran[42] = r.run(42, 1)
	r.want(r.step(), "rerun 42/1")

	// Its end is told once it ended.
	again := r.run(42, 2)
	again.Status, again.Conclusion = "in_progress", ""
	r.ran[42], r.check = again, []sbfleet.Attempt{{Repo: "widgets", RunID: 42, Number: 1}}
	r.want(r.step())
	again.Status, again.Conclusion = "completed", "success"
	r.ran[42] = again
	r.want(r.step(), "passed t1 42/1")
}

func TestWhatARerunCameTo(t *testing.T) {
	for name, tc := range map[string]struct {
		message  string
		limitErr error
		calls    []string
	}{
		"failed":  {"Reached maximum number of turns (50)", nil, []string{"errors of 42/2", "failed t1 42/1"}},
		"limited": {limitText, nil, []string{"errors of 42/2", "limited t1 42/2 00:51:00", "limited t1 42/1"}},
		"limited on a value that is not the rotator's": {limitText, sbfleet.ErrNotTheRotators,
			[]string{"errors of 42/2", "limited t1 42/2 00:51:00", "failed t1 42/1"}},
	} {
		t.Run(name, func(t *testing.T) {
			r := reading(t)
			r.step()
			r.fails(r.run(42, 2), tc.message)
			r.runs = nil // only the check sees it
			r.ran[42], r.check = r.run(42, 2), []sbfleet.Attempt{{Repo: "widgets", RunID: 42, Number: 1}}
			r.limitErr = tc.limitErr
			r.want(r.step(), tc.calls...)
		})
	}
}

func TestARunThatIsNotRunAgain(t *testing.T) {
	r := reading(t)
	r.step()
	r.again = []sbfleet.Attempt{{Repo: "widgets", RunID: 42, Number: 1}, {Repo: "widgets", RunID: 43, Number: 1},
		{Repo: "widgets", RunID: 44, Number: 1}}
	r.ran[42], r.ran[43] = r.run(42, 2), r.run(43, 1) // someone re-ran 42, and 44 is gone
	r.rerunErr = errors.New("GitHub answered 502")
	r.want(r.step(), "superseded t1 42/1", "rerun 43/1", "unsent t1 43/1", "refused t1 44/1")

	// A read that failed re-ran nothing, so core lets the run go again.
	r.again, r.readRunErr = []sbfleet.Attempt{{Repo: "widgets", RunID: 43, Number: 1}}, errors.New("connection reset")
	r.want(r.step(), "unsent t1 43/1")
	r.again, r.readRunErr, r.rerunErr = []sbfleet.Attempt{{Repo: "widgets", RunID: 43, Number: 1}}, nil, nil
	r.want(r.step(), "rerun 43/1")
}

func TestRunsThatSayNothingOfTheCredential(t *testing.T) {
	r := reading(t)
	fork, old, other := r.run(1, 1), r.run(2, 1), r.run(3, 1)
	fork.HeadRepo = "someone/widgets"
	old.StartedAt = r.now.Add(-lookBack - time.Second)
	r.fails(fork, limitText)
	r.fails(old, limitText)
	r.fails(other, "Reached maximum number of turns (50)")
	r.want(r.step(), "list acme/widgets claude.yml", "errors of 3/1")
	r.want(r.step())

	// A job that read a value from before the rotator is told once, and not again.
	r.limitErr = sbfleet.ErrNotTheRotators
	r.fails(r.run(4, 1), limitText)
	r.want(r.step(), "list acme/widgets claude.yml", "errors of 4/1", "limited t1 4/1 00:51:00")
	r.want(r.step())

	// Nothing is listed for a secret that was never set.
	r.target.CredentialID = nil
	r.runs = nil
	r.want(r.step())
}

func TestWhatGitHubRefusesIsTriedAgain(t *testing.T) {
	r := reading(t)
	r.fails(r.run(42, 1), limitText)
	r.runsErr = errors.New("GitHub answered 502")
	r.want(r.step())
	r.runsErr, r.jobsErr = nil, errors.New("GitHub answered 502")
	r.want(r.step(), "list acme/widgets claude.yml", "errors of 42/1")
	r.jobsErr, r.limitErr = nil, errors.New("core answered 503")
	r.want(r.step(), "errors of 42/1", "limited t1 42/1 00:51:00")
	r.limitErr, r.next = nil, sbfleet.Revealed{}
	r.now = r.now.Add(retryAfter)
	r.want(r.step(), "errors of 42/1", "limited t1 42/1 00:51:00", "read "+widgets, "observed t1 01:00:00", "credential t1 01:00:00")
}

func TestUsageLimit(t *testing.T) {
	ended := time.Date(2026, 12, 24, 1, 0, 0, 0, time.UTC)
	at := func(h, m int) time.Time { return time.Date(2026, 12, 24, h, m, 0, 0, time.UTC) }
	for text, want := range map[string]time.Time{
		"You've hit your 5-hour limit · resets 8:20pm (UTC)":                   at(20, 20),
		"You’ve hit your limit · resets 9am (America/New_York)":                at(14, 0),
		"Execution failed: You've hit your weekly limit · resets 3am (UTC).":   at(3, 0),
		"the run ended\nerror: You've hit your weekly Opus limit":              at(2, 0),
		"error: You've hit your weekly limit · resets Jan 9, 3am (UTC)":        ended.Add(cooldownMax),
		`the test wants "You've hit your 5-hour limit · resets 8:20pm (UTC)"`:  {},
		"You've hit your 5-hour limit · resets 8:20pm (UTC) is what it prints": {},
		"+	want: You've hit your 5-hour limit, or so":                          {},
		"Reached maximum number of turns (50)":                                 {},
	} {
		_, reset, found := usageLimit([]ghsecrets.Failure{{Ended: ended, Message: text}})
		if found != !want.IsZero() || !reset.Equal(want) {
			t.Errorf("%q: %s %v, want %s", text, reset, found, want)
		}
	}
}
