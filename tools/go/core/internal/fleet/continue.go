package fleet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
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

// tellAllFromRotator stores a DM from `rotator` with text to each of sessions, and its
// delivery, in one statement in tx, and answers the messages and their recipients. The caller
// holds sendLock and has checked that each session has a fleet agent; it announces the
// messages after the commit (announceAll). run is a person's continue's workflow run, which
// each message keeps as continue_run; "" for none.
func tellAllFromRotator(ctx context.Context, tx pgx.Tx, sessions []string, text, run string) ([]toldMessage, []recipient, error) {
	if len(sessions) == 0 {
		return []toldMessage{}, nil, nil
	}
	// The rotator's continue names no continue_run column, so it does not wait on the migration
	// that adds it.
	insert := `INSERT INTO fleet_messages (from_sender, to_session, text)
			SELECT $1, u.s, $3 FROM unnest($2::uuid[]) WITH ORDINALITY AS u(s, i) ORDER BY u.i`
	args := []any{continueSender, sessions, text}
	if run != "" {
		insert = `INSERT INTO fleet_messages (from_sender, to_session, text, continue_run)
			SELECT $1, u.s, $3, $4 FROM unnest($2::uuid[]) WITH ORDINALITY AS u(s, i) ORDER BY u.i`
		args = append(args, run)
	}
	rows, err := tx.Query(ctx, `WITH m AS (`+insert+` RETURNING seq, to_session),
		d AS (INSERT INTO fleet_deliveries (session_id, seq) SELECT to_session, seq FROM m)
		SELECT m.seq, m.to_session::text, a.handle FROM m JOIN fleet_agents a ON a.session_id = m.to_session
		ORDER BY m.seq`, args...)
	if err != nil {
		return nil, nil, err
	}
	return collectTold(rows)
}

// collectTold reads rows of (seq, session, handle).
func collectTold(rows pgx.Rows) ([]toldMessage, []recipient, error) {
	told := []toldMessage{}
	var sent []recipient
	defer rows.Close()
	for rows.Next() {
		var m toldMessage
		var rc recipient
		if err := rows.Scan(&m.Seq, &m.SessionID, &rc.Handle); err != nil {
			return nil, nil, err
		}
		rc.Session = m.SessionID
		told = append(told, m)
		sent = append(sent, rc)
	}
	return told, sent, rows.Err()
}

// announceAll publishes the committed messages told as fleet.message events in one
// transaction: each event names a chunk of the recipients (events), and its seq is the
// newest message's, so each recipient's own message is at or below it. A reader of the event
// reads its recipients' inboxes.
func announceAll(ctx context.Context, pool *pgxpool.Pool, told []toldMessage, sent []recipient) error {
	if len(sent) == 0 {
		return nil
	}
	var last int64
	for _, m := range told {
		last = max(last, m.Seq)
	}
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		for _, fields := range events(last, sent, "") {
			if _, err := bus.PublishIn(ctx, tx, kind, fields...); err != nil {
				return err
			}
		}
		return nil
	})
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
		var pending []*toldSession
		var ids []string
		for i := range sessions {
			if s := &sessions[i]; s.Result == "pending" && s.At == nil {
				pending = append(pending, s)
				ids = append(ids, s.SessionID)
			}
		}
		// Whether each pending session has a row on this machine and a fleet agent, in one
		// query, in the order of ids.
		rows, err := tx.Query(ctx, `SELECT
				EXISTS (SELECT 1 FROM fleet_session_hosts h WHERE h.session_id = u.s AND h.machine_id = $2),
				EXISTS (SELECT 1 FROM fleet_agents a WHERE a.session_id = u.s)
			FROM unnest($1::uuid[]) WITH ORDINALITY AS u(s, i) ORDER BY u.i`, ids, machine)
		if err != nil {
			return err
		}
		reach, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (bool, error) {
			var mine, agent bool
			err := row.Scan(&mine, &agent)
			return mine && agent, err
		})
		if err != nil {
			return err
		}
		var tell []string
		for i, s := range pending {
			at := now
			s.At = &at
			if !reach[i] {
				s.Result = "unreachable"
				continue
			}
			tell = append(tell, s.SessionID)
		}
		// sendLock orders the seqs; it is held only for the batched write and the commit.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, sendLock); err != nil {
			return err
		}
		if told, sent, err = tellAllFromRotator(ctx, tx, tell, text, ""); err != nil {
			return err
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
	// As announce: the rows are the record, so a failure is logged and the answer stands.
	actx, cancel := context.WithTimeout(context.WithoutCancel(ctx), announceTimeout)
	defer cancel()
	if err := announceAll(actx, f.Pool, told, sent); err != nil {
		slog.ErrorContext(ctx, "could not announce the rotation's continue messages", "error", err.Error())
	}
	return map[string]any{"rotation": rotation, "told": told}, nil
}
