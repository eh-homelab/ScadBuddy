package main

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Rotation targets (#8011; spec 2026-11-26-fleet-session-registry-and-rotator-design §6.9): a
// machine's config dir, read from its lease or shared use, and a GitHub Actions secret, which a
// person adds and the in-cluster worker sets. Every credential here is made up.

const (
	targetsPath = "/api/v1/fleet/rotation-targets"
	workerOne   = "worker-one-0123456789"
	workerTwo   = "worker-two-0123456789"
)

// targets is the API with a person, a machine and the in-cluster worker's credential.
type targets struct {
	*logins
	cluster string
}

func newTargets(t *testing.T) *targets {
	t.Helper()
	l := newLogins(t)
	return &targets{l, l.credential("fleet-rotator", "crud.fleet-rotator")}
}

// oauthToken adds a claude_oauth_token of the fleet's as a person does, and answers its id.
func (l *targets) oauthToken(tail string) string {
	return l.fleetCredential("claude_oauth_token", tail)
}

func (l *targets) fleetCredential(kind, tail string) string {
	l.t.Helper()
	got := l.do("POST", fleetLoginsPath, object("kind", kind, "scope", "fleet", "name", "token "+tail,
		"secret", "made-up-secret-"+tail), personCookie(l.cookie))
	if got.status != 200 {
		l.t.Fatalf("add a token: %d %s", got.status, got.raw)
	}
	return got.body["credential"].(map[string]any)["id"].(string)
}

func (l *targets) person(method, path, body string, status int) answer {
	l.t.Helper()
	got := l.do(method, targetsPath+path, body, personCookie(l.cookie))
	if got.status != status {
		l.t.Fatalf("%s %s: %d %s, want %d", method, path, got.status, got.raw, status)
	}
	noSecret(l.t, got)
	return got
}

// target adds an enabled repository target, and answers its id.
func (l *targets) target(more ...any) string {
	l.t.Helper()
	body := map[string]any{"owner": "acme", "repo": "widgets", "name": "CLAUDE_CODE_OAUTH_TOKEN", "enabled": true}
	for i := 0; i < len(more); i += 2 {
		if more[i+1] == nil {
			delete(body, more[i].(string))
			continue
		}
		body[more[i].(string)] = more[i+1]
	}
	return targetOf(l.person("POST", "", mustJSON(body), 201))["id"].(string)
}

func targetOf(got answer) map[string]any { return got.body["target"].(map[string]any) }
func githubOf(got answer) map[string]any { return targetOf(got)["github"].(map[string]any) }
func noSecret(t *testing.T, got answer) {
	t.Helper()
	if strings.Contains(got.raw, "made-up-secret") || strings.Contains(got.raw, "sk-ant-") {
		t.Fatalf("the answer carries a secret: %s", got.raw)
	}
}

func (l *targets) worker(method, path, body string, status int) answer {
	l.t.Helper()
	got := l.do(method, rotatorBase+"/targets"+path, body, bearer(l.cluster))
	if got.status != status {
		l.t.Fatalf("%s %s: %d %s, want %d", method, path, got.status, got.raw, status)
	}
	return got
}

func (l *targets) claim(worker string) []any {
	l.t.Helper()
	got := l.worker("POST", "/claims", object("worker", worker), 200)
	noSecret(l.t, got)
	return got.body["targets"].([]any)
}

func (l *targets) reveal(id string) answer {
	l.t.Helper()
	return l.ask(id, l.known(id), 200)
}

// ask asks for the target's credential with the secret's updated_at, nil when it does not exist.
func (l *targets) ask(id string, updatedAt any, status int) answer {
	l.t.Helper()
	return l.worker("POST", "/"+id+"/credential", mustJSON(map[string]any{"worker": workerOne,
		"secret_updated_at": updatedAt}), status)
}

// known is the secret's updated_at as core last knew it, nil for none: what GitHub answers while
// no one else writes it.
func (l *targets) known(id string) any {
	l.t.Helper()
	if at := l.text(`SELECT COALESCE(to_char(COALESCE(pending_seen_at, secret_updated_at) AT TIME ZONE 'UTC',
		'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '') FROM fleet_rotation_targets WHERE id = $1`, id); at != "" {
		return at
	}
	return nil
}

const setTime = "2026-12-24T01:02:03Z"

// record records the write of what reveal answered.
func (l *targets) record(id string, revealed answer, updatedAt string, status int) answer {
	l.t.Helper()
	got := l.worker("PUT", "/"+id+"/credential", mustJSON(map[string]any{"worker": workerOne,
		"credential_id": revealed.body["credential"].(map[string]any)["id"], "epoch": revealed.body["epoch"],
		"secret_updated_at": updatedAt}), status)
	noSecret(l.t, got)
	return got
}

// set claims, reveals and records, as the worker does.
func (l *targets) set(id string) answer {
	l.t.Helper()
	l.claim(workerOne)
	return l.record(id, l.reveal(id), setTime, 200)
}

func (l *targets) observe(id string, updatedAt any) answer {
	l.t.Helper()
	return l.worker("POST", "/"+id+"/observed", mustJSON(map[string]any{"worker": workerOne,
		"secret_updated_at": updatedAt}), 200)
}

func (l *targets) refused(got answer, status int, reason string) {
	l.t.Helper()
	expect(l.t, []any{got.status, got.body["reason"]}, []any{status, reason})
	noSecret(l.t, got)
}

func (l *targets) cool(id string) {
	l.t.Helper()
	l.sql(`UPDATE ai_credentials SET status = 'cooling_down', cooldown_until = now() + interval '1 hour' WHERE id = $1`, id)
}

func TestAPersonKeepsGitHubTargets(t *testing.T) {
	l := newTargets(t)
	added := l.person("POST", "", object("owner", "acme", "repo", "widgets", "name", "CLAUDE_CODE_OAUTH_TOKEN",
		"workflows", []any{map[string]any{"file": "claude.yml"}}), 201)
	id := targetOf(added)["id"].(string)
	g := githubOf(added)
	expect(t, []any{targetOf(added)["kind"], g["owner"], g["repo"], g["name"], g["visibility"], g["credential_kind"],
		g["enabled"], g["wants"], targetOf(added)["credential_id"]},
		[]any{"github_secret", "acme", "widgets", "CLAUDE_CODE_OAUTH_TOKEN", nil, "claude_oauth_token", false, nil, nil})
	expect(t, g["workflows"], []any{map[string]any{"repo": "widgets", "file": "claude.yml"}})

	// GitHub compares the names without case, so this is the same secret.
	l.refused(l.do("POST", targetsPath, object("owner", "Acme", "repo", "Widgets", "name", "claude_code_oauth_token"),
		personCookie(l.cookie)), 409, "target-exists")
	org := l.person("POST", "", object("owner", "acme", "name", "CLAUDE_CODE_OAUTH_TOKEN", "visibility", "selected",
		"selected_repository_ids", []int{7, 9}, "workflows", []any{map[string]any{"repo": "widgets", "file": "claude.yml"}}), 201)
	expect(t, []any{githubOf(org)["repo"], githubOf(org)["visibility"], githubOf(org)["selected_repository_ids"]},
		[]any{nil, "selected", []any{7.0, 9.0}})

	changed := l.person("PUT", "/"+id, object("enabled", true, "credential_kind", "anthropic_api_key"), 200)
	expect(t, []any{githubOf(changed)["enabled"], githubOf(changed)["credential_kind"], githubOf(changed)["wants"],
		githubOf(changed)["workflows"]}, []any{true, "anthropic_api_key", "first-set", []any{}})
	expect(t, len(l.person("GET", "", "", 200).body["targets"].([]any)), 2)
	expect(t, l.person("DELETE", "/"+id, "", 204).raw, "")
	l.refused(l.do("DELETE", targetsPath+"/"+id, "", personCookie(l.cookie)), 404, "unknown-target")
	expect(t, []any{l.audits("fleet.target-add"), l.audits("fleet.target-change"), l.audits("fleet.target-delete")},
		[]any{2, 1, 1})
}

func TestATargetsNamesAreGitHubs(t *testing.T) {
	l := newTargets(t)
	for name, body := range map[string]string{
		"no owner":                       object("repo", "widgets", "name", "TOKEN"),
		"an owner with a slash":          object("owner", "acme/x", "name", "TOKEN"),
		"a repository that is a dot":     object("owner", "acme", "repo", "..", "name", "TOKEN"),
		"a secret of GitHub's own":       object("owner", "acme", "repo", "widgets", "name", "github_token"),
		"a secret with a dash":           object("owner", "acme", "repo", "widgets", "name", "MY-TOKEN"),
		"a repository with visibility":   object("owner", "acme", "repo", "widgets", "name", "TOKEN", "visibility", "all"),
		"a selection that is private":    object("owner", "acme", "name", "TOKEN", "selected_repository_ids", []int{7}),
		"a workflow path":                object("owner", "acme", "repo", "widgets", "name", "TOKEN", "workflows", []any{map[string]any{"file": "../x.yml"}}),
		"another repository's workflow":  object("owner", "acme", "repo", "widgets", "name", "TOKEN", "workflows", []any{map[string]any{"repo": "gears", "file": "x.yml"}}),
		"an org workflow with no repo":   object("owner", "acme", "name", "TOKEN", "workflows", []any{map[string]any{"file": "x.yml"}}),
		"a login, which a job can't use": object("owner", "acme", "repo", "widgets", "name", "TOKEN", "credential_kind", "claude_login"),
	} {
		if got := l.do("POST", targetsPath, body, personCookie(l.cookie)); got.status != 422 {
			t.Errorf("%s: %d %s, want 422", name, got.status, got.raw)
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_rotation_targets`), 0)
}

func TestOnlyAPersonSignedInThemselvesChangesTargets(t *testing.T) {
	l := newTargets(t)
	id := l.target()
	// The setting that opens other person routes to more callers does not open these.
	l.sql(`INSERT INTO settings (name, value) VALUES
		('person_routes_also_allow', '["delegated", "write_token", "anonymous"]'::jsonb),
		('person_routes_anonymous_as', to_jsonb($1::text))`, alice)
	write, _ := accessToken(l.api, "write")
	anonymous := func(r *http.Request) {
		r.Header.Del("Authorization")
		r.Header.Set("X-ScadBuddy-Request", "1")
	}
	for name, as := range map[string]func(*http.Request){
		"a write token": bearer(write), "a fleet token": bearer(l.token), "the worker": bearer(l.cluster), "anonymous": anonymous,
	} {
		for _, call := range [][3]string{{"GET", "", ""}, {"POST", "", object("owner", "acme", "name", "X")},
			{"PUT", "/" + id, object("enabled", false)}, {"POST", "/" + id + "/resume", ""}, {"DELETE", "/" + id, ""}} {
			if got := l.do(call[0], targetsPath+call[1], call[2], as); got.status != 401 && got.status != 403 {
				t.Errorf("%s, %s %s: %d %s", name, call[0], call[1], got.status, got.raw)
			}
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_rotation_targets WHERE enabled`), 1)
}

func TestTheWorkerSetsATargetAndRecordsIt(t *testing.T) {
	l := newTargets(t)
	first, second := l.oauthToken("AAAA"), l.oauthToken("BBBB")
	id := l.target()
	held := l.claim(workerOne)
	expect(t, len(held), 1)
	expect(t, held[0].(map[string]any)["github"].(map[string]any)["wants"], "first-set")

	got := l.reveal(id)
	expect(t, []any{got.body["credential"].(map[string]any)["id"], got.body["secret"], got.body["reason"], got.body["recovers_at"]},
		[]any{first, "made-up-secret-AAAA", "first-set", nil})
	done := l.record(id, got, setTime, 200)
	expect(t, []any{targetOf(done)["credential_id"], githubOf(done)["wants"], githubOf(done)["secret_updated_at"]},
		[]any{first, nil, setTime})
	last := targetOf(done)["last_rotation"].(map[string]any)
	expect(t, []any{last["from_credential_id"], last["to_credential_id"], last["reason"]}, []any{nil, first, "first-set"})
	l.refused(l.ask(id, l.known(id), 409), 409, "not-wanted")
	// Recording it twice records nothing new.
	l.refused(l.record(id, got, setTime, 409), 409, "not-pending")

	// The credential cools down: the target wants the next one.
	l.cool(first)
	expect(t, l.claim(workerOne)[0].(map[string]any)["github"].(map[string]any)["wants"], "credential-cooling-down")
	got = l.reveal(id)
	expect(t, got.body["credential"].(map[string]any)["id"], second)
	last = targetOf(l.record(id, got, "2026-12-24T02:00:00Z", 200))["last_rotation"].(map[string]any)
	expect(t, []any{last["from_credential_id"], last["to_credential_id"], last["reason"]},
		[]any{first, second, "credential-cooling-down"})

	// With none usable the target keeps what it holds, and the worker learns when to ask again.
	l.cool(second)
	got = l.reveal(id)
	expect(t, []any{got.body["credential"], got.body["secret"]}, []any{nil, nil})
	if at, _ := got.body["recovers_at"].(string); at == "" {
		t.Fatalf("no recovers_at: %s", got.raw)
	}
	expect(t, l.text(`SELECT credential_id FROM fleet_rotation_targets`), second)

	expect(t, l.count(`SELECT count(*) FROM fleet_target_rotations`), 2)
	expect(t, []any{l.audits("fleet.target-set"), l.audits("fleet.target-reveal")}, []any{2, 3})
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE detail LIKE '%made-up-secret%'`), 0)
}

func TestATargetTakesOnlyItsKindFromTheFleetsScope(t *testing.T) {
	l := newTargets(t)
	l.add(loginOf(accountA, "login-AAAA"))
	l.oauthToken("AAAA")
	key := l.fleetCredential("anthropic_api_key", "KKKK")
	l.sql(`INSERT INTO ai_credentials (id, priority, kind, secret_sealed, dek_sealed, kek_id, last4, scope)
		SELECT 'agents-own', 9, kind, secret_sealed, dek_sealed, kek_id, last4, 'agent' FROM ai_credentials WHERE id = $1`, key)
	id := l.target("credential_kind", "anthropic_api_key")
	l.claim(workerOne)
	expect(t, l.reveal(id).body["credential"].(map[string]any)["id"], key)
	l.cool(key)
	got := l.reveal(id)
	expect(t, []any{got.body["credential"], got.body["secret"]}, []any{nil, nil})
}

func TestTheSetIsAskedAgainWhenWhatItHoldsChanged(t *testing.T) {
	wants := func(l *targets) any {
		return l.claim(workerOne)[0].(map[string]any)["github"].(map[string]any)["wants"]
	}
	for name, c := range map[string]struct {
		change func(l *targets, id, credential string)
		want   any
	}{
		"nothing":  {func(*targets, string, string) {}, nil},
		"disabled": {func(l *targets, _, c string) { l.sql(`UPDATE ai_credentials SET status = 'disabled' WHERE id = $1`, c) }, "credential-disabled"},
		"deleted":  {func(l *targets, _, c string) { l.sql(`DELETE FROM ai_credentials WHERE id = $1`, c) }, "credential-gone"},
		"no longer the fleet's": {func(l *targets, _, c string) {
			l.sql(`UPDATE ai_credentials SET scope = 'agent' WHERE id = $1`, c)
		}, "credential-gone"},
		"a new secret in the row": {func(l *targets, _, c string) { l.sql(`UPDATE ai_credentials SET epoch = epoch + 1 WHERE id = $1`, c) }, "set-again"},
		"another kind": {func(l *targets, id, _ string) {
			l.person("PUT", "/"+id, object("enabled", true, "credential_kind", "anthropic_api_key"), 200)
		}, "credential-kind-changed"},
		"the same settings": {func(l *targets, id, _ string) { l.person("PUT", "/"+id, object("enabled", true), 200) }, nil},
	} {
		t.Run(name, func(t *testing.T) {
			l := newTargets(t)
			credential := l.oauthToken("AAAA")
			id := l.target()
			l.set(id)
			c.change(l, id, credential)
			expect(t, wants(l), c.want)
		})
	}
	// An organisation secret's visibility goes only with a write.
	l := newTargets(t)
	l.oauthToken("AAAA")
	id := l.target("repo", nil, "visibility", "all")
	l.set(id)
	l.person("PUT", "/"+id, object("enabled", true, "visibility", "private"), 200)
	expect(t, wants(l), "set-again")
}

func TestAnUnfinishedSetIsWrittenAgain(t *testing.T) {
	l := newTargets(t)
	first := l.oauthToken("AAAA")
	id := l.target()
	l.claim(workerOne)
	l.reveal(id)
	// The worker wrote it to GitHub, then stopped before it recorded the write.
	expect(t, githubOf(l.observe(id, inTime(0)))["overwritten_at"], nil)
	expect(t, l.claim(workerOne)[0].(map[string]any)["github"].(map[string]any)["wants"], "unfinished-set")
	got := l.ask(id, inTime(0), 200)
	expect(t, []any{got.body["credential"].(map[string]any)["id"], got.body["reason"]}, []any{first, "first-set"})
	l.record(id, got, setTime, 200)

	// A pending credential that cooled down meanwhile is not set.
	second := l.oauthToken("BBBB")
	l.sql(`UPDATE ai_credentials SET epoch = epoch + 1 WHERE id = $1`, first)
	expect(t, l.reveal(id).body["credential"].(map[string]any)["id"], first)
	l.cool(first)
	expect(t, l.reveal(id).body["credential"].(map[string]any)["id"], second)
}

func TestAPersonsWriteOverAnUnfinishedSetIsLeftAlone(t *testing.T) {
	hour := time.Hour
	for name, c := range map[string]struct {
		before, after any // the secret's updated_at at the reveal, and later
		mine          bool
	}{
		"not written":             {inTime(-hour), nil, true}, // after: the same as before
		"never there":             {nil, nil, true},
		"the worker's own":        {inTime(-hour), inTime(time.Second), true},
		"a person's, later":       {inTime(-hour), inTime(hour), false},
		"a person's first, later": {nil, inTime(hour), false},
		"a person's, before it":   {inTime(-hour), inTime(-hour / 2), false},
		"a person deleted it":     {inTime(-hour), "gone", false},
	} {
		for how, look := range map[string]func(l *targets, id string, at any){
			"observed": func(l *targets, id string, at any) { l.observe(id, at) },
			"asked": func(l *targets, id string, at any) {
				status := 409
				if c.mine {
					status = 200
				}
				l.ask(id, at, status)
			},
		} {
			t.Run(name+", "+how, func(t *testing.T) {
				l := newTargets(t)
				l.oauthToken("AAAA")
				id := l.target()
				l.claim(workerOne)
				l.ask(id, c.before, 200)
				after := c.after
				switch after {
				case nil:
					after = c.before
				case "gone":
					after = nil
				}
				look(l, id, after)
				over := l.count(`SELECT count(*) FROM fleet_rotation_targets WHERE overwritten_at IS NOT NULL`) == 1
				expect(t, []any{over, l.audits("fleet.target-overwritten") == 1}, []any{!c.mine, !c.mine})
				if c.mine {
					return
				}
				// A person's resume lets the rotator write over it.
				l.person("POST", "/"+id+"/resume", "", 200)
				l.ask(id, after, 200)
			})
		}
	}
}

func TestAWorkerThatAsksWithoutObservingReplacesNoOnesSecret(t *testing.T) {
	l := newTargets(t)
	first := l.oauthToken("AAAA")
	l.oauthToken("BBBB")
	id := l.target()
	l.set(id)
	l.cool(first)
	got := l.worker("POST", "/"+id+"/credential", object("worker", workerOne), 422)
	noSecret(t, got)
	l.refused(l.ask(id, "2026-12-24T09:00:00Z", 409), 409, "not-wanted")
	expect(t, l.count(`SELECT count(*) FROM fleet_rotation_targets WHERE overwritten_at IS NOT NULL`), 1)
	expect(t, l.audits("fleet.target-overwritten"), 1)
}

func TestOneWorkerHoldsATarget(t *testing.T) {
	l := newTargets(t)
	l.oauthToken("AAAA")
	id := l.target()
	var wg sync.WaitGroup
	held := make([]int, 2)
	for i, w := range []string{workerOne, workerTwo} {
		wg.Go(func() { held[i] = len(l.claim(w)) })
	}
	wg.Wait()
	expect(t, held[0]+held[1], 1)
	l.sql(`UPDATE fleet_rotation_targets SET claimed_by = $1`, workerOne)
	for _, call := range [][3]string{
		{"POST", "/credential", object("worker", workerTwo, "secret_updated_at", nil)},
		{"PUT", "/credential", object("worker", workerTwo, "credential_id", "x", "epoch", 0, "secret_updated_at", setTime)},
		{"POST", "/observed", object("worker", workerTwo, "secret_updated_at", nil)},
		{"POST", "/failed", object("worker", workerTwo, "error", "no")},
	} {
		l.refused(l.worker(call[0], "/"+id+call[1], call[2], 409), 409, "not-claimed")
	}
	// A worker that stopped holds nothing once its claim ended.
	l.sql(`UPDATE fleet_rotation_targets SET claimed_until = now() - interval '1 second'`)
	l.refused(l.ask(id, l.known(id), 409), 409, "not-claimed")
	expect(t, len(l.claim(workerTwo)), 1)
}

func TestATargetThatIsOffRevealsNothing(t *testing.T) {
	l := newTargets(t)
	l.oauthToken("AAAA")
	id := l.target("enabled", false)
	expect(t, len(l.claim(workerOne)), 0)
	// Turned off under a live claim, too.
	l.person("PUT", "/"+id, object("enabled", true), 200)
	expect(t, len(l.claim(workerOne)), 1)
	l.person("PUT", "/"+id, object("enabled", false), 200)
	l.refused(l.ask(id, l.known(id), 409), 409, "not-wanted")
	expect(t, l.audits("fleet.target-reveal"), 0)
}

func TestASecretSomeoneElseWroteIsLeftAlone(t *testing.T) {
	for name, seen := range map[string]any{"another write": "2026-12-24T09:00:00Z", "deleted": nil} {
		t.Run(name, func(t *testing.T) {
			l := newTargets(t)
			first := l.oauthToken("AAAA")
			id := l.target()
			// No write is recorded yet: there is nothing to compare with.
			l.claim(workerOne)
			expect(t, githubOf(l.observe(id, seen))["overwritten_at"], nil)
			l.set(id)
			expect(t, githubOf(l.observe(id, setTime))["overwritten_at"], nil)
			if githubOf(l.observe(id, seen))["overwritten_at"] == nil {
				t.Fatal("the overwrite was not found")
			}
			l.observe(id, seen)
			expect(t, l.audits("fleet.target-overwritten"), 1)

			// It is not written again, whatever its credential does, until a person says so.
			l.oauthToken("BBBB")
			l.cool(first)
			l.refused(l.ask(id, l.known(id), 409), 409, "not-wanted")
			resumed := githubOf(l.person("POST", "/"+id+"/resume", "", 200))
			expect(t, []any{resumed["overwritten_at"], resumed["wants"]}, []any{nil, "credential-cooling-down"})
			expect(t, l.audits("fleet.target-resume"), 1)
		})
	}
}

func TestAResumeSetsTheSecretAgain(t *testing.T) {
	l := newTargets(t)
	l.oauthToken("AAAA")
	id := l.target()
	l.set(id)
	l.observe(id, "2026-12-24T09:00:00Z")
	expect(t, githubOf(l.person("POST", "/"+id+"/resume", "", 200))["wants"], "set-again")
	// The worker reads the secret before it writes: the value the person resumed over is not a
	// new overwrite.
	got := githubOf(l.observe(id, "2026-12-24T09:00:00Z"))
	expect(t, []any{got["overwritten_at"], got["wants"]}, []any{nil, "set-again"})
	l.set(id)
	if githubOf(l.observe(id, "2026-12-24T10:00:00Z"))["overwritten_at"] == nil {
		t.Fatal("an overwrite after the resume was not found")
	}
}

func TestALostInstallationBreaksItsTargets(t *testing.T) {
	l := newTargets(t)
	l.oauthToken("AAAA")
	widgets, gears := l.target(), l.target("repo", "gears")
	org := l.target("repo", nil)
	other := l.target("owner", "other")
	chat := l.credential("fleet", "crud.fleet")
	event := func(body string) []any {
		t.Helper()
		got := l.do("POST", fleetBase+"/targets/installation", body, bearer(chat))
		expect(t, got.status, 200)
		return got.body["changed"].([]any)
	}
	broken := func() (out []string) {
		return l.rows(`SELECT id::text FROM fleet_rotation_targets WHERE broken_at IS NOT NULL ORDER BY owner, repo NULLS FIRST`)
	}
	expect(t, event(object("owner", "Acme", "repos", []string{"Widgets", "unknown"}, "lost", true)), []any{widgets})
	l.claim(workerOne)
	l.refused(l.ask(widgets, nil, 409), 409, "not-wanted")
	expect(t, len(event(object("owner", "acme", "repos", nil, "lost", true))), 2)
	expect(t, broken(), []string{org, gears, widgets})
	// Any part of the account back means that the App has the account, so its own secrets too.
	expect(t, event(object("owner", "acme", "repos", []string{}, "lost", false)), []any{org})
	expect(t, event(object("owner", "acme", "repos", []string{"gears"}, "lost", false)), []any{gears})
	expect(t, broken(), []string{widgets})
	expect(t, event(object("owner", "acme", "repos", nil, "lost", false)), []any{widgets})
	expect(t, len(broken()), 0)
	_ = other

	// The worker learns it from GitHub's own answer too, and a failure alone breaks nothing.
	got := githubOf(l.worker("POST", "/"+widgets+"/failed", object("worker", workerOne, "error", "GitHub answered 500"), 200))
	expect(t, []any{got["last_error"], got["broken_at"]}, []any{"GitHub answered 500", nil})
	got = githubOf(l.worker("POST", "/"+widgets+"/failed", object("worker", workerOne, "error", "GitHub answered 422", "lost", true), 200))
	expect(t, []any{got["broken_reason"], got["wants"]}, []any{"app-lost", nil})
	got = githubOf(l.person("POST", "/"+widgets+"/resume", "", 200))
	expect(t, []any{got["broken_at"], got["last_error"], got["wants"]}, []any{nil, nil, "first-set"})
}

func TestAMachineSeesOnlyItsOwnTargets(t *testing.T) {
	l := newTargets(t)
	login := l.add(loginOf(accountA, "mine-AAAA"))
	l.target()
	_, laptop := l.laptop()
	since := time.Now().Add(-time.Minute)
	l.lease()
	l.rotator("POST", "/rotations", object("machine_id", machineID, "config_dir", homeDir, "to_credential_id", login,
		"reason", "rate_limit"), 201)
	mine := l.rotator("GET", "/targets", "", 200)
	noSecret(t, mine)
	list := mine.body["targets"].([]any)
	expect(t, len(list), 1)
	got := list[0].(map[string]any)
	expect(t, []any{got["id"], got["kind"], got["config_dir"], got["credential_id"], got["github"],
		got["machine"].(map[string]any)["id"], got["credential"].(map[string]any)["last4"],
		got["last_rotation"].(map[string]any)["reason"]},
		[]any{machineID + ":" + homeDir, "machine_login", homeDir, login, nil, machineID, "AAAA", "rate_limit"})
	if at, err := time.Parse(time.RFC3339, got["set_at"].(string)); err != nil || at.Before(since) {
		t.Fatalf("set_at %v: %v", got["set_at"], err)
	}
	theirs := l.do("GET", rotatorBase+"/targets", "", bearer(laptop))
	expect(t, []any{theirs.status, len(theirs.body["targets"].([]any))}, []any{200, 0})

	// The in-cluster worker sees only the GitHub ones, and the chat server every one.
	secret := l.worker("GET", "", "", 200).body["targets"].([]any)
	expect(t, []any{len(secret), secret[0].(map[string]any)["kind"]}, []any{1, "github_secret"})
	chat := l.do("GET", fleetBase+"/targets", "", bearer(l.credential("fleet", "crud.fleet")))
	noSecret(t, chat)
	expect(t, []any{chat.status, len(chat.body["targets"].([]any))}, []any{200, 2})

	// A shared use is a target too, and an ended lease is none.
	l.sql(`UPDATE ai_credentials SET lease_expires_at = now() - interval '1 second'`)
	expect(t, len(l.rotator("GET", "/targets", "", 200).body["targets"].([]any)), 0)
	l.sql(`INSERT INTO fleet_login_uses (machine_id, config_dir, credential_id) VALUES ($1, '/srv/claude', $2)`, machineID, login)
	list = l.rotator("GET", "/targets", "", 200).body["targets"].([]any)
	expect(t, []any{len(list), list[0].(map[string]any)["config_dir"]}, []any{1, "/srv/claude"})
}

func TestOnlyTheInClusterWorkerGetsATargetsCredential(t *testing.T) {
	l := newTargets(t)
	l.oauthToken("AAAA")
	id := l.target()
	l.claim(workerOne)
	proof := l.credential("fleet-rotator", "crud.fleet-rotator")
	l.sql(`UPDATE service_credentials SET machine = 'devbox', proof = 'bootstrap' WHERE id = $1`,
		strings.TrimPrefix(strings.Split(proof, ".")[0], "sbsvc_"))
	if err := os.WriteFile(filepath.Join(l.bootstrap, "fleet-rotator.devbox"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	l.refused(l.do("POST", rotatorBase+"/targets/claims", object("worker", workerOne), bearer(proof)), 403, "not-in-cluster")
	write, _ := accessToken(l.api, "write")
	for name, token := range map[string]string{
		"a machine's fleet token": l.token, "a machine's proof": proof, "a write token": write,
		"the chat server": l.credential("fleet", "crud.fleet"), "the agent": l.api.token,
	} {
		for _, call := range [][3]string{{"POST", "/claims", object("worker", workerOne)},
			{"POST", "/" + id + "/credential", object("worker", workerOne)}} {
			got := l.do(call[0], rotatorBase+"/targets"+call[1], call[2], bearer(token))
			if got.status != 401 && got.status != 403 {
				t.Errorf("%s, %s: %d %s", name, call[1], got.status, got.raw)
			}
			noSecret(t, got)
		}
	}
	expect(t, l.audits("fleet.target-reveal"), 0)
}
