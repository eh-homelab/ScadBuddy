package realtime

import (
	"context"
	"regexp"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
)

// A fleet session's page (#9414) follows fleet:session:<id> to hear of its session's new
// transcript and file bytes (core's fleet.session_files event, internal/fleet/session.go). Only
// a person signed in themselves whose session it is may follow it, as the session's read
// routes say; a token's or a device's socket may not. The event is opaque to Python's model,
// so its topics and its frame's data are its own fields, as a device event's are.

// FleetSessions is the fleet-files area as the socket uses it (fleet.SessionReaders).
type FleetSessions interface {
	// SessionVisible says whether principal reads the session. A failed read is false.
	SessionVisible(ctx context.Context, session, principal string) bool
}

const (
	// FleetSessionTopicPrefix starts a fleet session's topic (fleet.SessionTopicPrefix).
	FleetSessionTopicPrefix = "fleet:session:"
	fleetSessionKind        = "fleet.session_files"
)

var fleetSessionTopic = regexp.MustCompile(`^fleet:session:` + uuidText + `$`)

// fleetTopic says whether t is a fleet session's topic.
func fleetTopic(t bus.Value) bool { return t.Kind == 's' && fleetSessionTopic.MatchString(t.Str) }

// fleetEvent says whether e is a fleet session's event.
func fleetEvent(e *bus.Event) bool { return e.Opaque && e.Kind == fleetSessionKind }

// fleetAllowed says whether this socket may follow the fleet session topic t.
func (x *session) fleetAllowed(ctx context.Context, t bus.Value) bool {
	if x.s.FleetSessions == nil || x.who.device != "" || x.who.reader == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return x.s.FleetSessions.SessionVisible(ctx, strings.TrimPrefix(t.Str, FleetSessionTopicPrefix), x.who.reader)
}
