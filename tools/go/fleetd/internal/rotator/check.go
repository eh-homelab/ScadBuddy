package rotator

import (
	"context"
	"log/slog"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/claudecreds"
)

// The continue message and the post-rotation check (#7990, spec §6.7). After a rotation of a
// dir that sessions stopped on, fleetd names those sessions in the rotation (pending), asks
// core to tell them to continue (core posts its fixed text from the virtual sender rotator,
// and marks a session with no fleet agent unreachable), then watches each told session's
// transcript: its first answer after the message passes, a new rate limit fails (the event
// cools the login and starts the next rotation, as any rate limit does), and no answer in
// NoAnswerAfter is no-answer. verified_at is the first pass. Only a dir whose login fleetd
// rotated gets a check, so a dir with no pool login is never told anything.

// NoAnswerAfter is how long a told session has to answer (spec §6.7's call).
const NoAnswerAfter = 10 * time.Minute

type checkPhase int

const (
	// naming: PUT the rotation's sessions, each pending.
	naming checkPhase = iota
	// telling: POST the continue.
	telling
	// watching: read the told sessions' transcripts and write each result.
	watching
)

// check is one rotation's check. It lives in memory only: a restart ends it, its sessions keep
// the results core last stored, and core's read shows one still pending as no-answer (told) or
// unreachable (never told) once the rotation is over.
type check struct {
	id       string
	phase    checkPhase
	sessions []Told
	told     map[string]time.Time // when each told session got the message (fleetd's clock)
	verified *time.Time
	dirty    bool // a result changed since core last stored them
	// held are the answers and rate limits read while the continue is retried (its reply was
	// lost, so core may have told the session already): replayed once core says when it told it.
	held map[string][]claudecreds.Event
	// mayHaveTold: a continue failed after core may have got it (mayHaveReached), so core may
	// have told sessions.
	mayHaveTold bool
}

func newCheck(id string, sessions []string) *check {
	c := &check{id: id, told: map[string]time.Time{}}
	for _, s := range sessions {
		c.sessions = append(c.sessions, Told{SessionID: s, Result: "pending"})
	}
	return c
}

// watches tells whether session's transcript is read for answers: while the continue is sent
// (its reply may be lost after core told the session) and while the check waits for one.
func (c *check) watches(session string) bool {
	if c == nil || c.phase == naming {
		return false
	}
	if c.phase == telling {
		e := c.entry(session)
		return e != nil && e.Result == "pending"
	}
	_, ok := c.told[session]
	return ok && c.entry(session).Result == "pending"
}

func (c *check) entry(session string) *Told {
	for i := range c.sessions {
		if c.sessions[i].SessionID == session {
			return &c.sessions[i]
		}
	}
	return nil
}

func stamp(t time.Time) *string {
	s := t.UTC().Format(time.RFC3339Nano)
	return &s
}

// set gives a session its result at t.
func (c *check) set(session, result string, t time.Time) {
	e := c.entry(session)
	e.Result, e.At = result, stamp(t)
	if result == "passed" && c.verified == nil {
		c.verified = &t
	}
	c.dirty = true
}

// observe applies one transcript event of session to the dir's check: an answer after the
// message passes it, a rate limit after it fails it.
func (r *Rotator) observe(d *dir, session string, ev claudecreds.Event) {
	for _, c := range d.checks {
		r.observeOne(d, c, session, ev)
	}
}

// watching tells whether any of the dir's checks reads session's transcript for answers.
func (d *dir) watching(session string) bool {
	for _, c := range d.checks {
		if c.watches(session) {
			return true
		}
	}
	return false
}

func (r *Rotator) observeOne(d *dir, c *check, session string, ev claudecreds.Event) {
	if !c.watches(session) {
		return
	}
	if c.phase == telling {
		if ev.Timestamp.IsZero() {
			ev.Timestamp = r.now()
		}
		if c.held == nil {
			c.held = map[string][]claudecreds.Event{}
		}
		c.held[session] = append(c.held[session], ev)
		return
	}
	at := ev.Timestamp
	if !at.IsZero() && !at.After(c.told[session]) {
		return
	}
	if at.IsZero() {
		at = r.now()
	}
	switch ev.Kind {
	case claudecreds.KindAnswer:
		c.set(session, "passed", at)
		slog.Info("fleetd: a told session answered after the rotation", "config_dir", d.path, "session", session, "rotation", c.id)
	case claudecreds.KindRateLimit:
		c.set(session, "failed", at)
		slog.Info("fleetd: a told session hit a rate limit again after the rotation", "config_dir", d.path, "session", session, "rotation", c.id)
	}
}

// startCheck begins the check of rotation id for sessions. A check still running keeps
// running: each rotation's told sessions get their own window and their own results.
func (r *Rotator) startCheck(d *dir, id string, sessions []string) {
	d.checks = append(d.checks, newCheck(id, sessions))
}

