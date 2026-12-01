package fleet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// The continue message after a rotation (#7990; spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.7). A machine's fleet token never
// posts as a virtual sender (POST /virtual-messages is service-only). Instead it asks core to
// continue one of its own rotations: core tells only the sessions that rotation names and that
// run on that machine, with a text it builds from the rotation's row (its hostname is the one
// the machine reported with PUT /machines/{id}), never text from the caller's body.

// continueSender is the virtual sender a continue message comes from.
const continueSender = "rotator"

// continueMaxAge is how long after a rotation its sessions may be told: the check waits 10
// minutes for an answer (§6.7), so an hour bounds a machine that asks again and again. It is
// measured from rotated_at, which the machine sends, and from created_at, core's own clock.
const continueMaxAge = time.Hour

// checkGrace is how long a told session's check may still run after continueMaxAge: fleetd's
// wait for an answer (its rotator NoAnswerAfter, §6.7), and time for its last PUT of the result.
const checkGrace = 15 * time.Minute

// CloseStale is a rotation's sessions as a reader sees them. Once the rotation was created
// over continueMaxAge plus checkGrace before now, no continue tells a session and no check
// still waits. A session still pending with an at was told, and fleetd lost its check (it
// restarted) or never wrote the result, so it reads as no-answer. A session still pending
// with no at was never told (the check stopped before the continue went through), so it
// reads as unreachable: no-answer says that a message went out. The stored row does not
// change.
func CloseStale(raw []byte, created, now time.Time) ([]byte, error) {
	if now.Sub(created) <= continueMaxAge+checkGrace {
		return raw, nil
	}
	var sessions []toldSession
	if err := json.Unmarshal(raw, &sessions); err != nil {
		return nil, err
	}
	changed := false
	for i := range sessions {
		if sessions[i].Result != "pending" {
			continue
		}
		if sessions[i].At != nil {
			sessions[i].Result = "no-answer"
		} else {
			sessions[i].Result = "unreachable"
		}
		changed = true
	}
	if !changed {
		return raw, nil
	}
	return json.Marshal(sessions)
}

// ContinueRoutes are the machine's continue route, under /api/v1/internal/crud/fleet-rotator.
// main mounts them for the service credential and for a fleet access token.
func ContinueRoutes(pool *pgxpool.Pool) []crud.Route {
	f := &Fleet{Pool: pool}
	return []crud.Route{
		{Method: "POST", Path: "/rotations/{id}/continue", Handle: f.continueRotation, MaxBody: smallBodyMax},
	}
}

// ContinueText is the fixed continue message (§6.7). credential is the login's fleet name, or
// "" when it has none that the fleet may show.
func ContinueText(hostname, credential string) string {
	if credential == "" {
		credential = "another login"
	}
	return fmt.Sprintf("The Claude login on %s moved to %s. Continue the task you were doing.", hostname, credential)
}

// PersonContinueText is the fixed continue message a person sends from the fleet server's
// POST /api/continue (§6.8): it names no login, since a person's continue follows no rotation.
const PersonContinueText = "The Claude login may have changed. Continue the task you were doing."

