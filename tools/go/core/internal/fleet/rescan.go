package fleet

// A machine's rescan (#9297): a person asks a machine's fleetd to look at its config dirs' logins
// again, with no restart. The request is a number on the machine's row (rescan_seq), not a
// message: fleetd reads the row on a short poll, runs the rescan, and sets rescan_done_seq to the
// seq it ran. A request while one is pending joins it.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// RescanAnySetting is the setting that lets every caller of the class "person" (auth.PassesPerson) ask any fleet
// machine for a rescan (#9297). No row, or any value but true, is off: then only the person whose
// token registered a machine asks it.
const RescanAnySetting = "fleet_rescan_any_machine"

// rescanBodyMax bounds fleetd's acknowledgement, {seq}.
const rescanBodyMax = 1 << 10

// rescan is where a machine's rescan stands.
type rescan struct {
	MachineID   string     `json:"machine_id"`
	Hostname    string     `json:"hostname"`
	Seq         int64      `json:"seq"`
	DoneSeq     int64      `json:"done_seq"`
	RequestedAt *crud.Time `json:"requested_at"`
	RanAt       *crud.Time `json:"ran_at"`
	Pending     bool       `json:"pending"`
	// Commands is how many of a person's tmux commands wait for the machine's fleetd (#9413,
	// tmux.go): only fleetd's read sets it, so its one poll also says when to list them.
	Commands int64 `json:"commands"`
	// Login is a person's say over the machine's login (#11537, #11538), which only fleetd's read
	// sets, so its one poll carries it too.
	Login *loginSay `json:"login,omitempty"`
	// RemoteFolders are the folders where fleetd keeps a Remote Control server (remote_folders.go), which only fleetd's read
	// sets. Left out before their table exists.
	RemoteFolders *[]wantedFolder `json:"remote_folders,omitempty"`
	// ReopenSessions is TmuxSpawnSetting: fleetd may open the machine's sessions again after a reboot
	// (#11817). `read`, fleetd's read, sets it.
	ReopenSessions *bool `json:"reopen_sessions,omitempty"`
}

// loginSay is a machine's lock, the logins a locked machine still rotates among (#11548), its last
// login choice's number, and the login of a choice that fleetd did not run yet
// (secrets/fleet_machine_login.go).
type loginSay struct {
	Locked bool     `json:"locked"`
	LockTo []string `json:"lock_to"`
	Seq    int64    `json:"seq"`
	Chosen *string  `json:"chosen"`
}

const rescanColumns = `m.id, m.hostname, m.rescan_seq, m.rescan_done_seq, m.rescan_requested_at, m.rescan_ran_at`

func scanRescan(row pgx.Row) (rescan, error) {
	var (
		s              rescan
		asked, ranTime *time.Time
	)
	err := row.Scan(&s.MachineID, &s.Hostname, &s.Seq, &s.DoneSeq, &asked, &ranTime)
	s.RequestedAt, s.RanAt, s.Pending = crud.TimeOf(asked), crud.TimeOf(ranTime), s.Seq > s.DoneSeq
	return s, err
}

func unknownMachine() error {
	return httpx.WithReason(http.StatusNotFound, "no fleet machine has that id", "unknown-machine")
}

// RescanRoutes are caller fleet-rotator's rescan routes, under /api/v1/internal/crud/fleet-rotator:
// fleetd's read of its machine's request and its acknowledgement. Each is bound to the caller's
// machine.
func RescanRoutes(pool *pgxpool.Pool) []crud.Route {
	s := &rescans{Pool: pool}
	return []crud.Route{
		{Method: "GET", Path: "/machines/{machine_id}/rescan", Handle: s.read},
		{Method: "POST", Path: "/machines/{machine_id}/rescan", Handle: s.ran, MaxBody: rescanBodyMax},
	}
}

// RescanPublic are a person's rescan routes (class person): the request, and the read of every
// machine's rescan for the Fleet page.
func RescanPublic(pool *pgxpool.Pool) []auth.Public {
	s := &rescans{Pool: pool}
	person := func(method, path string, handle func(*http.Request) (any, error)) auth.Public {
		return auth.Public{Pattern: method + " " + path, Handler: crud.Serve(handle, 0),
			Route: auth.Route{Class: "person", Template: path, PersonAlso: true}}
	}
	return []auth.Public{
		person("POST", "/api/v1/fleet/machines/{machine_id}/rescan", s.request),
		person("GET", "/api/v1/fleet/rescans", s.list),
	}
}

type rescans struct {
	Pool *pgxpool.Pool
}

// ownsUnlocked is nil when the request's fleet token owns machine id. It reads the
// row with no lock: fleetd polls it, and a read takes no transaction id.
func ownsUnlocked(ctx context.Context, pool *pgxpool.Pool, r *http.Request, id string) error {
	own, err := ownerOf(r)
	if err != nil {
		return err
	}
	var owned string
	err = pool.QueryRow(ctx, `SELECT token_id FROM fleet_machines WHERE id = $1`, id).Scan(&owned)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.WithReason(http.StatusNotFound, "no fleet machine has that id: register it first", "unknown-machine")
	}
	if err != nil {
		return err
	}
	if owned != own.token {
		return anotherToken()
	}
	return nil
}

