package main

import (
	"strings"
	"testing"
	"time"
)

// The runs that failed on a usage limit (#8013; spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.9). Every run and credential is made up.

// readTarget adds a target that acme/widgets' claude.yml reads, and sets it.
func (l *targets) readTarget() string {
	l.t.Helper()
	id := l.target("workflows", []any{map[string]any{"file": "claude.yml"}})
	l.set(id)
	return id
}

func inTime(d time.Duration) string { return time.Now().Add(d).UTC().Format(time.RFC3339) }

// limited says that run failed on a limit that ends in reset; its job started just now.
func (l *targets) limited(id string, run, attempt int, reset time.Duration, status int) answer {
	l.t.Helper()
	got := l.worker("POST", "/"+id+"/runs", object("worker", workerOne, "repo", "Widgets", "run_id", run,
		"run_attempt", attempt, "started_at", inTime(time.Second), "reset_at", inTime(reset)), status)
	noSecret(l.t, got)
	return got
}

// reruns asks what to re-run and check, and answers the run ids of each.
func (l *targets) reruns(id string) (rerun, check []any) {
	l.t.Helper()
	got := l.worker("POST", "/"+id+"/reruns", object("worker", workerOne), 200)
	ids := func(name string) []any {
		out := []any{}
		for _, r := range got.body[name].([]any) {
			out = append(out, r.(map[string]any)["run_id"])
		}
		return out
	}
	return ids("rerun"), ids("check")
}

func (l *targets) ended(id string, run, attempt int, outcome string, status int) answer {
	l.t.Helper()
	return l.worker("PUT", "/"+id+"/runs", object("worker", workerOne, "repo", "widgets", "run_id", run,
		"run_attempt", attempt, "outcome", outcome), status)
}

func TestALimitedRunCoolsItsCredentialAndIsRunAgainOnce(t *testing.T) {
	l := newTargets(t)
	first, second := l.oauthToken("AAAA"), l.oauthToken("BBBB")
	id := l.readTarget()

	got := l.limited(id, 42, 1, time.Hour, 200)
	last := githubOf(got)["last_limited_run"].(map[string]any)
	expect(t, []any{got.body["duplicate"], githubOf(got)["wants"], last["run_id"], last["credential_id"], last["rerun_at"]},
		[]any{false, "credential-cooling-down", 42.0, first, nil})
	expect(t, l.text(`SELECT status FROM ai_credentials WHERE id = $1`, first), "cooling_down")
	// The same attempt again changes nothing.
	expect(t, l.limited(id, 42, 1, 2*time.Hour, 200).body["duplicate"], true)
	expect(t, l.audits("fleet.target-limit"), 1)

	// Nothing is re-run while the secret still holds the limited credential.
	rerun, check := l.reruns(id)
	expect(t, []any{len(rerun), len(check)}, []any{0, 0})
	l.record(id, l.reveal(id), setTime, 200)
	expect(t, l.text(`SELECT credential_id FROM fleet_rotation_targets`), second)
	rerun, check = l.reruns(id)
	expect(t, []any{rerun, len(check)}, []any{[]any{42.0}, 0})
	// Once, and then its end is to be looked at.
	rerun, check = l.reruns(id)
	expect(t, []any{len(rerun), check}, []any{0, []any{42.0}})

	// A call that failed on the way is no re-run: the attempt goes again.
	expect(t, l.ended(id, 42, 1, "unsent", 200).body["run"].(map[string]any)["rerun_at"], nil)
	l.refused(l.ended(id, 42, 1, "passed", 409), 409, "not-rerun")
	rerun, check = l.reruns(id)
	expect(t, []any{rerun, len(check)}, []any{[]any{42.0}, 0})

	expect(t, l.ended(id, 42, 1, "passed", 200).body["run"].(map[string]any)["outcome"], "passed")
	l.refused(l.ended(id, 42, 1, "failed", 409), 409, "not-rerun")
	rerun, check = l.reruns(id)
	expect(t, []any{len(rerun), len(check)}, []any{0, 0})
	expect(t, []any{l.audits("fleet.target-rerun"), l.audits("fleet.target-rerun-check")}, []any{2, 2})
}

func TestARunWaitsForItsOwnLimitWhenNoOtherCredentialIsUsable(t *testing.T) {
	l := newTargets(t)
	only := l.oauthToken("AAAA")
	id := l.readTarget()
	l.limited(id, 42, 1, time.Hour, 200)
	expect(t, l.reveal(id).body["credential"], nil)
	rerun, _ := l.reruns(id)
	expect(t, len(rerun), 0)
	// The limit passed: the secret still holds the credential, which is usable again.
	l.sql(`UPDATE ai_credentials SET cooldown_until = now() - interval '1 second' WHERE id = $1`, only)
	l.sql(`UPDATE fleet_target_runs SET reset_at = now() - interval '1 second'`)
	rerun, _ = l.reruns(id)
	expect(t, rerun, []any{42.0})
}