// tellFromRotator stores a DM from `rotator` to session with text, and its delivery, in tx. The
// caller holds sendLock and has checked that session has a fleet agent; it announces the
// message after the commit.
func tellFromRotator(ctx context.Context, tx pgx.Tx, session, text string) (toldMessage, recipient, error) {
	var seq int64
	var handle string
	if err := tx.QueryRow(ctx, `WITH m AS (INSERT INTO fleet_messages (from_sender, to_session, text)
			VALUES ($1, $2, $3) RETURNING seq)
		SELECT m.seq, a.handle FROM m, fleet_agents a WHERE a.session_id = $2`,
		continueSender, session, text).Scan(&seq, &handle); err != nil {
		return toldMessage{}, recipient{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO fleet_deliveries (session_id, seq) VALUES ($1, $2)`,
		session, seq); err != nil {
		return toldMessage{}, recipient{}, err
	}
	return toldMessage{SessionID: session, Seq: seq}, recipient{Session: session, Handle: handle}, nil
}

// toldSession is one entry of a rotation's sessions: the check's result for one session.
type toldSession struct {
	SessionID string  `json:"session_id"`
	Result    string  `json:"result"`
	At        *string `json:"at"`
}

type toldMessage struct {
	SessionID string `json:"session_id"`
	Seq       int64  `json:"seq"`
}

// continueRotation tells each session the rotation names with result pending and no `at` yet:
// a DM from `rotator`, and `at` set to now. A session with no fleet agent (no live row, so no
// fleet chat) is marked unreachable, and so is one with no row on the rotation's machine: it
// is never told, and the rotation's other sessions are told all the same.
func (f *Fleet) continueRotation(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id")
	if err != nil {
		return nil, err
	}
	machine := b.Match("machine_id", 64, 64, machinePattern)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var (
		rotation map[string]any
		told     = []toldMessage{}
		sent     []recipient
	)
	err = pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		if err := OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, sendLock); err != nil {
			return err
		}
		var (
			owner, hostname string
			credential      *string
			rotatedAt       time.Time
			createdAt       time.Time
			raw             []byte
		)
		// Only a fleet row's name is shown, as the rotations read shows it.
		err := tx.QueryRow(ctx, `SELECT r.machine_id, m.hostname, c.name, r.rotated_at, r.created_at, r.sessions
			FROM fleet_rotations r JOIN fleet_machines m ON m.id = r.machine_id
			LEFT JOIN ai_credentials c ON c.id = r.to_credential_id AND c.scope IN ('fleet', 'both')
			WHERE r.id = $1 FOR UPDATE OF r`, id).Scan(&owner, &hostname, &credential, &rotatedAt, &createdAt, &raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusNotFound, "no rotation has that id", "unknown-rotation")
		}
		if err != nil {
			return err
		}
		if owner != machine {
			return httpx.WithReason(http.StatusForbidden, "the rotation is another machine's", "rotation-of-another-machine")
		}
		// created_at bounds a rotated_at that a machine sent in the future.
		if time.Since(rotatedAt) > continueMaxAge || time.Since(createdAt) > continueMaxAge {
			return httpx.WithReason(http.StatusConflict, "the rotation is over an hour old", "rotation-too-old")
		}
		var sessions []toldSession
		if err := json.Unmarshal(raw, &sessions); err != nil {
			return err
		}
		name := ""
		if credential != nil {
			name = *credential
		}
		text := ContinueText(hostname, name)
		now := time.Now().UTC().Format(time.RFC3339Nano)
		for i := range sessions {
			s := &sessions[i]
			if s.Result != "pending" || s.At != nil {
				continue
			}
			var mine, agent bool
			if err := tx.QueryRow(ctx, `SELECT
					EXISTS (SELECT 1 FROM fleet_session_hosts WHERE session_id = $1 AND machine_id = $2),
					EXISTS (SELECT 1 FROM fleet_agents WHERE session_id = $1)`,
				s.SessionID, machine).Scan(&mine, &agent); err != nil {
				return err
			}
			at := now
			s.At = &at
			if !mine || !agent {
				s.Result = "unreachable"
				continue
			}
			m, rc, err := tellFromRotator(ctx, tx, s.SessionID, text)
			if err != nil {
				return err
			}
			told = append(told, m)
			sent = append(sent, rc)
		}
		encoded, err := json.Marshal(sessions)
		if err != nil {
			return err
		}
		var out []byte
		if err := tx.QueryRow(ctx, `UPDATE fleet_rotations SET sessions = $2::jsonb, updated_at = now()
			WHERE id = $1 RETURNING jsonb_build_object('id', id::text, 'machine_id', machine_id, 'sessions', sessions,
			'verified_at', verified_at)`, id, string(encoded)).Scan(&out); err != nil {
			return err
		}
		if err := json.Unmarshal(out, &rotation); err != nil {
			return err
		}
		kind, pid, label := Principal(r)
		_, err = tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
			principal_label, outcome, detail, started_at, finished_at)
			VALUES ('credential', 'fleet.continue', 'http', $1, $2, $3, 'ok', $4, now(), now())`,
			kind, pid, label, fmt.Sprintf("rotation %s on machine %s: %d session(s) told", id, machine[:12], len(told)))
		return err
	})
	if err != nil {
		return nil, err
	}
	for i, rc := range sent {
		f.announce(r, told[i].Seq, []recipient{rc}, "")
	}
	return map[string]any{"rotation": rotation, "told": told}, nil
}
