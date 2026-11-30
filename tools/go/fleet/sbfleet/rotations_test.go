package sbfleet

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

const rotationID = "7d1e0c2a-0000-4000-8000-000000000001"

var rotMachine = strings.Repeat("ab", 32)

// rotationsJSON is core's page: a checked rotation, and one whose from credential is gone.
const rotationsJSON = `{"rotations":[{"id":"` + rotationID + `","machine_id":"` + "abababababababababababababababababababababababababababababababab" + `",
	"machine":{"id":"abababababababababababababababababababababababababababababababab","hostname":"devbox"},
	"config_dir":"/home/u/.claude","from_credential_id":"c1","to_credential_id":"c2",
	"from_credential":{"id":"c1","name":"Main","kind":"claude_login","last4":"wxyz"},
	"to_credential":{"id":"c2","name":null,"kind":"claude_login","last4":"abcd"},
	"reason":"rate_limit","rotated_at":"2026-11-28T12:00:00Z",
	"sessions":[{"session_id":"` + sid + `","result":"passed","at":"2026-11-28T12:00:30Z"}],
	"verified_at":"2026-11-28T12:01:00Z","created_at":"2026-11-28T12:00:00Z","updated_at":"2026-11-28T12:01:00Z"},
	{"id":"7d1e0c2a-0000-4000-8000-000000000002","machine_id":"abababababababababababababababababababababababababababababababab",
	"machine":{"id":"abababababababababababababababababababababababababababababababab","hostname":"devbox"},
	"config_dir":null,"from_credential_id":"c-gone","to_credential_id":null,"from_credential":null,"to_credential":null,
	"reason":"rate_limit","rotated_at":"2026-11-28T11:00:00Z","sessions":[],"verified_at":null,
	"created_at":"2026-11-28T11:00:00Z","updated_at":"2026-11-28T11:00:00Z"}],"more":true}`

func TestRegistryRotations(t *testing.T) {
	r, f := newRegistry(t, 200, rotationsJSON)
	list, more, err := r.Rotations(context.Background(), 5, rotationID, rotMachine)
	if err != nil {
		t.Fatal(err)
	}
	got := f.last(t)
	if got.Method != "GET" || got.Path != base+"/rotations" || got.Auth != "Bearer tok" ||
		got.Query != "after="+rotationID+"&limit=5&machine_id="+rotMachine {
		t.Fatalf("core saw %+v", got)
	}
	if !more || len(list) != 2 {
		t.Fatalf("read %+v", list)
	}
	first := list[0]
	if first.Machine.Hostname != "devbox" || *first.ConfigDir != "/home/u/.claude" || first.FromCredential.Last4 != "wxyz" ||
		first.VerifiedAt == nil || len(first.Sessions) != 1 || first.Sessions[0].Result != "passed" {
		t.Fatalf("rotation %+v", first)
	}
	if _, _, err := r.Rotations(context.Background(), 0, "", ""); err != nil {
		t.Fatal(err)
	}
	if got := f.last(t); got.Query != "" {
		t.Errorf("an empty query sent %q", got.Query)
	}
}

// TestChatRotations: the view copies the fields fleetchat shows, and a credential that is gone
// is named by its id alone.
func TestChatRotations(t *testing.T) {
	r, f := newRegistry(t, 200, rotationsJSON)
	list, more, err := ChatRotations(r).Rotations(context.Background(),
		fleetchat.RotationsQuery{Limit: 2, MachineID: rotMachine})
	if err != nil {
		t.Fatal(err)
	}
	if got := f.last(t); got.Query != "limit=2&machine_id="+rotMachine {
		t.Fatalf("core saw %+v", got)
	}
	if !more || len(list) != 2 {
		t.Fatalf("read %+v", list)
	}
	a := list[0]
	at := time.Date(2026, 11, 28, 12, 0, 30, 0, time.UTC)
	if a.ID != rotationID || a.Machine.ID != rotMachine || a.Machine.Hostname != "devbox" || a.Reason != "rate_limit" ||
		a.From == nil || *a.From.Name != "Main" || a.From.Kind != "claude_login" || a.To.Last4 != "abcd" ||
		a.To.Name != nil || len(a.Sessions) != 1 || a.Sessions[0].SessionID != sid || !a.Sessions[0].At.Equal(at) {
		t.Fatalf("rotation %+v", a)
	}
	b := list[1]
	if b.ConfigDir != nil || b.From == nil || b.From.ID != "c-gone" || b.From.Last4 != "" || b.To != nil ||
		b.VerifiedAt != nil || b.Sessions == nil {
		t.Fatalf("rotation %+v", b)
	}
}

func TestRotationsErrors(t *testing.T) {
	r, _ := newRegistry(t, 404, problem(404, "unknown-rotation"))
	if _, _, err := ChatRotations(r).Rotations(context.Background(), fleetchat.RotationsQuery{After: rotationID}); !errors.Is(err, fleetchat.ErrUnknownRotation) {
		t.Fatalf("got %v", err)
	}
	r, _ = newRegistry(t, 403, `{"detail":"These routes belong to another service.","reason":"wrong_caller"}`)
	if _, _, err := r.Rotations(context.Background(), 0, "", ""); err == nil || errors.Is(err, fleetchat.ErrUnknownRotation) {
		t.Fatalf("got %v", err)
	}
}
