package fleet

// The assistant's start of a session on a fleet machine (#9454). The agent service is no person, so
// it reaches none of TmuxPublic's routes. It asks here, core holds the ask as a pending action
// (ai_approvals, as a device's nfc.write), and the command is queued only once a person approved
// that very ask in the UI. The command then acts for the person who approved it: the settings, the
// owner rule and the known directories are checked for them, as for a spawn from the Fleet page.
// None of it works unless auth.PersonAlsoSetting names auth.AlsoDelegated, the owner's word that the
// assistant may do a person's fleet actions.
//
// One id names the approval, the command and the start, so a confirm sent again answers the same
// command and queues no second one. The prompt is in the approval's summary only while the approval
// can still be used: the person must read all of it. An audit row keeps its length and SHA-256.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/approvals"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// AssistantCaller is the agent service, which asks for a start and searches for its principals.
	AssistantCaller = "agent"
	// startTTL is how long a person has to approve a start.
	startTTL = 10 * time.Minute
	// startsWaitingMax bounds the starts that wait for a person, over every asker.
	startsWaitingMax = 20
	// machineOnlineFor is how lately a machine must have reported to take a start: fleetchat's
	// StaleAfter. A command waits only commandMaxAge for its fleetd.
	machineOnlineFor = 10 * time.Minute
	askerMax         = 1000
)

var machineOnlineAge = fmt.Sprintf("%d seconds", int(machineOnlineFor.Seconds()))

type assistantStarts struct {
	Pool *pgxpool.Pool
	Keys *seal.Keys
}

// AssistantStartRoutes are the assistant's routes, under /api/v1/internal/crud/agent:
//
//	GET  /fleet/machines
//	POST /fleet/session-starts               {machine_id, dir, prompt?, asked_by: {kind, id, label}}
//	GET  /fleet/session-starts/{id}?asked_by_kind=&asked_by_id=
//	POST /fleet/session-starts/{id}/confirm  {machine_id, dir, prompt?, asked_by}
func AssistantStartRoutes(pool *pgxpool.Pool, keys *seal.Keys) []crud.Route {
	s := &assistantStarts{Pool: pool, Keys: keys}
	return []crud.Route{
		{Method: "GET", Path: "/fleet/machines", Handle: s.machines},
		{Method: "POST", Path: "/fleet/session-starts", Handle: s.ask, MaxBody: sendBodyMax + pathMax},
		{Method: "GET", Path: "/fleet/session-starts/{id}", Handle: s.get},
		{Method: "POST", Path: "/fleet/session-starts/{id}/confirm", Handle: s.confirm, MaxBody: sendBodyMax + pathMax},
	}
}

type rowQuerier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// assistantMay is nil while auth.PersonAlsoSetting names auth.AlsoDelegated, and answers its entries.
func assistantMay(ctx context.Context, q rowQuerier) ([]string, error) {
	also, err := auth.ReadPersonAlso(ctx, q)
	if err != nil {
		return nil, err
	}
	if !slices.Contains(also, auth.AlsoDelegated) {
		return nil, httpx.WithReason(http.StatusForbidden, "the setting "+auth.PersonAlsoSetting+" does not name `"+
			auth.AlsoDelegated+"`, so the assistant may not act on the fleet for a person; a start also needs the setting "+
			TmuxSpawnSetting, "assistant-not-allowed")
	}
	return also, nil
}

type assistantMachine struct {
	MachineID string    `json:"machine_id"`
	Hostname  string    `json:"hostname"`
	OS        string    `json:"os"`
	LastSeen  crud.Time `json:"last_seen"`
	Live      bool      `json:"live"`
	Dirs      []string  `json:"dirs"`
}

// machines lists the machines, whether each reported lately, and the directories a start may use
// on it. spawn is whether TmuxSpawnSetting is on.
func (s *assistantStarts) machines(r *http.Request, _ crud.Params) (any, error) {
	ctx := r.Context()
	if _, err := assistantMay(ctx, s.Pool); err != nil {
		return nil, err
	}
	on, err := SettingOn(ctx, s.Pool, TmuxSpawnSetting)
	if err != nil {
		return nil, err
	}
	all, err := knownDirsOf(ctx, s.Pool, "")
	if err != nil {
		return nil, err
	}
	list, err := queryAll(ctx, s.Pool, func(row pgx.CollectableRow) (assistantMachine, error) {
		var m assistantMachine
		var seen time.Time
		err := row.Scan(&m.MachineID, &m.Hostname, &m.OS, &seen, &m.Live)
		m.LastSeen, m.Dirs = crud.Time(seen), dirsOf(all, m.MachineID)
		return m, err
	}, `SELECT id, hostname, os, last_seen, last_seen >= now() - $1::interval FROM fleet_machines
		ORDER BY hostname, id`, machineOnlineAge)
	if err != nil {
		return nil, err
	}
	if list == nil {
		list = []assistantMachine{}
	}
	return map[string]any{"spawn": on, "machines": list}, nil
}

