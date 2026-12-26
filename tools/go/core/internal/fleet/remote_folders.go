package fleet

// A machine's Remote Control folders (#11803, epic #11754; spec
// 2026-12-01-fleet-tmux-sessions-design §5f): the folders in which the machine's fleetd keeps a
// `claude remote-control` server running. A person writes the list, under the rules of a spawn: a
// server starts Claude Code on the machine. fleetd reads it with its rescan poll (rescan.go) and
// reports how each folder's server stands.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// remoteFoldersMax bounds one machine's folders: each holds a Claude Code process.
	remoteFoldersMax = 20
	// remoteStatesBodyMax bounds fleetd's report: remoteFoldersMax small objects.
	remoteStatesBodyMax = 16 << 10
	// remoteFoldersMigration adds fleet_remote_folders.
	remoteFoldersMigration = "20261225T2037Z_fleet_remote_control_folders"
)

var remoteFoldersReady atomic.Bool

// The states fleetd reports of a folder's server.
var remoteStates = []string{"starting", "connected", "waiting-for-person", "waiting-for-idle", "other-server", "failed"}

// remoteFolder is a row of fleet_remote_folders as the Fleet page sees it. State is null until
// fleetd reported one.
type remoteFolder struct {
	ID         string     `json:"id"`
	MachineID  string     `json:"machine_id"`
	Dir        string     `json:"dir"`
	Mode       string     `json:"mode"`
	State      *string    `json:"state"`
	Reason     *string    `json:"reason"`
	ReportedAt *crud.Time `json:"reported_at"`
	CreatedAt  *crud.Time `json:"created_at"`
}

const remoteFolderColumns = `id::text, machine_id, dir, mode, state, reason, reported_at, created_at`

func scanRemoteFolder(row pgx.CollectableRow) (remoteFolder, error) {
	var (
		f                 remoteFolder
		reported, created *time.Time
	)
	err := row.Scan(&f.ID, &f.MachineID, &f.Dir, &f.Mode, &f.State, &f.Reason, &reported, &created)
	f.ReportedAt, f.CreatedAt = crud.TimeOf(reported), crud.TimeOf(created)
	return f, err
}

// wantedFolder is a folder as fleetd's rescan read answers it. Paused: fleetd starts no server there
// and leaves the one that runs, because TmuxSpawnSetting is off or the person who set the folder may
// no longer command the machine.
type wantedFolder struct {
	ID     string `json:"id"`
	Dir    string `json:"dir"`
	Mode   string `json:"mode"`
	Paused bool   `json:"paused"`
}

// wantedFolders are machine's folders for its fleetd, or nil before the migration is applied: fleetd
// then changes nothing, where an empty list has it stop its servers.
func wantedFolders(ctx context.Context, pool *pgxpool.Pool, machine string) ([]wantedFolder, error) {
	if ready, err := migrated(ctx, pool, &remoteFoldersReady, remoteFoldersMigration); err != nil || !ready {
		return nil, err
	}
	spawn, err := SettingOn(ctx, pool, TmuxSpawnSetting)
	if err != nil {
		return nil, err
	}
	anyPerson, err := SettingOn(ctx, pool, TmuxAnyPersonSetting)
	if err != nil {
		return nil, err
	}
	out, err := queryAll(ctx, pool, func(row pgx.CollectableRow) (wantedFolder, error) {
		var f wantedFolder
		return f, row.Scan(&f.ID, &f.Dir, &f.Mode, &f.Paused)
	}, `SELECT f.id::text, f.dir, f.mode, NOT ($2 AND ($3 OR EXISTS (SELECT 1 FROM fleet_machines m
				JOIN personal_access_tokens k ON k.id = m.token_id
				WHERE m.id = f.machine_id AND k.principal = f.set_by)))
		FROM fleet_remote_folders f WHERE f.machine_id = $1 ORDER BY f.dir`, machine, spawn, anyPerson)
	if out == nil {
		out = []wantedFolder{}
	}
	return out, err
}

type remoteFolders struct {
	Pool *pgxpool.Pool
}

// RemoteFolderRoutes is fleetd's report of its servers, under /api/v1/internal/crud/fleet-rotator,
// bound to the caller's machine.
func RemoteFolderRoutes(pool *pgxpool.Pool) []crud.Route {
	s := &remoteFolders{Pool: pool}
	return []crud.Route{
		{Method: "PUT", Path: "/machines/{machine_id}/remote-folders", Handle: s.report, MaxBody: remoteStatesBodyMax},
	}
}

// RemoteFolderPublic are a person's routes (class person), with a spawn's PersonAlso.
func RemoteFolderPublic(pool *pgxpool.Pool) []auth.Public {
	s := &remoteFolders{Pool: pool}
	person := func(method, path string, handle func(*http.Request) (any, error), body int64) auth.Public {
		return auth.Public{Pattern: method + " " + path, Handler: crud.Serve(handle, body),
			Route: auth.Route{Class: "person", Template: path, PersonAlso: true}}
	}
	const ofMachine = "/api/v1/fleet/machines/{machine_id}/remote-folders"
	return []auth.Public{
		person("GET", "/api/v1/fleet/remote-folders", s.list, 0),
		person("PUT", ofMachine, s.set, smallBodyMax+pathMax),
		person("DELETE", ofMachine+"/{folder_id}", s.remove, 0),
	}
}