// driveCheck moves the dir's check on: names the sessions, tells them, then writes each
// result as it comes, and no-answer for a session silent for NoAnswerAfter. A call core
// refuses ends the check; one that may succeed again is tried at the next step.
func (r *Rotator) driveCheck(ctx context.Context, d *dir) {
	kept := d.checks[:0]
	for _, c := range d.checks {
		if r.driveOne(ctx, d, c) {
			kept = append(kept, c)
		}
	}
	d.checks = kept
}

// endRefused ends a check whose continue core refused (such as 409 rotation-too-old). When
// no continue went out before, core told none of the sessions, so each still pending is
// written unreachable, once. When an earlier continue failed after core may have got it (a
// 5xx, 408 or 429, or no reply), core may have told some sessions, and fleetd does not know
// which. Then fleetd writes nothing: unreachable would say that a told session was never told.
// Core also keeps a told session's result when a PUT names it unreachable. A write that fails
// is logged. Core's read
// shows a session still pending as no-answer (told) or unreachable (never told) once its
// rotation is over.
func (r *Rotator) endRefused(ctx context.Context, d *dir, c *check) {
	if c.mayHaveTold {
		slog.Warn("fleetd: core refused a continue after an earlier one failed; core may have told "+
			"the sessions, so fleetd leaves their results to core", "config_dir", d.path, "rotation", c.id)
		return
	}
	now := r.now()
	for _, s := range c.sessions {
		if s.Result == "pending" {
			c.set(s.SessionID, "unreachable", now)
		}
	}
	if !c.dirty {
		return
	}
	if err := r.o.Core.PutRotation(ctx, c.id, c.sessions, c.verified); err != nil {
		slog.Warn("fleetd: writing a refused rotation's sessions unreachable failed", "config_dir", d.path,
			"rotation", c.id, "err", err)
		return
	}
	c.dirty = false
}

// driveOne moves one check on and tells whether it still runs.
func (r *Rotator) driveOne(ctx context.Context, d *dir, c *check) (running bool) {
	running = true
	stop := func(what string, err error) bool {
		if err == nil {
			r.ok()
			return false
		}
		if transient(err) {
			slog.Warn("fleetd: "+what+" failed; it is tried again", "rotation", c.id, "err", err)
		} else {
			slog.Warn("fleetd: "+what+" failed; core refused it, so the check ends", "rotation", c.id, "err", err)
			running = false
			if c.phase == telling {
				r.endRefused(ctx, d, c)
			}
		}
		return true
	}
	if c.phase == naming {
		if stop("naming a rotation's sessions", r.o.Core.PutRotation(ctx, c.id, c.sessions, nil)) {
			return
		}
		c.phase = telling
	}
	if c.phase == telling {
		ans, err := r.o.Core.Continue(ctx, c.id)
		if mayHaveReached(err) {
			c.mayHaveTold = true
		}
		if stop("sending the continue message", err) {
			return
		}
		now := r.now()
		for _, s := range ans.Sessions {
			e := c.entry(s.SessionID)
			if e == nil {
				continue
			}
			e.At = s.At
			if s.Result == "unreachable" {
				e.Result = s.Result
				slog.Info("fleetd: a session that stopped on the limit is not in the fleet; it is unreachable",
					"config_dir", d.path, "session", s.SessionID, "rotation", c.id)
				continue
			}
			if s.Result == "pending" && s.At != nil {
				// Told by an earlier call whose reply was lost: watch it from when core told it.
				at, perr := time.Parse(time.RFC3339Nano, *s.At)
				if perr != nil {
					at = now
				}
				c.told[s.SessionID] = at
			}
		}
		for _, s := range ans.Told {
			if c.entry(s) != nil {
				c.told[s] = now
			}
		}
		c.phase = watching
		for session, events := range c.held {
			for _, ev := range events {
				r.observeOne(d, c, session, ev)
			}
		}
		c.held = nil
	}
	now := r.now()
	open := false
	for _, s := range c.sessions {
		if s.Result != "pending" {
			continue
		}
		told, ok := c.told[s.SessionID]
		if !ok {
			// Core told it nothing (it was told before): there is no answer to wait for.
			c.set(s.SessionID, "no-answer", now)
			continue
		}
		if now.Sub(told) >= NoAnswerAfter {
			c.set(s.SessionID, "no-answer", now)
			slog.Info("fleetd: a told session did not answer after the rotation", "config_dir", d.path,
				"session", s.SessionID, "rotation", c.id)
			continue
		}
		open = true
	}
	if c.dirty {
		if stop("writing a rotation's check", r.o.Core.PutRotation(ctx, c.id, c.sessions, c.verified)) {
			return
		}
		c.dirty = false
	}
	return open
}