// startAsk is what a start runs, and who asked for it (the agent's principal).
type startAsk struct {
	machine, dir                 string
	prompt                       *string
	askerKind, askerID, askerTag string
}

func readStart(r *http.Request) (startAsk, error) {
	var a startAsk
	b, err := crud.ReadBody(r, "machine_id", "dir", "prompt", "asked_by")
	if err != nil {
		return a, err
	}
	a.machine = b.Match("machine_id", 64, 64, machinePattern)
	a.dir = b.Match("dir", 1, pathMax, absolutePattern)
	a.prompt = b.OptText("prompt", 1, sendTextMax, nil)
	if by := b.Need("asked_by", "kind", "id", "label"); by != nil {
		a.askerKind, a.askerID, a.askerTag = by.Text("kind", 1, askerMax), by.Text("id", 1, askerMax), by.Text("label", 1, askerMax)
		by.Done()
	}
	if err := b.Err(); err != nil {
		return a, err
	}
	if a.prompt != nil {
		if problem := SendTextProblem(*a.prompt); problem != "" {
			return a, httpx.Invalid(httpx.Issue{Loc: []string{"body", "prompt"}, Msg: "Value error, " + problem})
		}
		if c := unseen(*a.prompt); c != 0 {
			return a, httpx.Invalid(httpx.Issue{Loc: []string{"body", "prompt"},
				Msg: fmt.Sprintf("Value error, the prompt holds %U, which its approver cannot see", c)})
		}
	}
	return a, nil
}

// unseen is text's first character that a page shows as nothing or that reorders the text around it,
// or 0: with one, what Claude Code reads is not what the approver read. Emoji keep the two they are
// written with: one variation selector 16 after a symbol, and a joiner between two symbols.
func unseen(text string) rune {
	const selector, joiner = '\uFE0F', '\u200D'
	symbol := func(c rune) bool { return unicode.In(c, unicode.So, unicode.Sk) }
	runes := []rune(text)
	for i, c := range runes {
		if !unicode.In(c, unicode.Cf, unicode.Zl, unicode.Zp, unicode.Co, unicode.Variation_Selector,
			unicode.Other_Default_Ignorable_Code_Point) {
			continue
		}
		after := i > 0 && symbol(runes[i-1])
		switch {
		case c == selector && after:
		case c == joiner && i+1 < len(runes) && symbol(runes[i+1]) &&
			(after || i > 1 && runes[i-1] == selector && symbol(runes[i-2])):
		default:
			return c
		}
	}
	return 0
}

// hash is the approval's HMAC of what the start runs.
func (a startAsk) hash(kek *seal.KEK) (string, error) {
	raw, err := json.Marshal(map[string]any{"machine_id": a.machine, "dir": a.dir, "prompt": a.prompt})
	if err != nil {
		return "", err
	}
	return seal.InputHash(seal.InputHashKey(kek), approvals.FleetStartTool, string(raw))
}

func (s *assistantStarts) same(a startAsk, approved string) bool {
	for _, kek := range []*seal.KEK{s.Keys.Current, s.Keys.Previous} {
		if kek == nil {
			continue
		}
		if got, err := a.hash(kek); err == nil && got == approved {
			return true
		}
	}
	return false
}

// shown is all a person approves: the machine, the directory and the whole prompt.
func (a startAsk) shown(hostname string) string {
	head := fmt.Sprintf("Start Claude Code on %s in %s", hostname, a.dir)
	if a.prompt == nil {
		return head + ", with no prompt"
	}
	length, digest := textFacts(*a.prompt)
	return fmt.Sprintf("%s, with a prompt of %d characters (sha256 %s)", head, length, digest) +
		approvals.FleetStartPrompt + *a.prompt
}

// online is the machine's hostname, or a refusal when it is unknown or has not reported lately.
func online(ctx context.Context, q rowQuerier, machine string) (string, error) {
	var name string
	var live bool
	err := q.QueryRow(ctx, `SELECT hostname, last_seen >= now() - $2::interval FROM fleet_machines WHERE id = $1`,
		machine, machineOnlineAge).Scan(&name, &live)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", unknownMachine()
	}
	if err != nil {
		return "", err
	}
	if !live {
		return "", httpx.WithReason(http.StatusConflict, name+" has not reported lately: it may be off, or its fleetd stopped",
			"machine-offline")
	}
	return name, nil
}

