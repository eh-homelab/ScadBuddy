package devices

import (
	"testing"
	"time"
)

// #8772: callable is the one rule the list and the call route share: a foreground heartbeat
// (front_at) in the last OnlineWindow. It needs no database.
func TestCallableIsAFrontAtInTheWindow(t *testing.T) {
	at := time.Date(2026, 11, 29, 1, 3, 0, 0, time.UTC)
	s := &Store{Now: func() time.Time { return at }}
	fresh, stale := at.Add(-OnlineWindow+time.Second), at.Add(-OnlineWindow-time.Second)
	for _, c := range []struct {
		name  string
		front *time.Time
		want  bool
	}{
		{"behind (front_at null)", nil, false},
		{"in front", &fresh, true},
		{"front_at too old", &stale, false},
	} {
		if got := s.callable(c.front); got != c.want {
			t.Errorf("%s: callable %v, want %v", c.name, got, c.want)
		}
	}
}
