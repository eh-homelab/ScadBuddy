// Package approvals is the agent's classic approvals: backend/scadbuddy/agent_data/
// approvals.py and api/crud_agent_approvals.py, statement for statement (area approvals).
package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/audit"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/gate"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/pending"
)

const (
	expiryMinS  = 10
	expiryMaxS  = 86_400
	listMax     = 500
	prepareLock = "scadbuddy:ai_approvals:mcp_prepare"
	triedMax    = 5000
	evictMax    = 1000
)

// FleetTools is how the tools of the assistant's fleet actions start (fleet AssistantActions, #9454,
// #11773), and FleetText what an action's summary holds between what it does, which has no empty line,
// and the heading of its text.
const (
	FleetTools = "fleet_"
	FleetText  = "\n\n"
)

// auditSummary is a row's summary as its audit row keeps it: with no fleet action's text, whose
// length and SHA-256 the text before it names.
func auditSummary(tool, summary string) string {
	if strings.HasPrefix(tool, FleetTools) {
		summary, _, _ = strings.Cut(summary, FleetText)
	}
	return audit.Cap(summary, 1000)
}

var decisions = []string{"approved", "denied", "expired", "cancelled"}

const columns = `id::text AS id, session_id::text AS session_id, turn_id::text AS turn_id,
 tool_use_id, tool, input_summary, input_hash, tier, requested_by_kind, requested_by_id,
 requested_by_label, requested_tiers, created_at, expires_at, decision, decided_by_kind,
 decided_by_id, decided_by_label, decided_at, reason, usable_until,
 resume_turn_id::text AS resume_turn_id, consumed_at, revoked_at, traceparent,
 decision_traceparent, (decision IS NULL AND expires_at <= now()) AS due`

const usable = `decision = 'approved' AND consumed_at IS NULL AND revoked_at IS NULL
 AND usable_until > now()`

// Row is an ai_approvals row as columns reads it.
type Row struct {
	ID                  string      `json:"id"`
	SessionID           *string     `json:"session_id"`
	TurnID              *string     `json:"turn_id"`
	ToolUseID           string      `json:"tool_use_id"`
	Tool                string      `json:"tool"`
	InputSummary        string      `json:"input_summary"`
	InputHash           string      `json:"input_hash"`
	Tier                string      `json:"tier"`
	RequestedByKind     string      `json:"requested_by_kind"`
	RequestedByID       string      `json:"requested_by_id"`
	RequestedByLabel    string      `json:"requested_by_label"`
	RequestedTiers      []string    `json:"requested_tiers"`
	CreatedAt           jsonv.Time  `json:"created_at"`
	ExpiresAt           jsonv.Time  `json:"expires_at"`
	Decision            *string     `json:"decision"`
	DecidedByKind       *string     `json:"decided_by_kind"`
	DecidedByID         *string     `json:"decided_by_id"`
	DecidedByLabel      *string     `json:"decided_by_label"`
	DecidedAt           *jsonv.Time `json:"decided_at"`
	Reason              *string     `json:"reason"`
	UsableUntil         *jsonv.Time `json:"usable_until"`
	ResumeTurnID        *string     `json:"resume_turn_id"`
	ConsumedAt          *jsonv.Time `json:"consumed_at"`
	RevokedAt           *jsonv.Time `json:"revoked_at"`
	Traceparent         *string     `json:"traceparent"`
	DecisionTraceparent *string     `json:"decision_traceparent"`
	Due                 bool        `json:"due"`
}

// Approvals is the area's routes.
type Approvals struct{ Pool *pgxpool.Pool }