// ask records a start as a pending action and queues nothing.
func (s *assistantStarts) ask(r *http.Request, _ crud.Params) (any, error) {
	a, err := readStart(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	hash, err := a.hash(s.Keys.Current)
	if err != nil {
		return nil, err
	}
	var id string
	var expires time.Time
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := assistantMay(ctx, tx); err != nil {
			return err
		}
		on, err := SettingOn(ctx, tx, TmuxSpawnSetting)
		if err != nil {
			return err
		}
		if !on {
			return settingOff(TmuxSpawnSetting)
		}
		hostname, err := online(ctx, tx, a.machine)
		if err != nil {
			return err
		}
		if err := knownDir(ctx, tx, a.machine, a.dir); err != nil {
			return err
		}
		// Two asks at once count one after the other.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('scadbuddy:fleet_session_starts', 0))`); err != nil {
			return err
		}
		var waiting int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM ai_approvals WHERE tool = $1 AND decision IS NULL
			AND expires_at > now()`, approvals.FleetStartTool).Scan(&waiting); err != nil {
			return err
		}
		if waiting >= startsWaitingMax {
			return httpx.WithReason(http.StatusConflict,
				fmt.Sprintf("%d starts already wait for a person's approval", waiting), "too-many-starts")
		}
		return tx.QueryRow(ctx, `INSERT INTO ai_approvals (id, session_id, turn_id, tool_use_id, tool, input_summary,
			input_hash, tier, requested_by_kind, requested_by_id, requested_by_label, created_at, expires_at)
			VALUES (gen_random_uuid(), NULL, NULL, $1 || ':' || gen_random_uuid()::text, $1, $2, $3, 'outward', $4, $5, $6,
			now(), now() + make_interval(secs => $7)) RETURNING id::text, expires_at`,
			approvals.FleetStartTool, a.shown(hostname), hash, a.askerKind, a.askerID, a.askerTag, startTTL.Seconds()).
			Scan(&id, &expires)
	})
	if err != nil {
		return nil, err
	}
	at := crud.Time(expires)
	return startView{StartID: id, State: "pending_approval", ExpiresAt: &at}, nil
}

// startView is where a start stands. State is pending_approval, approved (not confirmed yet),
// denied, expired, cancelled or revoked before its command is queued, and the command's state
// after, under Command. SessionID is the new session's, once its machine reported it.
type startView struct {
	StartID   string     `json:"start_id"`
	State     string     `json:"state"`
	ExpiresAt *crud.Time `json:"expires_at"`
	Command   *command   `json:"command"`
	SessionID *string    `json:"session_id"`
}

func unknownStart() error {
	return httpx.WithReason(http.StatusNotFound, "you asked for no start of that id", "unknown-start")
}

// startRow is a start's approval, as its asker reads it.
type startRow struct {
	state            string
	hash             string
	deciderKind, who *string
	expires          time.Time
}

func loadStart(ctx context.Context, q rowQuerier, id, kind, asker, lock string) (startRow, error) {
	var a startRow
	err := q.QueryRow(ctx, `SELECT CASE WHEN decision IS NULL AND expires_at <= now() THEN 'expired'
			WHEN decision IS NULL THEN 'pending_approval' WHEN decision <> 'approved' THEN decision
			WHEN consumed_at IS NOT NULL THEN 'used' WHEN revoked_at IS NOT NULL THEN 'revoked'
			WHEN usable_until <= now() THEN 'expired' ELSE 'approved' END,
			input_hash, decided_by_kind, decided_by_id, coalesce(usable_until, expires_at)
		FROM ai_approvals WHERE id = $1::uuid AND tool = $2 AND session_id IS NULL
			AND requested_by_kind = $3 AND requested_by_id = $4`+lock, id, approvals.FleetStartTool, kind, asker).
		Scan(&a.state, &a.hash, &a.deciderKind, &a.who, &a.expires)
	if errors.Is(err, pgx.ErrNoRows) {
		return a, unknownStart()
	}
	return a, err
}

func (a startRow) view(ctx context.Context, q rowQuerier, id string) (startView, error) {
	at := crud.Time(a.expires)
	v := startView{StartID: id, State: a.state, ExpiresAt: &at}
	c, err := scanCommand(q.QueryRow(ctx, `SELECT `+commandSelect+` FROM fleet_machine_commands c
		WHERE c.id = $1::uuid AND c.kind = 'spawn'`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return v, nil
	}
	if err != nil {
		return v, err
	}
	v.State, v.Command, v.ExpiresAt = c.State, &c, nil
	if c.CopySessionID != nil {
		var seen bool
		if err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_session_hosts
			WHERE session_id = $1::uuid AND machine_id = $2)`, *c.CopySessionID, c.MachineID).Scan(&seen); err != nil {
			return v, err
		}
		if seen {
			v.SessionID = c.CopySessionID
		}
	}
	return v, nil
}

