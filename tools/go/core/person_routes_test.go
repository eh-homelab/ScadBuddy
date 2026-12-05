package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

// The setting person_routes_also_allow (#9412) lets a delegated session or a write token pass
// the "person" routes, in every mode. Its default lets neither through, and no value lets an
// anonymous caller or a service through.

func (l *logins) personAlso(value string) {
	l.t.Helper()
	l.sql(`INSERT INTO settings (name, value) VALUES ('person_routes_also_allow', $1::jsonb)
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, value)
}

// delegated is a delegated session cookie of principal: the browser the assistant drives.
func (l *logins) delegated(principal string) string {
	l.t.Helper()
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	token := base64.RawURLEncoding.EncodeToString(b)
	l.sql(`INSERT INTO auth_sessions (id_hash, principal, issuer, subject, kind, created_at, last_seen_at,
		idle_expires_at, absolute_expires_at) VALUES (sha256($1::bytea), $2, 'delegated', $2, 'delegated', now(),
		now(), now() + interval '1 hour', now() + interval '1 hour')`, []byte(token), principal)
	return "__Host-scadbuddy_session=" + token
}

func (l *logins) rescanLabels() []string {
	l.t.Helper()
	rows, err := l.pool.Query(context.Background(), `SELECT principal_id || ' | ' || principal_label FROM ai_audit
		WHERE action = 'fleet.rescan-machine' ORDER BY id`)
	if err != nil {
		l.t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			l.t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func TestTheSettingLetsAWriteTokenOrADelegatedSessionPassThePersonRoutes(t *testing.T) {
	l := newLogins(t)
	write, writeID := accessToken(l.api, "write")
	read, _ := accessToken(l.api, "read")
	delegated := l.delegated(alice)
	rescan := func(with string) answer {
		if with == "delegated" {
			return l.do("POST", rescanPath(machineID), "", personCookie(delegated))
		}
		token := map[string]string{"write": write, "read": read}[with]
		return l.do("POST", rescanPath(machineID), "", bearer(token))
	}
	ack := func() {
		l.rotator("POST", "/machines/"+machineID+"/rescan", `{"seq": `+jsonNumber(float64(l.count(`SELECT rescan_seq FROM fleet_machines WHERE id = $1`, machineID)))+`}`, 200)
	}

	// The default: neither passes, and the handler's refusal is the gate's (#9449).
	for _, with := range []string{"write", "delegated"} {
		got := rescan(with)
		expect(t, []any{with, got.status, got.body["reason"], got.body["detail"]},
			[]any{with, 403, "not_a_person", auth.NotAPersonRefusal().Detail})
	}
	l.personAlso(`[]`)
	expect(t, rescan("write").status, 403)

	// A write token only.
	l.personAlso(`["write_token"]`)
	expect(t, rescan("write").status, 200)
	expect(t, rescan("delegated").status, 403)
	expect(t, rescan("read").status, 403)
	ack()

	// A delegated session only.
	l.personAlso(`["delegated"]`)
	expect(t, rescan("delegated").status, 200)
	expect(t, rescan("write").status, 403)
	ack()

	// An entry the setting does not know, or a value that is not a list, is the default.
	l.personAlso(`["read_token", "service"]`)
	expect(t, rescan("read").status, 403)
	l.personAlso(`"write_token"`)
	expect(t, rescan("write").status, 403)

	// Both, and still no anonymous caller or service.
	l.personAlso(`["delegated", "write_token"]`)
	expect(t, l.do("POST", rescanPath(machineID), "", bearer(l.api.token)).status, 403)
	anonymous := l.do("POST", rescanPath(machineID), "", personCookie(""))
	expect(t, anonymous.status, 403)

	// The person route records the real person, and the audit row names the caller.
	expect(t, l.rescanLabels(), []string{
		alice + " | write token " + writeID + " of " + alice,
		alice + " | delegated session of " + alice,
	})
}

// The setting reaches every "person" route, a session's summary among them.
func TestTheSettingReachesEveryPersonRoute(t *testing.T) {
	l := newLogins(t)
	write, _ := accessToken(l.api, "write")
	delegated := l.delegated(alice)
	path := "/api/v1/fleet/sessions/00000000-0000-4000-8000-000000000001/summary"
	body := object("text", "x")
	callers := []func(*http.Request){bearer(write), personCookie(delegated)}
	for _, header := range callers {
		got := l.do("PUT", path, body, header)
		expect(t, []any{got.status, got.body["reason"]}, []any{403, "not_a_person"})
	}
	l.personAlso(`["delegated", "write_token"]`)
	for _, header := range callers {
		// Past the gate: the handler answers for alice, who owns no such session.
		if got := l.do("PUT", path, body, header); got.status == 401 || got.status == 403 {
			t.Errorf("summary: %d %s", got.status, got.raw)
		}
	}
}

func TestTheSettingLetsAWriteTokenAddAFleetLogin(t *testing.T) {
	l := newLogins(t)
	write, writeID := accessToken(l.api, "write")
	body := object("kind", "claude_login", "secret", loginOf(accountA, "w1"))
	expect(t, l.do("POST", fleetLoginsPath, body, bearer(write)).status, 403)
	l.personAlso(`["write_token"]`)
	got := l.do("POST", fleetLoginsPath, body, bearer(write))
	if got.status != 200 {
		t.Fatalf("add with a write token: %d %s", got.status, got.raw)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.add' AND principal_id = $1
		AND principal_label = $2`, alice, "write token "+writeID+" of "+alice), 1)
}
