package main

import (
	"net/http"
	"strings"
	"testing"
)

// A machine's rescan (#9297): a person asks with POST /api/v1/fleet/machines/{machine_id}/rescan,
// fleetd reads the request with GET …/fleet-rotator/machines/{machine_id}/rescan and acknowledges
// it with POST, and the Fleet page reads them with GET /api/v1/fleet/rescans.

func rescanPath(machine string) string { return "/api/v1/fleet/machines/" + machine + "/rescan" }

func (l *logins) askRescan(machine, cookie string) answer {
	l.t.Helper()
	return l.do("POST", rescanPath(machine), "", personCookie(cookie))
}

func (l *logins) rescanAnyOn() {
	l.t.Helper()
	l.sql(`INSERT INTO settings (name, value) VALUES ('fleet_rescan_any_machine', 'true'::jsonb)
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`)
}

func TestAPersonAsksTheirMachineForARescanAndFleetdRunsItOnce(t *testing.T) {
	l := newLogins(t)
	none := l.rotator("GET", "/machines/"+machineID+"/rescan", "", 200)
	expect(t, []any{none.body["seq"], none.body["done_seq"], none.body["pending"], none.body["requested_at"]},
		[]any{0.0, 0.0, false, nil})
	listed := l.do("GET", "/api/v1/fleet/rescans", "", personCookie(l.cookie))
	expect(t, []any{listed.status, len(listed.body["rescans"].([]any))}, []any{200, 0})

	asked := l.askRescan(machineID, l.cookie)
	expect(t, []any{asked.status, asked.body["seq"], asked.body["pending"], asked.body["machine_id"]},
		[]any{200, 1.0, true, machineID})
	if asked.body["requested_at"] == nil || asked.body["ran_at"] != nil {
		t.Fatalf("a new request: %s", asked.raw)
	}
	expect(t, l.audits("fleet.rescan-machine"), 1)

	// A request while one is pending joins it: no new seq, no new audit.
	again := l.askRescan(machineID, l.cookie)
	expect(t, []any{again.status, again.body["seq"], again.body["requested_at"]},
		[]any{200, 1.0, asked.body["requested_at"]})
	expect(t, l.audits("fleet.rescan-machine"), 1)

	read := l.rotator("GET", "/machines/"+machineID+"/rescan", "", 200)
	expect(t, []any{read.body["seq"], read.body["done_seq"], read.body["pending"]}, []any{1.0, 0.0, true})

	ran := l.rotator("POST", "/machines/"+machineID+"/rescan", `{"seq": 1}`, 200)
	expect(t, []any{ran.body["done_seq"], ran.body["pending"]}, []any{1.0, false})
	if ran.body["ran_at"] == nil {
		t.Fatalf("no ran_at: %s", ran.raw)
	}
	// The acknowledgement is idempotent.
	twice := l.rotator("POST", "/machines/"+machineID+"/rescan", `{"seq": 1}`, 200)
	expect(t, []any{twice.body["done_seq"], twice.body["ran_at"]}, []any{1.0, ran.body["ran_at"]})
	// A seq no person asked for is refused.
	ahead := l.rotator("POST", "/machines/"+machineID+"/rescan", `{"seq": 2}`, 409)
	expect(t, ahead.body["reason"], "unknown-rescan")

	// Once it ran, a new request is a new seq.
	next := l.askRescan(machineID, l.cookie)
	expect(t, []any{next.body["seq"], next.body["done_seq"], next.body["pending"]}, []any{2.0, 1.0, true})
	expect(t, l.audits("fleet.rescan-machine"), 2)

	page := l.do("GET", "/api/v1/fleet/rescans", "", personCookie(l.cookie))
	list := page.body["rescans"].([]any)
	expect(t, len(list), 1)
	row := list[0].(map[string]any)
	expect(t, []any{row["machine_id"], row["seq"], row["pending"]}, []any{machineID, 2.0, true})
}

func TestOnlyTheMachinesPersonAsksForARescanUnlessTheSettingIsOn(t *testing.T) {
	l := newLogins(t)
	other := l.person(bob)
	got := l.askRescan(machineID, other)
	expect(t, []any{got.status, got.body["reason"]}, []any{403, "rescan-not-allowed"})
	if !strings.Contains(got.body["detail"].(string), "fleet_rescan_any_machine") {
		t.Fatalf("the refusal names no setting: %s", got.raw)
	}
	expect(t, l.audits("fleet.rescan-machine"), 0)

	l.rescanAnyOn()
	expect(t, l.askRescan(machineID, other).status, 200)
	expect(t, l.count(`SELECT count(*) FROM fleet_machines WHERE id = $1 AND rescan_requested_by = $2`, machineID, bob), 1)
}

func TestARescanOfAnUnknownMachineIs404(t *testing.T) {
	l := newLogins(t)
	for _, id := range []string{strings.Repeat("2", 64), "not-a-machine"} {
		got := l.askRescan(id, l.cookie)
		expect(t, []any{got.status, got.body["reason"]}, []any{404, "unknown-machine"})
	}
}

func TestOnlyAPersonSignedInThemselvesAsksForARescan(t *testing.T) {
	l := newLogins(t)
	l.rescanAnyOn()
	write, _ := accessToken(l.api, "write")
	for name, with := range map[string]func(*http.Request){
		"a write token":       bearer(write),
		"the machine's token": bearer(l.token),
		"the agent service":   bearer(l.api.token),
		"no one":              func(r *http.Request) { r.Header.Del("Authorization") },
	} {
		for _, call := range [][2]string{{"POST", rescanPath(machineID)}, {"GET", "/api/v1/fleet/rescans"}} {
			got := l.do(call[0], call[1], "", with)
			if got.status != 401 && got.status != 403 {
				t.Errorf("%s %s: %d %s", name, call[0], got.status, got.raw)
			}
		}
	}
	expect(t, l.count(`SELECT count(*) FROM fleet_machines WHERE rescan_seq > 0`), 0)
}

func TestAnotherMachinesTokenNeitherReadsNorAcknowledgesTheRescan(t *testing.T) {
	l := newLogins(t)
	expect(t, l.askRescan(machineID, l.cookie).status, 200)
	_, laptopToken := l.laptop()
	read := l.do("GET", rotatorBase+"/machines/"+machineID+"/rescan", "", bearer(laptopToken))
	expect(t, read.status, 403)
	ack := l.do("POST", rotatorBase+"/machines/"+machineID+"/rescan", `{"seq": 1}`, bearer(laptopToken))
	expect(t, ack.status, 403)
	expect(t, l.count(`SELECT count(*) FROM fleet_machines WHERE id = $1 AND rescan_done_seq = 0`, machineID), 1)
}