func (s *assistantStarts) get(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	kind, err := crud.QueryText(r, "asked_by_kind", askerMax)
	if err != nil {
		return nil, err
	}
	asker, err := crud.QueryText(r, "asked_by_id", askerMax)
	if err != nil {
		return nil, err
	}
	a, err := loadStart(r.Context(), s.Pool, id, kind, asker, "")
	if err != nil {
		return nil, err
	}
	return a.view(r.Context(), s.Pool, id)
}

// approver is the principal a start acts for: the person who approved it in the UI. A browser that is
// not signed in is auth.PersonAnonymousAsSetting's principal while auth.PersonAlsoSetting names
// auth.AlsoAnonymous, as on the Fleet page. Another agent's approval grant is no person.
func (a startRow) approver(ctx context.Context, q rowQuerier, also []string) (string, error) {
	if a.deciderKind == nil || a.who == nil || *a.deciderKind != "browser" {
		return "", httpx.WithReason(http.StatusForbidden, "a start needs a person's approval in the ScadBuddy UI, not another agent's",
			"approval-not-a-person")
	}
	if strings.HasPrefix(*a.who, "user:") {
		return *a.who, nil
	}
	if slices.Contains(also, auth.AlsoAnonymous) {
		as, err := auth.ReadAnonymousAs(ctx, q)
		if err != nil || as != "" {
			return as, err
		}
	}
	return "", httpx.WithReason(http.StatusForbidden, "whoever approved the start was not signed in: sign in and approve it again, or let the setting "+
		auth.PersonAlsoSetting+" name `"+auth.AlsoAnonymous+"`", "approver-signed-out")
}

// confirm queues an approved start's command, once. A refusal after the approval (a setting off, the
// machine offline) leaves the approval as it is, to confirm again while it lasts.
func (s *assistantStarts) confirm(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	a, err := readStart(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out startView
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		row, err := loadStart(ctx, tx, id, a.askerKind, a.askerID, " FOR UPDATE")
		if err != nil {
			return err
		}
		if !s.same(a, row.hash) {
			return httpx.WithReason(http.StatusConflict, "that is not the machine, directory and prompt that was asked for", "approval-mismatch")
		}
		switch row.state {
		case "approved":
		case "used":
			out, err = row.view(ctx, tx, id)
			return err
		case "pending_approval":
			return httpx.WithReason(http.StatusConflict, "no person has approved the start yet", "approval-pending")
		default:
			return httpx.WithReason(http.StatusConflict, "the start was not approved: "+row.state, "approval-"+row.state)
		}
		also, err := assistantMay(ctx, tx)
		if err != nil {
			return err
		}
		principal, err := row.approver(ctx, tx, also)
		if err != nil {
			return err
		}
		if err := mayCommand(ctx, tx, a.machine, principal, TmuxSpawnSetting); err != nil {
			return err
		}
		if _, err := online(ctx, tx, a.machine); err != nil {
			return err
		}
		if _, err := enqueueSpawn(ctx, tx, spawnAsk{id: &id, machine: a.machine, dir: a.dir, prompt: a.prompt,
			principal: principal, label: "the assistant (" + a.askerTag + "), approved by " + principal}); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE ai_approvals SET consumed_at = now(), input_summary = split_part(input_summary, $2, 1)
			WHERE id = $1::uuid`, id, approvals.FleetStartPrompt); err != nil {
			return err
		}
		out, err = row.view(ctx, tx, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// clearStartPrompts takes the prompt out of the summary of each start that no one can approve or
// confirm any more. It answers how many it changed.
func clearStartPrompts(ctx context.Context, q execer) (int64, error) {
	tag, err := q.Exec(ctx, `UPDATE ai_approvals SET input_summary = split_part(input_summary, $2, 1)
		WHERE tool = $1 AND strpos(input_summary, $2) > 0
			AND (decision <> 'approved' OR revoked_at IS NOT NULL OR coalesce(usable_until, expires_at) <= now())`,
		approvals.FleetStartTool, approvals.FleetStartPrompt)
	return tag.RowsAffected(), err
}
