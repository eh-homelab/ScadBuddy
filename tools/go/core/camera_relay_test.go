package main

import (
	"context"
	"net/http"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/camerarelay"
)

// The camera relay's lease (#8717), area relay-lease, through newRouter.

const relayLeasePath = "/api/v1/internal/crud/camera-relay/lease"

func relayXmax(t *testing.T, a *api, into *string) {
	t.Helper()
	if err := a.pool.QueryRow(context.Background(), `SELECT xmax::text FROM camera_relay_leases`).Scan(into); err != nil {
		t.Fatal(err)
	}
}

func leaseBody(holder, address, action string) string {
	return `{"holder":"` + holder + `","address":"` + address + `","action":"` + action + `"}`
}

func TestTheFirstRelayTakesTheLeaseAndTheOthersSeeIt(t *testing.T) {
	a := newAPI(t, "relay-lease")
	relay := asCaller(a.credential("camera-relay", "crud.camera-relay"))
	first := a.do("POST", relayLeasePath, leaseBody("relay-a", "10.42.5.102", "acquire"), relay)
	expect(t, first.status, 200)
	expect(t, first.body["held"], true)
	expect(t, first.body["holder"], "relay-a")
	expect(t, first.body["address"], "10.42.5.102")
	if first.body["expires_at"] == nil {
		t.Fatalf("no expiry: %s", first.raw)
	}
	// Another relay does not take a live lease: it learns where the leader is.
	second := a.do("POST", relayLeasePath, leaseBody("relay-b", "10.42.6.7", "acquire"), relay)
	expect(t, second.status, 200)
	expect(t, second.body["held"], false)
	expect(t, second.body["holder"], "relay-a")
	expect(t, second.body["address"], "10.42.5.102")
	// The holder's acquire renews it.
	again := a.do("POST", relayLeasePath, leaseBody("relay-a", "10.42.5.102", "acquire"), relay)
	expect(t, again.body["held"], true)
}