// Routes are the area's routes.
func (a *Approvals) Routes() []crud.Route {
	return []crud.Route{
		{Method: "GET", Path: "/approvals/row", Handle: a.row},
		{Method: "POST", Path: "/approvals/prepared", Handle: a.prepared},
		{Method: "POST", Path: "/approvals/list", Handle: a.list},
		{Method: "POST", Path: "/approvals/due", Handle: a.due},
		{Method: "POST", Path: "/approvals/create", Handle: a.create},
		{Method: "POST", Path: "/approvals/create-prepared", Handle: a.createPrepared},
		{Method: "POST", Path: "/approvals/settle", Handle: a.settle},
		{Method: "POST", Path: "/approvals/consume", Handle: a.consume},
		{Method: "POST", Path: "/approvals/release", Handle: a.release},
	}
}

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func rows(ctx context.Context, q querier, sql string, args ...any) ([]Row, error) {
	found, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(found, pgx.RowToStructByPos[Row])
	if out == nil {
		out = []Row{}
	}
	return out, err
}

// one is the first row of sql, nil for none.
func one(ctx context.Context, q querier, sql string, args ...any) (*Row, error) {
	found, err := rows(ctx, q, sql, args...)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return &found[0], nil
}

type oneAnswer struct {
	Approval *Row `json:"approval"`
}

type rowsAnswer struct {
	Approvals []Row `json:"approvals"`
}

func (a *Approvals) row(r *http.Request, _ crud.Params) (any, error) {
	id, err := crud.QueryText(r, "id", gate.NameMax)
	if err != nil {
		return nil, err
	}
	if !audit.IsUUID(id) {
		return oneAnswer{}, nil
	}
	found, err := one(r.Context(), a.Pool, `SELECT `+columns+` FROM ai_approvals WHERE id = $1::text::uuid`, id)
	if err != nil {
		return nil, err
	}
	return oneAnswer{found}, nil
}

// who is a body of {kind, id}.
func who(r *http.Request) (string, string, error) {
	b, err := crud.ReadBody(r, "kind", "id")
	if err != nil {
		return "", "", err
	}
	kind, id := b.Text("kind", 0, gate.NameMax), b.Text("id", 0, gate.NameMax)
	return kind, id, b.Err()
}

func (a *Approvals) prepared(r *http.Request, _ crud.Params) (any, error) {
	kind, id, err := who(r)
	if err != nil {
		return nil, err
	}
	found, err := rows(r.Context(), a.Pool, `SELECT `+columns+` FROM ai_approvals
		WHERE session_id IS NULL AND requested_by_kind = $1 AND requested_by_id = $2
		AND decision IS NULL AND expires_at > now() ORDER BY created_at, id LIMIT $3`,
		kind, id, listMax)
	if err != nil {
		return nil, err
	}
	return rowsAnswer{found}, nil
}

// list is a session's approvals (pending only with pending), or with none every pending MCP
// prepare. A pending approval is undecided and before its expiry: due answers the rest. A
// session's row is no one's to decide here (#7323), so none takes a place under the cap.
func (a *Approvals) list(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "session_id", "pending")
	if err != nil {
		return nil, err
	}
	sid := b.OptText("session_id", 0, gate.NameMax, nil)
	onlyPending := b.Bool("pending", false)
	if err := b.Err(); err != nil {
		return nil, err
	}
	var found []Row
	switch {
	case sid == nil:
		found, err = rows(r.Context(), a.Pool, `SELECT `+columns+` FROM ai_approvals
			WHERE decision IS NULL AND expires_at > now() AND session_id IS NULL
			ORDER BY created_at, id LIMIT $1`, listMax)
	case !audit.IsUUID(*sid):
		found = []Row{}
	default:
		only := ""
		if onlyPending {
			only = " AND decision IS NULL AND expires_at > now()"
		}
		found, err = rows(r.Context(), a.Pool, `SELECT `+columns+` FROM ai_approvals
			WHERE session_id = $1::text::uuid`+only+` ORDER BY created_at, id LIMIT $2`, *sid, listMax)
	}
	if err != nil {
		return nil, err
	}
	return rowsAnswer{found}, nil
}

