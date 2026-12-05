package realtime

import (
	"context"
	"regexp"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
)

// A fleet session's page (#9414) follows fleet:session:<id> to hear of its session's new
// transcript and file bytes (core's fleet.session_files event, internal/fleet/session.go). Only
// a person signed in themselves whose session it is may follow it, or, while the setting
// allow_anonymous names the fleet (#9453), an anonymous socket from ScadBuddy's own origin for the
// stored principal's sessions, as the session's read routes say; a token's or a device's
// socket may not. The event is opaque to Python's model,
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
	reader := x.currentReader()
	if x.s.FleetSessions == nil || x.who.device != "" || reader == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return x.s.FleetSessions.SessionVisible(ctx, strings.TrimPrefix(t.Str, FleetSessionTopicPrefix), reader)
}

// currentReader is the person whose fleet sessions this socket reads now.
func (x *session) currentReader() string {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.reader
}

// anonymousReaderLive reads the anonymous allowance of auth.AreaFleet again (#9453,
// auth.Resolver.AnonymousAs) for a socket that took it, at each settings change and resync. When the principal changed,
// or the allowance is off (a failed read is off), the socket stops following every fleet
// session topic, so turning it off ends access at once; it reads as the new principal after.
// It says whether it dropped a topic: then pump closes the socket with FleetAccessChanged, so
// the page reconnects and each fleet session topic it subscribes again is checked against the
// new principal.
func (x *session) anonymousReaderLive(ctx context.Context) bool {
	if !x.who.anonymousReader || x.s.Gate == nil || x.s.Gate.Resolver == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	now := x.s.Gate.Resolver.AnonymousAs(ctx, auth.AreaFleet)
	x.mu.Lock()
	defer x.mu.Unlock()
	if now == x.reader {
		return false
	}
	x.reader = now
	dropped := false
	for t := range x.topics {
		if fleetSessionTopic.MatchString(t) {
			delete(x.topics, t)
			dropped = true
		}
	}
	return dropped
}