// read answers fleetd its machine's rescan: {machine_id, hostname, seq, done_seq, requested_at,
// ran_at, pending, commands, login, remote_folders, reopen_sessions}. Its one write clears the text of every expired send
// (clearExpiredTexts), so fleetd's poll, and the Schedule of text_expiry.go, bound how long one stays.
func (s *rescans) read(r *http.Request, p crud.Params) (any, error) {
	id, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	if err := ownsUnlocked(r.Context(), s.Pool, r, id); err != nil {
		return nil, err
	}
	if err := clearExpiredTexts(r.Context(), s.Pool); err != nil {
		return nil, err
	}
	out, err := scanRescan(s.Pool.QueryRow(r.Context(), `SELECT `+rescanColumns+` FROM fleet_machines m WHERE m.id = $1`, id))
	if err != nil {
		return nil, err
	}
	err = s.Pool.QueryRow(r.Context(), `SELECT count(*) FROM fleet_machine_commands
		WHERE machine_id = $1 AND state = 'pending' AND requested_at >= now() - $2::interval`, id, commandAge).Scan(&out.Commands)
	if err != nil {
		return nil, err
	}
	out.Login = &loginSay{LockTo: []string{}}
	err = s.Pool.QueryRow(r.Context(), `SELECT locked, lock_to, choice_seq, CASE WHEN choice_seq > choice_done_seq THEN credential_id END
		FROM fleet_machine_logins WHERE machine_id = $1`, id).Scan(&out.Login.Locked, &out.Login.LockTo, &out.Login.Seq, &out.Login.Chosen)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	folders, err := wantedFolders(r.Context(), s.Pool, id)
	if err != nil {
		return nil, err
	}
	if folders != nil {
		out.RemoteFolders = &folders
	}
	reopen, err := SettingOn(r.Context(), s.Pool, TmuxSpawnSetting)
	if err != nil {
		return nil, err
	}
	out.ReopenSessions = &reopen
	return out, nil
}

// ran records that fleetd ran the rescan {seq}. It is idempotent: a seq already recorded changes
// nothing. A seq past the machine's last request is 409 unknown-rescan. A newer request than seq
// stays pending, and fleetd runs it next.
func (s *rescans) ran(r *http.Request, p crud.Params) (any, error) {
	id, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "seq")
	if err != nil {
		return nil, err
	}
	seq := b.IntRange("seq", 1, 1<<62)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out rescan
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := OwnMachine(ctx, tx, r, id); err != nil {
			return err
		}
		var err error
		out, err = scanRescan(tx.QueryRow(ctx, `UPDATE fleet_machines m SET rescan_done_seq = $2, rescan_ran_at = now()
			WHERE m.id = $1 AND $2 <= m.rescan_seq AND $2 > m.rescan_done_seq
			RETURNING `+rescanColumns, id, seq))
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		out, err = scanRescan(tx.QueryRow(ctx, `SELECT `+rescanColumns+` FROM fleet_machines m WHERE m.id = $1`, id))
		if err != nil {
			return err
		}
		if seq > out.Seq {
			return httpx.WithReason(http.StatusConflict,
				fmt.Sprintf("no rescan %d was asked of this machine: its last is %d", seq, out.Seq), "unknown-rescan")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// request asks the machine's fleetd for a rescan. The person whose token registered the machine
// may; every person may while RescanAnySetting is on (a machine whose token row is
// gone has no person, so only the setting lets anyone ask it). A request while one is pending
// joins it and changes nothing. A new request writes the audit fleet.rescan-machine. It answers
// the machine's rescan.
func (s *rescans) request(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	id, err := crud.Params{"machine_id": r.PathValue("machine_id")}.Match("machine_id", machinePattern)
	if err != nil {
		return nil, unknownMachine()
	}
	ctx := r.Context()
	var out rescan
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var mine bool
		err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM personal_access_tokens k
				WHERE k.id = m.token_id AND k.principal = $2)
			FROM fleet_machines m WHERE m.id = $1 FOR UPDATE`, id, principal).Scan(&mine)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknownMachine()
		}
		if err != nil {
			return err
		}
		if !mine {
			anyone, err := SettingOn(ctx, tx, RescanAnySetting)
			if err != nil {
				return err
			}
			if !anyone {
				return httpx.WithReason(http.StatusForbidden,
					"your token did not register that machine: only its person asks it for a rescan, unless the setting "+
						RescanAnySetting+" is on", "rescan-not-allowed")
			}
		}
		out, err = scanRescan(tx.QueryRow(ctx, `UPDATE fleet_machines m SET rescan_seq = m.rescan_seq + 1,
				rescan_requested_at = now(), rescan_requested_by = $2
			WHERE m.id = $1 AND m.rescan_seq = m.rescan_done_seq
			RETURNING `+rescanColumns, id, principal))
		if errors.Is(err, pgx.ErrNoRows) {
			// One is pending: this request joins it.
			out, err = scanRescan(tx.QueryRow(ctx, `SELECT `+rescanColumns+` FROM fleet_machines m WHERE m.id = $1`, id))
			return err
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
			principal_label, outcome, detail, started_at, finished_at)
			VALUES ('credential', 'fleet.rescan-machine', 'http', 'person', $1, $2, 'ok', $3, now(), now())`,
			principal, auth.PersonLabel(auth.CallerOf(ctx)), fmt.Sprintf("rescan %d of machine %s (%s) asked", out.Seq, id[:12], out.Hostname))
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// list answers every machine that was ever asked for a rescan, by its id: {rescans}.
func (s *rescans) list(r *http.Request) (any, error) {
	if _, err := person(r.Context()); err != nil {
		return nil, err
	}
	rows, err := s.Pool.Query(r.Context(), `SELECT `+rescanColumns+` FROM fleet_machines m
		WHERE m.rescan_seq > 0 ORDER BY m.id`)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (rescan, error) { return scanRescan(row) })
	if err != nil {
		return nil, err
	}
	if list == nil {
		list = []rescan{}
	}
	return map[string]any{"rescans": list}, nil
}