// #9087: a standby's acquire answers from a read. The row keeps its xmax, which a row lock
// (an ON CONFLICT update whose WHERE is false) would set.
func TestAStandbysAcquireWritesNothing(t *testing.T) {
	a := newAPI(t, "relay-lease")
	relay := asCaller(a.credential("camera-relay", "crud.camera-relay"))
	expect(t, a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"), relay).body["held"], true)
	var before, after string
	relayXmax(t, a, &before)
	got := a.do("POST", relayLeasePath, leaseBody("relay-b", "10.0.0.2", "acquire"), relay)
	expect(t, got.body["held"], false)
	expect(t, got.body["holder"], "relay-a")
	relayXmax(t, a, &after)
	expect(t, after, before)
}

// The read that lets a standby write nothing never skips the holder's own renew (#9095).
func TestTheHoldersRenewWrites(t *testing.T) {
	a := newAPI(t, "relay-lease")
	relay := asCaller(a.credential("camera-relay", "crud.camera-relay"))
	expect(t, a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"), relay).body["held"], true)
	// A lease near its end: a renew that writes moves it well past this.
	a.sql(`UPDATE camera_relay_leases SET expires_at = now() + interval '1 second'`)
	got := a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"), relay)
	expect(t, got.body["held"], true)
	expect(t, got.body["holder"], "relay-a")
	var left float64
	if err := a.pool.QueryRow(context.Background(),
		`SELECT extract(epoch FROM expires_at - now())::float8 FROM camera_relay_leases`).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left < 10 {
		t.Errorf("the renewed lease ends in %.1f s, not a full lease", left)
	}
	// A holder that comes back with a new pod IP keeps the lease and moves its address (#9152).
	moved := a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.2", "acquire"), relay)
	expect(t, moved.body["held"], true)
	expect(t, moved.body["holder"], "relay-a")
	expect(t, moved.body["address"], "10.0.0.2")
	var stored string
	if err := a.pool.QueryRow(context.Background(), `SELECT host(address) FROM camera_relay_leases`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	expect(t, stored, "10.0.0.2")
}

func leaseLeft(t *testing.T, a *api) float64 {
	t.Helper()
	var left float64
	if err := a.pool.QueryRow(context.Background(),
		`SELECT extract(epoch FROM expires_at - now())::float8 FROM camera_relay_leases`).Scan(&left); err != nil {
		t.Fatal(err)
	}
	return left
}

// Each answer says how long the lease has left by the database's clock (expires_in), so a
// relay counts its lead from the send of its call and never from its own guess of the
// lease's length.
func TestEachAnswerSaysHowLongTheLeaseHasLeft(t *testing.T) {
	a := newAPI(t, "relay-lease")
	relay := asCaller(a.credential("camera-relay", "crud.camera-relay"))
	for _, holder := range []string{"relay-a", "relay-b"} {
		got := a.do("POST", relayLeasePath, leaseBody(holder, "10.0.0.1", "acquire"), relay)
		left, ok := got.body["expires_in"].(float64)
		if !ok || left <= camerarelay.LeaseSeconds-2 || left > camerarelay.LeaseSeconds {
			t.Fatalf("%s: expires_in %v, want just under %d: %s", holder, got.body["expires_in"], camerarelay.LeaseSeconds, got.raw)
		}
	}
}

// A holder's acquire writes only once its lease has less than RenewBelow left: the others
// answer held from a read, which costs no commit.
func TestAHoldersAcquireWritesOnlyWhenItsLeaseRunsLow(t *testing.T) {
	a := newAPI(t, "relay-lease")
	relay := asCaller(a.credential("camera-relay", "crud.camera-relay"))
	expect(t, a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"), relay).body["held"], true)
	var before, after string
	a.sql(`UPDATE camera_relay_leases SET expires_at = now() + make_interval(secs => $1)`, float64(camerarelay.RenewBelow)+1)
	relayXmax(t, a, &before)
	got := a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"), relay)
	expect(t, got.body["held"], true)
	relayXmax(t, a, &after)
	expect(t, after, before)
	if left := got.body["expires_in"].(float64); left > camerarelay.RenewBelow+1 {
		t.Errorf("a read answered expires_in %.1f, more than the row holds", left)
	}
	// Below RenewBelow, the acquire renews the lease to its full length.
	a.sql(`UPDATE camera_relay_leases SET expires_at = now() + make_interval(secs => $1)`, float64(camerarelay.RenewBelow)-1)
	got = a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"), relay)
	expect(t, got.body["held"], true)
	if left := leaseLeft(t, a); left < camerarelay.LeaseSeconds-2 {
		t.Errorf("the renewed lease ends in %.1f s, not a full lease", left)
	}
}

// The holder's read short-cut compares Postgres's host(address) with Go's form of the
// address, so an IPv6 or IPv4-mapped address must match too, or every acquire writes (#10518).
func TestAHoldersAcquireOnIPv6ReadsAboveRenewBelow(t *testing.T) {
	for _, address := range []string{"2001:db8::1", "::ffff:10.0.0.1", "fd00:10:42::5"} {
		t.Run(address, func(t *testing.T) {
			a := newAPI(t, "relay-lease")
			relay := asCaller(a.credential("camera-relay", "crud.camera-relay"))
			expect(t, a.do("POST", relayLeasePath, leaseBody("relay-a", address, "acquire"), relay).body["held"], true)
			a.sql(`UPDATE camera_relay_leases SET expires_at = now() + make_interval(secs => $1)`, float64(camerarelay.RenewBelow)+5)
			var before, after string
			relayXmax(t, a, &before)
			got := a.do("POST", relayLeasePath, leaseBody("relay-a", address, "acquire"), relay)
			expect(t, got.body["held"], true)
			relayXmax(t, a, &after)
			expect(t, after, before)
		})
	}
}

func TestAnExpiredLeaseGoesToTheNextRelay(t *testing.T) {
	a := newAPI(t, "relay-lease")
	relay := asCaller(a.credential("camera-relay", "crud.camera-relay"))
	expect(t, a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"), relay).body["held"], true)
	a.sql(`UPDATE camera_relay_leases SET expires_at = now() - interval '1 second'`)
	got := a.do("POST", relayLeasePath, leaseBody("relay-b", "fd00::7", "acquire"), relay)
	expect(t, got.body["held"], true)
	expect(t, got.body["holder"], "relay-b")
	expect(t, got.body["address"], "fd00::7")
	// The old holder's next call finds it lost.
	lost := a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"), relay)
	expect(t, lost.body["held"], false)
	expect(t, lost.body["holder"], "relay-b")
}

func TestAReleaseFreesTheLeaseOnlyForItsHolder(t *testing.T) {
	a := newAPI(t, "relay-lease")
	relay := asCaller(a.credential("camera-relay", "crud.camera-relay"))
	a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"), relay)
	other := a.do("POST", relayLeasePath, leaseBody("relay-b", "10.0.0.2", "release"), relay)
	expect(t, other.status, 200)
	expect(t, other.body["holder"], "relay-a")
	gone := a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "release"), relay)
	expect(t, gone.raw, `{"held":false,"holder":null,"address":null,"expires_at":null,"expires_in":null}`)
	expect(t, a.do("POST", relayLeasePath, leaseBody("relay-b", "10.0.0.2", "acquire"), relay).body["held"], true)
}

func TestTheLeaseRefusesABadBodyAndOtherCallers(t *testing.T) {
	a := newAPI(t, "relay-lease")
	relay := asCaller(a.credential("camera-relay", "crud.camera-relay"))
	for _, body := range []string{
		leaseBody("relay-a", "not-an-ip", "acquire"),
		leaseBody("relay-a", "0.0.0.0", "acquire"),
		leaseBody("relay-a", "fe80::1%eth0", "acquire"),
		leaseBody("Relay_A", "10.0.0.1", "acquire"),
		leaseBody("relay-a", "10.0.0.1", "renew"),
		`{"holder":"relay-a","address":"10.0.0.1","action":"acquire","extra":1}`,
	} {
		expect(t, a.do("POST", relayLeasePath, body, relay).status, http.StatusUnprocessableEntity)
	}
	for _, caller := range []string{"camera", "print", "agent"} {
		got := a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"),
			asCaller(a.credential(caller, "crud."+caller)))
		expect(t, got.status, 403)
	}
}

func TestWithoutTheAreaTheLeaseGoesToPython(t *testing.T) {
	a := newAPI(t, "")
	got := a.do("POST", relayLeasePath, leaseBody("relay-a", "10.0.0.1", "acquire"),
		asCaller(a.credential("camera-relay", "crud.camera-relay")))
	expect(t, got.status, http.StatusTeapot)
}
