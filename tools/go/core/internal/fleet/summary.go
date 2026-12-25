package fleet

// A session's summary (#8613): one or two sentences of what the session works on. The session
// sets it through fleet chat (caller fleet, keyed by its own session id), and the person who
// owns the session edits or clears it. fleetd's routes never write it. It is one text per
// session id, a column of fleet_session_owners.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// SummaryMax is the most characters a summary holds, after it is trimmed
	// (fleet_session_owners' CHECK).
	SummaryMax = 500
	// summaryRawMax bounds the text as sent, before the trim.
	summaryRawMax  = 4 * SummaryMax
	summaryBodyMax = 16 << 10
)

// summaryProblem is why text is no summary, "" when it is one: a control character other than
// a newline (C0, DEL or C1), or more than SummaryMax characters.
func summaryProblem(text string) string {
	for _, c := range text {
		if (c < 0x20 && c != '\n') || (c >= 0x7f && c <= 0x9f) {
			return "a summary is plain text: no control character but a newline"
		}
	}
	if n := len([]rune(text)); n > SummaryMax {
		return fmt.Sprintf("a summary is at most %d characters", SummaryMax)
	}
	return ""
}

// readSummary reads the body {text}: the text trimmed, nil when it is empty (a clear).
func readSummary(r *http.Request) (*string, error) {
	b, err := crud.ReadBody(r, "text")
	if err != nil {
		return nil, err
	}
	text := strings.TrimSpace(b.Text("text", 0, summaryRawMax))
	if err := b.Err(); err != nil {
		return nil, err
	}
	if problem := summaryProblem(text); problem != "" {
		b.Fail([]string{"text"}, problem)
		return nil, b.Err()
	}
	if text == "" {
		return nil, nil
	}
	return &text, nil
}

// summaryAnswer is a write's answer.
type summaryAnswer struct {
	SessionID        string     `json:"session_id"`
	Summary          *string    `json:"summary"`
	SummaryUpdatedAt *crud.Time `json:"summary_updated_at"`
}

// who names an audit row's principal.
type who struct{ kind, id, label string }

// setSummary writes the session's summary (nil clears it), with its audit row, in one
// transaction. A principal other than "" must own the session. A session the registry has no
// owner row for, or one of another principal, is 404 unknown-session.
func setSummary(ctx context.Context, pool *pgxpool.Pool, session, principal string, text *string, by who) (summaryAnswer, error) {
	out := summaryAnswer{SessionID: session}
	err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		var at *time.Time
		err := tx.QueryRow(ctx, `UPDATE fleet_session_owners SET summary = $2, summary_updated_at = now()
			WHERE session_id = $1 AND ($3 = '' OR principal = $3)
			RETURNING summary, summary_updated_at`, session, text, principal).Scan(&out.Summary, &at)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusNotFound, "no fleet session of yours has that id", "unknown-session")
		}
		if err != nil {
			return err
		}
		out.SummaryUpdatedAt = crud.TimeOf(at)
		detail := "session " + session + ": summary cleared"
		if text != nil {
			detail = fmt.Sprintf("session %s: summary set (%d characters)", session, len([]rune(*text)))
		}
		_, err = tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
			principal_label, outcome, detail, started_at, finished_at)
			VALUES ('credential', 'fleet.summary', 'http', $1, $2, $3, 'ok', $4, now(), now())`,
			by.kind, by.id, by.label, detail)
		return err
	})
	return out, err
}

// SummaryRoutes are caller fleet's summary write, under /api/v1/internal/crud/fleet: the fleet
// chat server's fleet_set_summary, for the session that calls it. {text}; an empty text clears.
func SummaryRoutes(pool *pgxpool.Pool) []crud.Route {
	return []crud.Route{{Method: "PUT", Path: "/sessions/{session_id}/summary", MaxBody: summaryBodyMax,
		Handle: func(r *http.Request, p crud.Params) (any, error) {
			session, err := p.UUID("session_id")
			if err != nil {
				return nil, err
			}
			text, err := readSummary(r)
			if err != nil {
				return nil, err
			}
			return setSummary(r.Context(), pool, session, "", text, who{"service", Caller, "fleet chat server"})
		}}}
}

// SummaryPublic is the person's edit of a session's summary (class person): PUT
// /api/v1/fleet/sessions/{session_id}/summary {text}, only for a session the person owns
// (fleet_session_owners), in any SCADBUDDY_AUTH_MODE. An empty text clears it.
func SummaryPublic(pool *pgxpool.Pool) []auth.Public {
	const path = "/api/v1/fleet/sessions/{session_id}/summary"
	return []auth.Public{{Pattern: "PUT " + path, Handler: crud.Serve(summaryHandler(pool), summaryBodyMax),
		Route: auth.Route{Class: "person", Template: path}}}
}

// summaryHandler handles SummaryPublic's route.
func summaryHandler(pool *pgxpool.Pool) func(*http.Request) (any, error) {
	return func(r *http.Request) (any, error) {
		principal, err := person(r.Context())
		if err != nil {
			return nil, err
		}
		session, err := crud.Params{"session_id": r.PathValue("session_id")}.UUID("session_id")
		if err != nil {
			return nil, err
		}
		text, err := readSummary(r)
		if err != nil {
			return nil, err
		}
		label := "signed-in person"
		if c := auth.CallerOf(r.Context()); c.Via != "" {
			label = auth.PersonLabel(c)
		}
		return setSummary(r.Context(), pool, session, principal, text, who{"person", principal, label})
	}
}
