package fleet

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// A person's continue (#8693 part 2; spec 2026-11-26-fleet-session-registry-and-rotator-design
// §6.8): the fleet chat server's POST /api/continue, which is open to the LAN, asks core as
// caller fleet to tell every live session, one machine's live sessions or one live session
// PersonContinueText from `rotator`. The body names only the target, never text or a sender,
// so caller fleet still posts no free text as a virtual sender (POST /virtual-messages stays
// service-only). Each target is continued at most once per continueTargetEvery, kept in
// fleet_continue_limits under sendLock, so every fleet server replica shares the limit. A
// continue that told no session does not count.

// continueTargetEvery is how often one target may be continued.
const continueTargetEvery = time.Minute

// ContinueTargetRoutes are caller fleet's continue route, under /api/v1/internal/crud/fleet.
func ContinueTargetRoutes(pool *pgxpool.Pool) []crud.Route {
	f := &Fleet{Pool: pool}
	return []crud.Route{
		{Method: "POST", Path: "/continue", Handle: f.continueTarget, MaxBody: smallBodyMax},
	}
}

// continueTarget tells the target's live sessions that have a fleet agent PersonContinueText.
// The body is exactly one of {"all": true}, {"machine_id": …} or {"session_id": …}; any other
// field is a 422. An unknown machine or session is a 404; a target continued less than a
// minute ago (by a continue that told a session) is a 429 continue-too-soon with retry_at and
// Retry-After, and tells no one.
func (f *Fleet) continueTarget(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "all", "machine_id", "session_id")
	if err != nil {
		return nil, err
	}
	all := b.OptBool("all")
	machine := b.OptText("machine_id", 64, 64, machinePattern)
	session := b.OptUUID("session_id")
	if err := b.Err(); err != nil {
		return nil, err
	}
	given := 0
	for _, set := range []bool{all != nil, machine != nil, session != nil} {
		if set {
			given++
		}
	}
	if given != 1 || (all != nil && !*all) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body"},
			Msg: `give exactly one of "all": true, machine_id or session_id`})
	}
	var target, filter string
	var arg any
	switch {
	case machine != nil:
		target, filter, arg = "machine:"+*machine, `h.machine_id = $1`, *machine
	case session != nil:
		id := strings.ToLower(*session)
		target, filter, arg = "session:"+id, `h.session_id = $1::uuid`, id
	default:
		target, filter, arg = "all", `$1::text IS NULL`, nil
	}
	ctx := r.Context()
	told := []toldMessage{}
	var sent []recipient
	err = pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, sendLock); err != nil {
			return err
		}
		if machine != nil {
			var known bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_machines WHERE id = $1)`,
				*machine).Scan(&known); err != nil {
				return err
			}
			if !known {
				return httpx.WithReason(http.StatusNotFound, "no fleet machine has that id", "unknown-machine")
			}
		}
		if session != nil {
			var known bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_session_hosts WHERE session_id = $1::uuid)`,
				arg).Scan(&known); err != nil {
				return err
			}
			if !known {
				return httpx.WithReason(http.StatusNotFound, "no fleet session has that id", "unknown-session")
			}
		}
		var retryAt time.Time
		var wait float64
		err := tx.QueryRow(ctx, `SELECT told_at + $2::interval, extract(epoch FROM told_at + $2::interval - now())
			FROM fleet_continue_limits WHERE target = $1 AND told_at + $2::interval > now()`,
			target, fmt.Sprintf("%d seconds", int(continueTargetEvery.Seconds()))).Scan(&retryAt, &wait)
		if err == nil {
			p := httpx.WithReason(http.StatusTooManyRequests,
				"this target was continued less than a minute ago", "continue-too-soon")
			p.Extensions = append(p.Extensions, httpx.Field{Key: "retry_at", Value: retryAt.UTC().Format(time.RFC3339Nano)})
			p.Headers = map[string]string{"Retry-After": strconv.Itoa(max(1, int(wait+0.999)))}
			return p
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		// A live row is a running session; its fleet agent is its fleet chat inbox.
		rows, err := tx.Query(ctx, `SELECT DISTINCT a.session_id::text FROM fleet_agents a
			JOIN fleet_session_hosts h ON h.session_id = a.session_id AND h.live
			WHERE `+filter+` ORDER BY 1`, arg)
		if err != nil {
			return err
		}
		sessions, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		for _, s := range sessions {
			m, rc, err := tellFromRotator(ctx, tx, s, PersonContinueText)
			if err != nil {
				return err
			}
			told = append(told, m)
			sent = append(sent, rc)
		}
		// Only a continue that told a session holds the target for a minute.
		if len(told) > 0 {
			if _, err := tx.Exec(ctx, `INSERT INTO fleet_continue_limits (target, told_at) VALUES ($1, now())
				ON CONFLICT (target) DO UPDATE SET told_at = now()`, target); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
			principal_label, outcome, detail, started_at, finished_at)
			VALUES ('credential', 'fleet.continue-person', 'http', 'service', $1, 'fleet chat server', 'ok', $2, now(), now())`,
			Caller, fmt.Sprintf("target %s: %d session(s) told", shortTarget(target), len(told)))
		return err
	})
	if err != nil {
		return nil, err
	}
	for i, rc := range sent {
		f.announce(r, told[i].Seq, []recipient{rc}, "")
	}
	return map[string]any{"told": told}, nil
}

// shortTarget is target as an audit row names it: a machine id cut to 12 characters, as the
// machine's continue names it.
func shortTarget(target string) string {
	if id, ok := strings.CutPrefix(target, "machine:"); ok && len(id) > 12 {
		return "machine:" + id[:12]
	}
	return target
}