func (a *Approvals) due(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "tried", "limit")
	if err != nil {
		return nil, err
	}
	tried := b.TextItems("tried", present(b, "tried", triedMax), 0, gate.NameMax)
	limit := b.IntRange("limit", 1, listMax)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ids := []string{}
	for _, t := range tried {
		if audit.IsUUID(t) {
			ids = append(ids, t)
		}
	}
	found, err := a.Pool.Query(r.Context(), `SELECT id::text AS id FROM ai_approvals
		WHERE decision IS NULL AND expires_at <= now() AND NOT (id = ANY($1::text[]::uuid[]))
		ORDER BY expires_at LIMIT $2`, ids, limit)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(found, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	if out == nil {
		out = []string{}
	}
	return struct {
		IDs []string `json:"ids"`
	}{out}, nil
}

// newApproval is a pending approval's row; its summary and hash are the agent's.
type newApproval struct {
	id, toolUseID, tool, summary, hash, tier string
	sessionID, turnID, traceparent           *string
	by                                       jsonv.Object
	tiers                                    []string
	expiryS                                  int64
}

var newNames = []string{"id", "session_id", "turn_id", "tool_use_id", "tool", "input_summary",
	"input_hash", "tier", "requested_by", "requested_tiers", "expiry_s", "traceparent"}

func pattern(b *crud.Body, name string, s *string) {
	if s != nil {
		b.Pattern(name, *s, gate.SessionPattern)
	}
}

// readNew reads a New from b, whose issues are b's.
func readNew(b *crud.Body) *newApproval {
	n := &newApproval{}
	n.id = b.Text("id", 0, 1<<20)
	if b.Present("id") {
		b.Pattern("id", n.id, gate.SessionPattern)
	}
	n.sessionID = gate.Nullable(b, "session_id", 1<<20)
	pattern(b, "session_id", n.sessionID)
	n.turnID = gate.Nullable(b, "turn_id", 1<<20)
	pattern(b, "turn_id", n.turnID)
	n.toolUseID = b.Text("tool_use_id", 0, gate.NameMax)
	n.tool = b.Text("tool", 0, gate.NameMax)
	n.summary = b.Text("input_summary", 0, gate.TextMax)
	n.hash = b.Text("input_hash", 0, gate.NameMax)
	n.tier = b.Choice("tier", "read", "write", "outward")
	n.by = gate.Principal(b, "requested_by")
	if items := b.List("requested_tiers", true, 8); items != nil {
		n.tiers = b.TextItems("requested_tiers", items, 0, gate.NameMax)
	}
	n.expiryS = b.IntRange("expiry_s", math.MinInt64, math.MaxInt64)
	n.traceparent = b.OptText("traceparent", 1, pending.TraceparentMax, nil)
	return n
}

// present is the list name, empty when absent; a null one is an issue.
func present(b *crud.Body, name string, most int) []json.RawMessage {
	if !b.Present(name) {
		return nil
	}
	return b.List(name, false, most)
}

func ttl(seconds int64) int64 { return min(max(seconds, expiryMinS), expiryMaxS) }

func str(o jsonv.Object, key string) string {
	v, _ := o.Get(key)
	return gate.Str(v)
}

func insert(ctx context.Context, tx pgx.Tx, n *newApproval) (*Row, error) {
	made, err := one(ctx, tx, `INSERT INTO ai_approvals (id, session_id, turn_id, tool_use_id,
		tool, input_summary, input_hash, tier, requested_by_kind, requested_by_id,
		requested_by_label, requested_tiers, expires_at, traceparent)
		VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5, $6, $7, $8, $9, $10, $11,
		$12::text[], now() + ($13 * interval '1 second'), $14) RETURNING `+columns,
		n.id, n.sessionID, n.turnID, n.toolUseID, n.tool, n.summary, n.hash, n.tier,
		str(n.by, "kind"), str(n.by, "id"), str(n.by, "label"), n.tiers, ttl(n.expiryS),
		n.traceparent)
	if err == nil && made == nil {
		err = errors.New("approval vanished after insert")
	}
	return made, err
}

