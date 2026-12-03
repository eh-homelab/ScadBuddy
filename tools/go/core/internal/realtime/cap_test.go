package realtime

import (
	"context"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// A saved realtime_sockets applies at the next handshake, with no restart (#9626): a smaller
// cap closes no open socket and refuses new ones until fewer are open; a larger one lets
// them in at once.
func TestTheSocketCapFollowsTheStoredSettingAtEachHandshake(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	save := func(value string) {
		t.Helper()
		if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ('realtime_sockets', $1::jsonb)
			ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, value); err != nil {
			t.Fatal(err)
		}
	}
	s := &Socket{Pool: pool, envSockets: 2}
	if !s.take(ctx) || !s.take(ctx) {
		t.Fatal("the env cap of 2 refused a socket")
	}
	if s.take(ctx) {
		t.Fatal("a third socket passed the env cap of 2")
	}
	save("1")
	if s.take(ctx) {
		t.Fatal("a smaller saved cap let a socket in")
	}
	s.give()
	if s.take(ctx) {
		t.Fatal("one open socket under a cap of 1 let another in")
	}
	s.give()
	if !s.take(ctx) {
		t.Fatal("no socket open under a cap of 1, and it was refused")
	}
	save("3")
	if !s.take(ctx) || !s.take(ctx) {
		t.Fatal("a larger saved cap did not apply at once")
	}
	if s.take(ctx) {
		t.Fatal("a fourth socket passed the saved cap of 3")
	}
	if _, err := pool.Exec(ctx, `DELETE FROM settings WHERE name = 'realtime_sockets'`); err != nil {
		t.Fatal(err)
	}
	if s.take(ctx) {
		t.Fatal("a cleared setting did not fall back to the env cap")
	}
}