func TestAnOldRunCoolsTheCredentialItRead(t *testing.T) {
	l := newTargets(t)
	first, second := l.oauthToken("AAAA"), l.oauthToken("BBBB")
	id := l.readTarget()
	l.sql(`UPDATE fleet_target_rotations SET rotated_at = now() - interval '1 hour',
		secret_updated_at = now() - interval '1 hour'`)
	l.cool(first)
	// GitHub wrote the second one 5 minutes before core recorded it.
	l.record(id, l.reveal(id), inTime(-5*time.Minute), 200)
	l.sql(`UPDATE ai_credentials SET status = 'active', cooldown_until = NULL WHERE id = $1`, first)

	run := func(started time.Duration, n, status int) answer {
		return l.worker("POST", "/"+id+"/runs", object("worker", workerOne, "repo", "widgets", "run_id", n,
			"run_attempt", 1, "started_at", inTime(started), "reset_at", inTime(time.Hour)), status)
	}
	// It started before the last set, so the credential of now is untouched.
	expect(t, githubOf(run(-30*time.Minute, 1, 200))["wants"], nil)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE status = 'cooling_down' AND id = $1`, first), 1)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE status = 'cooling_down' AND id = $1`, second), 0)
	// It started after GitHub's write and before core's record, so it read the new one.
	expect(t, githubOf(run(-2*time.Minute, 5, 200))["last_limited_run"].(map[string]any)["credential_id"], second)
	l.sql(`UPDATE ai_credentials SET status = 'active', cooldown_until = NULL WHERE id = $1`, second)
	// The rotator had not set the secret yet: the value was not one of the pool's.
	l.refused(run(-2*time.Hour, 2, 409), 409, "not-the-rotators")

	// A row that holds another secret since is not cooled, nor one whose limit has passed.
	l.sql(`UPDATE ai_credentials SET epoch = epoch + 1 WHERE id = $1`, second)
	run(time.Second, 3, 200)
	l.sql(`UPDATE ai_credentials SET epoch = epoch - 1 WHERE id = $1`, second)
	l.limited(id, 4, 1, -time.Minute, 200)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE status = 'cooling_down' AND id = $1`, second), 0)
}

func TestWhatALimitedRunMayNotBe(t *testing.T) {
	l := newTargets(t)
	l.oauthToken("AAAA")
	id := l.readTarget()
	body := func(more ...any) string {
		return object(append([]any{"worker", workerOne, "repo", "widgets", "run_id", 1, "run_attempt", 1,
			"started_at", inTime(time.Second), "reset_at", inTime(time.Hour)}, more...)...)
	}
	l.refused(l.worker("POST", "/"+id+"/runs", body("reset_at", inTime(8*24*time.Hour)), 422), 422, "credential-refused")
	l.refused(l.worker("POST", "/"+id+"/runs", body("repo", "gears"), 422), 422, "unknown-workflow")
	l.refused(l.worker("POST", "/"+id+"/runs", body("worker", workerTwo), 409), 409, "not-claimed")
	l.refused(l.worker("POST", "/"+id+"/reruns", object("worker", workerTwo), 409), 409, "not-claimed")
	l.refused(l.ended(id, 1, 1, "passed", 409), 409, "not-rerun")
	expect(t, l.count(`SELECT count(*) FROM fleet_target_runs`), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_credentials WHERE status = 'cooling_down'`), 0)
}

func TestARunThatKeepsMeetingLimitsEnds(t *testing.T) {
	l := newTargets(t)
	l.oauthToken("AAAA")
	id := l.readTarget()
	l.limited(id, 1, 5, -time.Minute, 200) // past the last attempt that is let go
	l.limited(id, 2, 1, -time.Minute, 200)
	l.sql(`UPDATE fleet_target_runs SET created_at = now() - interval '25 hours' WHERE run_id = 2`)
	l.limited(id, 3, 4, -time.Minute, 200)
	// A stopped target re-runs nothing.
	l.sql(`UPDATE fleet_rotation_targets SET overwritten_at = now()`)
	rerun, _ := l.reruns(id)
	expect(t, len(rerun), 0)
	l.sql(`UPDATE fleet_rotation_targets SET overwritten_at = NULL`)
	rerun, _ = l.reruns(id)
	expect(t, rerun, []any{3.0})
}

func TestARepositorySecretHasNoSelectedRepositories(t *testing.T) {
	l := newTargets(t)
	id := l.target()
	if _, err := l.pool.Exec(t.Context(), `UPDATE fleet_rotation_targets SET selected_repository_ids = '{7}'
		WHERE id = $1`, id); err == nil || !strings.Contains(err.Error(), "fleet_rotation_targets_selected") {
		t.Fatalf("the row was taken: %v", err)
	}
}