// entry is the agent's approvalEntry.
func entry(r *Row) jsonv.Object {
	m := gate.M
	return jsonv.Object{m("id", "approval:"+r.ID), m("kind", "approval"),
		m("session_id", *r.SessionID), m("tool", r.Tool), m("summary", r.InputSummary),
		m("input_hash", r.InputHash), m("prompt", ""),
		m("requested_by", jsonv.Object{m("kind", r.RequestedByKind), m("id", r.RequestedByID),
			m("label", r.RequestedByLabel)}),
		m("responders", []string{"browser", "grant"}),
		m("created_at", jsonv.ISO(r.CreatedAt.Time)), m("expires_at", jsonv.ISO(r.ExpiresAt.Time))}
}

type created struct {
	Approval *Row         `json:"approval"`
	Logged   gate.Batches `json:"logged"`
}

func (a *Approvals) create(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, newNames...)
	if err != nil {
		return nil, err
	}
	n := readNew(b)
	if err := b.Err(); err != nil {
		return nil, err
	}
	var out created
	err = pgx.BeginFunc(r.Context(), a.Pool, func(tx pgx.Tx) error {
		ctx := r.Context()
		made, err := insert(ctx, tx, n)
		if err != nil {
			return err
		}
		out.Approval = made
		if made.SessionID == nil {
			return nil
		}
		sid, m := *made.SessionID, gate.M
		return gate.Append(ctx, tx, &out.Logged, sid, []jsonv.Object{
			gate.Event(m("type", "approval.required"), m("sessionId", sid), m("id", made.ID),
				m("tool", n.toolUseID),
				m("summary", gate.Cap(n.tool+" "+n.summary, gate.ApprovalSummaryMax)),
				m("risk", "outward")),
			gate.Event(m("type", "input.requested"), m("sessionId", sid), m("entry", entry(made))),
		})
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (a *Approvals) createPrepared(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "approval", "per_principal", "total", "evict_reason",
		"evict_traceparents")
	if err != nil {
		return nil, err
	}
	var n *newApproval
	if nested := b.Need("approval", newNames...); nested != nil {
		n = readNew(&nested.Body)
		nested.Done()
	}
	per := b.IntRange("per_principal", 1, math.MaxInt64)
	total := b.IntRange("total", 1, math.MaxInt64)
	reason := b.Text("evict_reason", 0, gate.TextMax)
	traceparents := b.TextItems("evict_traceparents",
		present(b, "evict_traceparents", evictMax), 1, pending.TraceparentMax)
	if err := b.Err(); err != nil {
		return nil, err
	}
	out := struct {
		Approval *Row  `json:"approval"`
		Evicted  []Row `json:"evicted"`
	}{Evicted: []Row{}}
	err = pgx.BeginFunc(r.Context(), a.Pool, func(tx pgx.Tx) error {
		ctx := r.Context()
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, prepareLock); err != nil {
			return err
		}
		ownRows, err := tx.Query(ctx, `SELECT id::text AS id FROM ai_approvals
			WHERE session_id IS NULL AND requested_by_kind = $1 AND requested_by_id = $2
			AND decision IS NULL AND expires_at > now() AND NOT starts_with(tool, $3) ORDER BY created_at, id`,
			str(n.by, "kind"), str(n.by, "id"), FleetTools)
		if err != nil {
			return err
		}
		own, err := pgx.CollectRows(ownRows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		evict := own[:max(int64(len(own))-per+1, 0)]
		if len(evict) > 0 {
			cancelled, err := rows(ctx, tx, `UPDATE ai_approvals SET decision = 'cancelled',
				decided_at = now(), reason = $1 WHERE id = ANY($2::text[]::uuid[])
				AND decision IS NULL RETURNING `+columns, reason, evict)
			if err != nil {
				return err
			}
			for i := range cancelled {
				if i >= len(traceparents) {
					break
				}
				if _, err := tx.Exec(ctx, `UPDATE ai_approvals SET decision_traceparent = $1
					WHERE id = $2::text::uuid`, traceparents[i], cancelled[i].ID); err != nil {
					return err
				}
				cancelled[i].DecisionTraceparent = &traceparents[i]
			}
			out.Evicted = cancelled
		} else {
			var count int64
			if err := tx.QueryRow(ctx, `SELECT count(*)::int AS n FROM ai_approvals
				WHERE session_id IS NULL AND decision IS NULL AND expires_at > now() AND NOT starts_with(tool, $1)`,
				FleetTools).Scan(&count); err != nil {
				return err
			}
			if count >= total {
				return nil
			}
		}
		out.Approval, err = insert(ctx, tx, n)
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (a *Approvals) settle(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "id", "decision", "by", "reason", "expiry_s", "traceparent",
		"surface", "client_ip")
	if err != nil {
		return nil, err
	}
	id := b.Text("id", 0, gate.NameMax)
	decision := b.Choice("decision", decisions...)
	var by jsonv.Object
	if !b.Null("by") {
		by = gate.Principal(b, "by")
	}
	reason := b.OptText("reason", 0, gate.TextMax, nil)
	expiry := b.IntOr("expiry_s", 0, math.MinInt64, math.MaxInt64)
	traceparent := b.OptText("traceparent", 1, pending.TraceparentMax, nil)
	surface := b.OptChoice("surface", audit.Surfaces...)
	ip := b.OptText("client_ip", 0, 200, nil)
	if err := b.Err(); err != nil {
		return nil, err
	}
	if (decision == "approved" || decision == "denied") && by == nil {
		// A person's decision names who made it; only the system expires or cancels.
		return nil, &httpx.Problem{Status: http.StatusUnprocessableEntity,
			Detail: "an approval or a denial names who decided it"}
	}
	out := struct {
		Approval *Row         `json:"approval"`
		Logged   gate.Batches `json:"logged"`
	}{}
	if !audit.IsUUID(id) {
		return out, nil
	}
	var seconds int64
	if decision == "approved" {
		seconds = ttl(expiry)
	}
	var kind, who, label *string
	if by != nil {
		kind, who, label = audit.Ptr(str(by, "kind")), audit.Ptr(str(by, "id")), audit.Ptr(str(by, "label"))
	}
	err = pgx.BeginFunc(r.Context(), a.Pool, func(tx pgx.Tx) error {
		ctx := r.Context()
		settled, err := one(ctx, tx, `UPDATE ai_approvals SET decision = $2::text,
			decided_by_kind = $3, decided_by_id = $4, decided_by_label = $5, decided_at = now(),
			reason = $6, usable_until = CASE WHEN $2::text = 'approved'
			THEN now() + ($7 * interval '1 second') END, decision_traceparent = $8
			WHERE id = $1::text::uuid AND decision IS NULL
			AND ($2::text IN ('expired', 'cancelled') OR expires_at > now())
			RETURNING `+columns, id, decision, kind, who, label, reason, seconds, traceparent)
		if err != nil || settled == nil {
			return err
		}
		out.Approval = settled
		given := reason != nil && *reason != ""
		late := decision == "expired" || decision == "cancelled"
		if settled.SessionID != nil {
			sid, m := *settled.SessionID, gate.M
			resolved := gate.Event(m("type", "approval.resolved"), m("sessionId", sid), m("id", id),
				m("approved", decision == "approved"), m("decision", decision))
			if by != nil && !late {
				resolved = append(resolved, m("by", by))
			}
			if given && late {
				resolved = append(resolved, m("reason", *reason))
			}
			ended := gate.Event(m("type", "input.resolved"), m("sessionId", sid),
				m("id", "approval:"+id), m("kind", "approval"), m("outcome", decision))
			if given && late {
				ended = append(ended, m("reason", *reason))
			}
			if err := gate.Append(ctx, tx, &out.Logged, sid, []jsonv.Object{resolved, ended}); err != nil {
				return err
			}
		}
		actor, where := by, "system"
		if by == nil {
			actor = gate.System()
		} else {
			where = "http"
			if surface != nil {
				where = *surface
			}
		}
		result := "refused"
		switch decision {
		case "approved":
			result = "ok"
		case "denied":
			result = "denied"
		}
		detail := settled.Tool
		if given {
			detail += ": " + *reason
		}
		detail += " (requested by " + settled.RequestedByLabel + ")"
		return audit.Insert(ctx, tx, audit.Entry{
			Kind: "approval", Action: decision, Surface: where,
			ActorKind: audit.Cap(str(actor, "kind"), 50), ActorID: audit.Cap(str(actor, "id"), 200),
			ActorLabel: audit.Cap(str(actor, "label"), 200), Outcome: result, ClientIP: ip,
			SessionID: settled.SessionID, TurnID: settled.TurnID,
			ToolUseID: &settled.ToolUseID, Tier: &settled.Tier, InputHash: &settled.InputHash,
			InputSummary: audit.Ptr(auditSummary(settled.Tool, settled.InputSummary)),
			ApprovalID:   &settled.ID, Detail: audit.Ptr(audit.Cap(detail, 500)),
			StartedAt: settled.CreatedAt.Time, FinishedAt: settled.DecidedAt.Time,
		})
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (a *Approvals) consume(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "id", "by", "input_hash")
	if err != nil {
		return nil, err
	}
	id := b.Text("id", 0, gate.NameMax)
	var kind, who string
	if n := b.Need("by", "kind", "id"); n != nil {
		kind, who = n.Text("kind", 0, gate.NameMax), n.Text("id", 0, gate.NameMax)
		n.Done()
	}
	hash := b.Text("input_hash", 0, gate.NameMax)
	if err := b.Err(); err != nil {
		return nil, err
	}
	if !audit.IsUUID(id) {
		return oneAnswer{}, nil
	}
	var used *Row
	err = pgx.BeginFunc(r.Context(), a.Pool, func(tx pgx.Tx) error {
		used, err = one(r.Context(), tx, `UPDATE ai_approvals SET consumed_at = now()
			WHERE id = $1::text::uuid AND session_id IS NULL AND requested_by_kind = $2
			AND requested_by_id = $3 AND input_hash = $4 AND `+usable+` RETURNING `+columns,
			id, kind, who, hash)
		return err
	})
	if err != nil {
		return nil, err
	}
	return oneAnswer{used}, nil
}

// release gives back the one use consume made at used_at (#9994), when the action answered that
// it may still run: its asker's, for its input, while approved and not withdrawn. A later use is
// never given back. used_at is matched to the millisecond, as the agent reads it.
func (a *Approvals) release(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "id", "by", "input_hash", "used_at")
	if err != nil {
		return nil, err
	}
	id := b.Text("id", 0, gate.NameMax)
	var kind, who string
	if n := b.Need("by", "kind", "id"); n != nil {
		kind, who = n.Text("kind", 0, gate.NameMax), n.Text("id", 0, gate.NameMax)
		n.Done()
	}
	hash := b.Text("input_hash", 0, gate.NameMax)
	usedAt := b.Time("used_at")
	if err := b.Err(); err != nil {
		return nil, err
	}
	if !audit.IsUUID(id) {
		return oneAnswer{}, nil
	}
	var freed *Row
	err = pgx.BeginFunc(r.Context(), a.Pool, func(tx pgx.Tx) error {
		freed, err = one(r.Context(), tx, `UPDATE ai_approvals SET consumed_at = NULL
			WHERE id = $1::text::uuid AND session_id IS NULL AND requested_by_kind = $2
			AND requested_by_id = $3 AND input_hash = $4 AND decision = 'approved'
			AND revoked_at IS NULL
			AND date_trunc('milliseconds', consumed_at) = date_trunc('milliseconds', $5::timestamptz)
			RETURNING `+columns, id, kind, who, hash, usedAt)
		return err
	})
	if err != nil {
		return nil, err
	}
	return oneAnswer{freed}, nil
}