// list is every machine's folders: {folders}.
func (s *remoteFolders) list(r *http.Request) (any, error) {
	if _, err := person(r.Context()); err != nil {
		return nil, err
	}
	out, err := queryAll(r.Context(), s.Pool, scanRemoteFolder,
		`SELECT `+remoteFolderColumns+` FROM fleet_remote_folders ORDER BY machine_id, dir`)
	if err != nil {
		return nil, err
	}
	if out == nil {
		out = []remoteFolder{}
	}
	return map[string]any{"folders": out}, nil
}

// set puts {dir} on the machine's list with {mode} (same-dir unless named), or changes the mode of
// one on it. A folder that is not on the list must be one of the machine's known directories (422
// unknown-dir), as a spawn's. It answers the folder.
func (s *remoteFolders) set(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	id, err := crud.Params{"machine_id": r.PathValue("machine_id")}.Match("machine_id", machinePattern)
	if err != nil {
		return nil, unknownMachine()
	}
	b, err := crud.ReadBody(r, "dir", "mode")
	if err != nil {
		return nil, err
	}
	dir := b.Match("dir", 1, pathMax, absolutePattern)
	mode := b.ChoiceOr("mode", "same-dir", "same-dir", "worktree")
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out remoteFolder
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		// It locks the machine's row, which orders the sets of one machine, so the count holds.
		if err := mayCommand(ctx, tx, id, principal, TmuxSpawnSetting); err != nil {
			return err
		}
		var listed bool
		var n int
		if err := tx.QueryRow(ctx, `SELECT count(*), coalesce(bool_or(dir = $2), false)
			FROM fleet_remote_folders WHERE machine_id = $1`, id, dir).Scan(&n, &listed); err != nil {
			return err
		}
		if !listed {
			if err := knownDir(ctx, tx, id, dir); err != nil {
				return err
			}
			if n >= remoteFoldersMax {
				return httpx.WithReason(http.StatusConflict,
					fmt.Sprintf("that machine already has %d Remote Control folders", n), "too-many-folders")
			}
		}
		rows, err := tx.Query(ctx, `INSERT INTO fleet_remote_folders (id, machine_id, dir, mode, set_by)
			VALUES (gen_random_uuid(), $1, $2, $3, $4)
			ON CONFLICT (machine_id, dir) DO UPDATE SET mode = EXCLUDED.mode, set_by = EXCLUDED.set_by, updated_at = now()
			RETURNING `+remoteFolderColumns, id, dir, mode, principal)
		if err != nil {
			return err
		}
		if out, err = pgx.CollectExactlyOneRow(rows, scanRemoteFolder); err != nil {
			return err
		}
		return audit(ctx, tx, principal, "fleet.remote-folder-set",
			fmt.Sprintf("Remote Control server in %s (%s) on machine %s asked", dir, mode, id[:12]))
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// remove takes a folder off the machine's list, so its fleetd stops the server it started there. It
// needs no setting: a person can always end what the list keeps running. It answers {deleted}.
func (s *remoteFolders) remove(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	id, err := crud.Params{"machine_id": r.PathValue("machine_id")}.Match("machine_id", machinePattern)
	if err != nil {
		return nil, unknownMachine()
	}
	unknown := httpx.WithReason(http.StatusNotFound, "that machine has no Remote Control folder with that id", "unknown-folder")
	folder, err := crud.Params{"folder_id": r.PathValue("folder_id")}.UUID("folder_id")
	if err != nil {
		return nil, unknown
	}
	ctx := r.Context()
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := mayCommand(ctx, tx, id, principal, ""); err != nil {
			return err
		}
		var dir string
		err := tx.QueryRow(ctx, `DELETE FROM fleet_remote_folders WHERE machine_id = $1 AND id = $2 RETURNING dir`,
			id, folder).Scan(&dir)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknown
		}
		if err != nil {
			return err
		}
		return audit(ctx, tx, principal, "fleet.remote-folder-remove",
			fmt.Sprintf("Remote Control server in %s on machine %s ended", dir, id[:12]))
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"deleted": folder}, nil
}

// report records fleetd's {folders: [{id, state, reason?}]}. An id that is not on the machine's list
// is left out: a person can take a folder off while fleetd reports it. It answers {recorded}.
func (s *remoteFolders) report(r *http.Request, p crud.Params) (any, error) {
	id, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "folders")
	if err != nil {
		return nil, err
	}
	var ids, states []string
	var reasons []*string
	for _, n := range b.Objects("folders", false, remoteFoldersMax, "id", "state", "reason") {
		ids = append(ids, n.UUID("id"))
		states = append(states, n.Choice("state", remoteStates...))
		reasons = append(reasons, n.OptText("reason", 1, 64, reasonPattern))
		n.Done()
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	if err := ownsUnlocked(ctx, s.Pool, r, id); err != nil {
		return nil, err
	}
	tag, err := s.Pool.Exec(ctx, `UPDATE fleet_remote_folders f SET state = s.state, reason = s.reason, reported_at = now()
		FROM unnest($2::uuid[], $3::text[], $4::text[]) AS s(id, state, reason)
		WHERE f.machine_id = $1 AND f.id = s.id`, id, ids, states, reasons)
	if err != nil {
		return nil, err
	}
	return map[string]any{"recorded": tag.RowsAffected()}, nil
}
