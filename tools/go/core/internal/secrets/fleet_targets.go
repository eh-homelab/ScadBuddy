package secrets

// The fleet's rotation targets (#8011; spec 2026-11-26-fleet-session-registry-and-rotator-design
// §6.9): the places a Claude credential is set. Two kinds:
//
//   - machine_login: a machine's config dir. It has no row of its own: its lease or its shared
//     use says what it holds (fleet_logins.go), and the reads here take it from them.
//   - github_secret: a GitHub Actions secret (fleet_rotation_targets), which a person adds and
//     turns on, and which the rotator's in-cluster worker sets (fleet_targets_github.go).
//
// No answer in this file carries a secret.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/wire"
)

const (
	targetMachineLogin = "machine_login"
	targetGitHubSecret = "github_secret"

	// targetsMax is the most github_secret targets core keeps.
	targetsMax         = 100
	targetWorkflowsMax = 50
	targetReposMax     = 500
)

var (
	// githubOwner, githubRepo and githubSecret are GitHub's own rules for the names.
	githubOwner  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,99}$`)
	githubRepo   = regexp.MustCompile(`^[A-Za-z0-9._-]*[A-Za-z0-9_-][A-Za-z0-9._-]*$`)
	githubSecret = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
	workflowFile = regexp.MustCompile(`^[A-Za-z0-9._-]+\.ya?ml$`)
)

// TargetReads is caller fleet-rotator's read of its own targets, under
// /api/v1/internal/crud/fleet-rotator. main mounts it for the service credential and for a fleet
// access token: a machine sees only its own machine_login targets, and the in-cluster worker,
// whose credential names no machine, only the github_secret ones.
func TargetReads(pool *pgxpool.Pool) []crud.Route {
	s := &Store{Pool: pool}
	return []crud.Route{{Method: "GET", Path: "/targets", Handle: s.ownTargets}}
}

// FleetTargetRoutes are caller fleet's routes, under /api/v1/internal/crud/fleet: every target
// with its credential's name, never a secret, and what the GitHub App's webhook says of an
// installation.
func FleetTargetRoutes(pool *pgxpool.Pool) []crud.Route {
	s := &Store{Pool: pool}
	return []crud.Route{
		{Method: "GET", Path: "/targets", Handle: s.everyTarget},
		{Method: "POST", Path: "/targets/installation", Handle: s.installation, MaxBody: rotatorBodyMax},
	}
}

// TargetPublic are a person's routes for the github_secret targets. Each takes a person signed in
// themselves only: they do not set auth.Route.PersonAlso, since a target sends a pool credential
// to a repository's workflows.
func TargetPublic(pool *pgxpool.Pool) []auth.Public {
	const path = "/api/v1/fleet/rotation-targets"
	s := &Store{Pool: pool}
	route := func(method, template string, handle func(*http.Request, auth.Caller) (any, error), maxBody int64) auth.Public {
		return auth.Public{Pattern: method + " " + template, Route: auth.Route{Class: "person", Template: template},
			Handler: crud.Serve(func(r *http.Request) (any, error) {
				c := auth.CallerOf(r.Context())
				if reason := auth.WouldRefuse("person", c, r.Header.Get(auth.RequestHeader) == "1", true, r.Method,
					auth.PersonAlsoOf(r.Context())); reason != "" {
					_, bearer := r.Header["Authorization"]
					return nil, auth.Refusal("person", reason, bearer)
				}
				return handle(r, c)
			}, maxBody)}
	}
	return []auth.Public{
		route("GET", path, func(r *http.Request, _ auth.Caller) (any, error) { return s.everyTarget(r, nil) }, 0),
		route("POST", path, s.addTarget, rotatorBodyMax),
		route("PUT", path+"/{id}", s.putTarget, rotatorBodyMax),
		route("POST", path+"/{id}/resume", s.resumeTarget, 0),
		route("DELETE", path+"/{id}", s.deleteTarget, 0),
	}
}

// targetWorkflow is a workflow that reads a target's secret.
type targetWorkflow struct {
	Repo string `json:"repo"`
	File string `json:"file"`
}

// targetRotation is a target's last rotation.
type targetRotation struct {
	ID               string     `json:"id"`
	FromCredentialID *string    `json:"from_credential_id"`
	ToCredentialID   *string    `json:"to_credential_id"`
	Reason           string     `json:"reason"`
	RotatedAt        *crud.Time `json:"rotated_at"`
}

// target is a rotation target as every reader sees it: its credential by name, never a secret.
type target struct {
	// ID is a github_secret row's id, or "<machine id>:<config dir>" of a machine_login.
	ID   string `json:"id"`
	Kind string `json:"kind"`
	// Machine and ConfigDir are a machine_login's; GitHub is a github_secret's.
	Machine   *rotationMachine `json:"machine"`
	ConfigDir *string          `json:"config_dir"`
	GitHub    *githubTarget    `json:"github"`
	// CredentialID is what the target holds now, and SetAt since when. Credential is null when
	// the id is null or names a credential that is gone or is not a fleet row.
	CredentialID *string         `json:"credential_id"`
	Credential   *credentialName `json:"credential"`
	SetAt        *crud.Time      `json:"set_at"`
	LastRotation *targetRotation `json:"last_rotation"`
}

// githubTarget is what only a github_secret target has.
type githubTarget struct {
	Owner string `json:"owner"`
	// Repo is null for an organisation secret, which alone has a visibility.
	Repo                  *string          `json:"repo"`
	Name                  string           `json:"name"`
	Visibility            *string          `json:"visibility"`
	SelectedRepositoryIDs []int64          `json:"selected_repository_ids"`
	CredentialKind        string           `json:"credential_kind"`
	Workflows             []targetWorkflow `json:"workflows"`
	Enabled               bool             `json:"enabled"`
	SecretUpdatedAt       *crud.Time       `json:"secret_updated_at"`
	// Wants is why the target needs a credential set, null when it needs none (wants).
	Wants         *string    `json:"wants"`
	BrokenAt      *crud.Time `json:"broken_at"`
	BrokenReason  *string    `json:"broken_reason"`
	OverwrittenAt *crud.Time `json:"overwritten_at"`
	LastError     *string    `json:"last_error"`
	LastErrorAt   *crud.Time `json:"last_error_at"`
	// LastLimited is the last run of the target's workflows that failed on a usage limit.
	LastLimited *targetRun `json:"last_limited_run"`
	CreatedAt   wire.Time  `json:"created_at"`
	UpdatedAt   wire.Time  `json:"updated_at"`
}

// String names a target in an audit row, as ghsecrets.Target does.
func (g *githubTarget) String() string {
	if g.Repo == nil {
		return "org " + g.Owner + " secret " + g.Name
	}
	return "repo " + g.Owner + "/" + *g.Repo + " secret " + g.Name
}

// The reasons a target needs a credential set (githubTarget.Wants), which a rotation keeps.
const (
	wantsUnfinished = "unfinished-set"
	wantsFirst      = "first-set"
	wantsGone       = "credential-gone"
	wantsKind       = "credential-kind-changed"
	wantsDisabled   = "credential-disabled"
	wantsCooling    = "credential-cooling-down"
	wantsAgain      = "set-again"
)

// githubQuery reads the github_secret targets (alias t) with the credential each holds (c) and
// its last rotation (l). A reader appends its WHERE.
const githubQuery = `SELECT t.id::text, t.owner, t.repo, t.name, t.visibility, t.selected_repository_ids,
		t.credential_kind, t.workflows, t.enabled, t.secret_updated_at, t.credential_id, t.set_at,
		t.credential_epoch, t.pending_credential_id IS NOT NULL, t.broken_at, t.broken_reason, t.overwritten_at,
		t.last_error, t.last_error_at, t.created_at, t.updated_at,
		c.id, c.name, c.kind, c.last4, c.epoch, c.status,
		COALESCE(c.status = 'cooling_down' AND c.cooldown_until > now(), false),
		l.id::text, l.from_credential_id, l.to_credential_id, l.reason, l.rotated_at,
		n.repo, n.run_id, n.run_attempt, n.credential_id, n.reset_at, n.rerun_at, n.outcome, n.outcome_at, n.created_at
	FROM fleet_rotation_targets t
	LEFT JOIN ai_credentials c ON c.id = t.credential_id AND c.scope IN ('fleet', 'both')
	LEFT JOIN LATERAL (SELECT * FROM fleet_target_rotations r WHERE r.target_id = t.id
		ORDER BY r.rotated_at DESC, r.id DESC LIMIT 1) l ON true
	LEFT JOIN LATERAL (SELECT * FROM fleet_target_runs r WHERE r.target_id = t.id
		ORDER BY r.created_at DESC, r.run_id DESC, r.run_attempt DESC LIMIT 1) n ON true`

func scanGitHub(row pgx.CollectableRow) (target, error) {
	var (
		g                                       githubTarget
		o                                       = target{Kind: targetGitHubSecret, GitHub: &g}
		workflows                               []byte
		updated, set, broken, over, erred, last *time.Time
		setEpoch, epoch                         *int
		pending, cooling                        bool
		cID, cName, cKind, cLast4, status       *string
		lID, lFrom, lTo, lReason                *string
		runRepo, runCredential, runOutcome      *string
		runID                                   *int64
		runAttempt                              *int
		runReset, runRerun, runEnded, runMade   *time.Time
	)
	err := row.Scan(&o.ID, &g.Owner, &g.Repo, &g.Name, &g.Visibility, &g.SelectedRepositoryIDs,
		&g.CredentialKind, &workflows, &g.Enabled, &updated, &o.CredentialID, &set,
		&setEpoch, &pending, &broken, &g.BrokenReason, &over,
		&g.LastError, &erred, &g.CreatedAt, &g.UpdatedAt,
		&cID, &cName, &cKind, &cLast4, &epoch, &status, &cooling,
		&lID, &lFrom, &lTo, &lReason, &last,
		&runRepo, &runID, &runAttempt, &runCredential, &runReset, &runRerun, &runOutcome, &runEnded, &runMade)
	if err != nil {
		return o, err
	}
	if runID != nil {
		g.LastLimited = &targetRun{*runRepo, *runID, *runAttempt, *runCredential, crud.TimeOf(runReset),
			crud.TimeOf(runRerun), runOutcome, crud.TimeOf(runEnded), crud.TimeOf(runMade)}
	}
	if err := json.Unmarshal(workflows, &g.Workflows); err != nil {
		return o, err
	}
	g.SecretUpdatedAt, o.SetAt = crud.TimeOf(updated), crud.TimeOf(set)
	g.BrokenAt, g.OverwrittenAt, g.LastErrorAt = crud.TimeOf(broken), crud.TimeOf(over), crud.TimeOf(erred)
	o.Credential = nameOf(cID, cName, cKind, cLast4)
	if lID != nil {
		o.LastRotation = &targetRotation{*lID, lFrom, lTo, *lReason, crud.TimeOf(last)}
	}
	// wants: only an enabled target that is neither broken nor overwritten needs anything.
	why := ""
	switch {
	case !g.Enabled || broken != nil || over != nil:
	case pending:
		why = wantsUnfinished
	case o.CredentialID == nil:
		why = wantsFirst
	case cID == nil:
		why = wantsGone
	case *cKind != g.CredentialKind:
		why = wantsKind
	case *status == "disabled":
		why = wantsDisabled
	case cooling:
		why = wantsCooling
	case setEpoch == nil || *setEpoch != *epoch:
		why = wantsAgain
	}
	if why != "" {
		g.Wants = &why
	}
	return o, nil
}

// githubTargets are the github_secret targets that where (with its args) picks, by their names.
func githubTargets(ctx context.Context, q querier, where string, args ...any) ([]target, error) {
	found, err := q.Query(ctx, githubQuery+" "+where+` ORDER BY lower(t.owner), lower(coalesce(t.repo, '')), lower(t.name)`, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(found, scanGitHub)
}

func unknownTarget() error {
	return httpx.WithReason(http.StatusNotFound, "no rotation target has that id", "unknown-target")
}

// oneTarget is the github_secret target id, else 404 unknown-target.
func oneTarget(ctx context.Context, q querier, id string) (*target, error) {
	found, err := githubTargets(ctx, q, "WHERE t.id = $1", id)
	if err != nil {
		return nil, err
	}
	if len(found) == 0 {
		return nil, unknownTarget()
	}
	return &found[0], nil
}

// lockTarget is oneTarget with the row locked for the transaction.
func lockTarget(ctx context.Context, tx pgx.Tx, id string) (*target, error) {
	if _, err := tx.Exec(ctx, `SELECT 1 FROM fleet_rotation_targets WHERE id = $1 FOR UPDATE`, id); err != nil {
		return nil, err
	}
	return oneTarget(ctx, tx, id)
}

// machineTargets are the config dirs that hold a fleet login now, by a live lease or a live shared
// use: those of the machines a proof or a token owns, or with neither every machine's. A dir that
// holds two (a rotation's successor beside the login it replaces) is the newer one's.
func machineTargets(ctx context.Context, q querier, proof, token *string) ([]target, error) {
	found, err := q.Query(ctx, `SELECT m.id, m.hostname, h.dir, h.since, c.id, c.name, c.kind, c.last4,
			l.id::text, l.from_credential_id, l.to_credential_id, l.reason, l.rotated_at
		FROM (SELECT DISTINCT ON (machine, dir) * FROM (
				SELECT leased_to AS machine, lease_dir AS dir, id AS credential, leased_at AS since
				FROM ai_credentials WHERE `+fleetLogin+` AND lease_dir IS NOT NULL AND NOT `+leaseFree+`
				UNION ALL
				SELECT u.machine_id, u.config_dir, u.credential_id, u.since
				FROM fleet_login_uses u WHERE `+useLive+`) held
			ORDER BY machine, dir, since DESC, credential) h
		JOIN fleet_machines m ON m.id = h.machine
		JOIN ai_credentials c ON c.id = h.credential AND c.scope IN ('fleet', 'both')
		LEFT JOIN LATERAL (SELECT * FROM fleet_rotations r WHERE r.machine_id = h.machine AND r.config_dir = h.dir
			ORDER BY r.rotated_at DESC, r.id DESC LIMIT 1) l ON true
		WHERE ($1::text IS NULL AND $2::text IS NULL) OR m.proof_name = $1 OR m.token_id = $2
		ORDER BY m.hostname, m.id, h.dir`, proof, token)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(found, func(row pgx.CollectableRow) (target, error) {
		var (
			o                        = target{Kind: targetMachineLogin, Machine: &rotationMachine{}}
			dir, id, kind, tail      string
			name                     *string
			since, last              *time.Time
			lID, lFrom, lTo, lReason *string
		)
		err := row.Scan(&o.Machine.ID, &o.Machine.Hostname, &dir, &since, &id, &name, &kind, &tail,
			&lID, &lFrom, &lTo, &lReason, &last)
		if err != nil {
			return o, err
		}
		o.ID, o.ConfigDir, o.CredentialID, o.SetAt = o.Machine.ID+":"+dir, &dir, &id, crud.TimeOf(since)
		o.Credential = nameOf(&id, name, &kind, &tail)
		if lID != nil {
			o.LastRotation = &targetRotation{*lID, lFrom, lTo, *lReason, crud.TimeOf(last)}
		}
		return o, nil
	})
}

func targetList(found []target) any {
	if found == nil {
		found = []target{}
	}
	return map[string]any{"targets": found}
}

// ownTargets is GET /targets of caller fleet-rotator: a machine's own machine_login targets, or
// for a credential that names no machine the github_secret ones.
func (s *Store) ownTargets(r *http.Request, _ crud.Params) (any, error) {
	var (
		found []target
		err   error
	)
	if inCluster(r) {
		found, err = githubTargets(r.Context(), s.Pool, "")
	} else {
		var proof, token *string
		if proof, token, err = fleet.MachineOwner(r); err != nil {
			return nil, err
		}
		found, err = machineTargets(r.Context(), s.Pool, proof, token)
	}
	if err != nil {
		return nil, err
	}
	return targetList(found), nil
}

// everyTarget is every target of both kinds, for caller fleet and for a person.
func (s *Store) everyTarget(r *http.Request, _ crud.Params) (any, error) {
	found, err := machineTargets(r.Context(), s.Pool, nil, nil)
	if err != nil {
		return nil, err
	}
	secrets, err := githubTargets(r.Context(), s.Pool, "")
	if err != nil {
		return nil, err
	}
	return targetList(append(found, secrets...)), nil
}

func targetAudit(ctx context.Context, tx pgx.Tx, c auth.Caller, action, detail string) error {
	if runes := []rune(detail); len(runes) > detailMax {
		detail = string(runes[:detailMax])
	}
	_, err := tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
		principal_label, outcome, detail, started_at, finished_at)
		VALUES ('credential', $1, 'http', 'person', $2, $3, 'ok', $4, now(), now())`,
		action, c.Principal, auth.PersonLabel(c), detail)
	return err
}

// targetSettings are what a person may change on a target.
type targetSettings struct {
	visibility *string
	selected   []int64
	kind       string
	workflows  []targetWorkflow
	enabled    bool
}

// readSettings reads the members addTarget and putTarget share. repo is the target's repository,
// nil for an organisation secret.
func readSettings(b *crud.Body, repo *string) targetSettings {
	out := targetSettings{visibility: b.OptChoice("visibility", "all", "private", "selected"),
		selected:  []int64{},
		kind:      b.ChoiceOr("credential_kind", "claude_oauth_token", "claude_oauth_token", "anthropic_api_key"),
		workflows: []targetWorkflow{},
		enabled:   b.Bool("enabled", false)}
	for i, raw := range b.List("selected_repository_ids", true, targetReposMax) {
		var id int64
		if json.Unmarshal(raw, &id) != nil || id <= 0 {
			b.Fail([]string{"selected_repository_ids", fmt.Sprint(i)}, "a repository id is a whole number more than 0")
			continue
		}
		out.selected = append(out.selected, id)
	}
	for _, n := range b.Objects("workflows", true, targetWorkflowsMax, "repo", "file") {
		w := targetWorkflow{File: n.Match("file", 1, 200, workflowFile)}
		in := n.OptText("repo", 1, 100, githubRepo)
		switch {
		case in == nil && repo == nil:
			n.Fail([]string{"repo"}, "an organisation secret's workflow names its repository")
		case in == nil:
			w.Repo = *repo
		case repo != nil && !strings.EqualFold(*in, *repo):
			n.Fail([]string{"repo"}, "a repository secret is read only by that repository's workflows")
		default:
			w.Repo = *in
		}
		n.Done()
		out.workflows = append(out.workflows, w)
	}
	switch {
	case repo != nil && out.visibility != nil:
		b.Fail([]string{"visibility"}, "visibility is for an organisation secret only")
	case repo == nil && out.visibility == nil:
		private := "private"
		out.visibility = &private
	}
	if len(out.selected) > 0 && (out.visibility == nil || *out.visibility != "selected") {
		b.Fail([]string{"selected_repository_ids"}, `selected repositories need the visibility "selected"`)
	}
	return out
}

// addTarget is a person's add of a github_secret target. It is off unless the body turns it on.
// Core writes nothing to GitHub: the in-cluster worker sets the secret of a target that is on.
func (s *Store) addTarget(r *http.Request, c auth.Caller) (any, error) {
	b, err := crud.ReadBody(r, "owner", "repo", "name", "visibility", "selected_repository_ids",
		"credential_kind", "workflows", "enabled")
	if err != nil {
		return nil, err
	}
	owner := b.Match("owner", 1, 100, githubOwner)
	repo := b.OptText("repo", 1, 100, githubRepo)
	name := b.Match("name", 1, 200, githubSecret)
	if strings.HasPrefix(strings.ToUpper(name), "GITHUB_") {
		b.Fail([]string{"name"}, "a secret's name does not start with GITHUB_")
	}
	set := readSettings(b, repo)
	if err := b.Err(); err != nil {
		return nil, err
	}
	workflows, err := json.Marshal(set.workflows)
	if err != nil {
		return nil, err
	}
	ctx, id := r.Context(), newUUID()
	var out *target
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `LOCK TABLE fleet_rotation_targets IN SHARE ROW EXCLUSIVE MODE`); err != nil {
			return err
		}
		var all int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM fleet_rotation_targets`).Scan(&all); err != nil {
			return err
		}
		if all >= targetsMax {
			return httpx.WithReason(http.StatusConflict,
				fmt.Sprintf("at most %d rotation targets; delete one first", targetsMax), "target-cap")
		}
		_, err := tx.Exec(ctx, `INSERT INTO fleet_rotation_targets (id, owner, repo, name, visibility,
			selected_repository_ids, credential_kind, workflows, enabled) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
			id, owner, repo, name, set.visibility, set.selected, set.kind, string(workflows), set.enabled)
		var pg *pgconn.PgError
		if errors.As(err, &pg) && pg.ConstraintName == "fleet_rotation_targets_secret" {
			return httpx.WithReason(http.StatusConflict, "that secret is a rotation target already", "target-exists")
		}
		if err != nil {
			return err
		}
		if out, err = oneTarget(ctx, tx, id); err != nil {
			return err
		}
		return targetAudit(ctx, tx, c, "fleet.target-add", fmt.Sprintf("%s added (%s)", out.GitHub, onOff(set.enabled)))
	})
	if err != nil {
		return nil, err
	}
	return &crud.Reply{Status: http.StatusCreated, Value: map[string]any{"target": out}}, nil
}

func onOff(on bool) string {
	if on {
		return "on"
	}
	return "off"
}

func targetID(r *http.Request) (string, error) {
	return crud.Params{"id": r.PathValue("id")}.UUID("id")
}

// putTarget replaces a target's settings (a member left out takes addTarget's default). Its owner,
// repository and name stay: another secret is another target. A changed visibility or selection has
// the worker set the secret again, since GitHub takes them only with a write.
func (s *Store) putTarget(r *http.Request, c auth.Caller) (any, error) {
	id, err := targetID(r)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "visibility", "selected_repository_ids", "credential_kind", "workflows", "enabled")
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out *target
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		was, err := lockTarget(ctx, tx, id)
		if err != nil {
			return err
		}
		set := readSettings(b, was.GitHub.Repo)
		if err := b.Err(); err != nil {
			return err
		}
		workflows, err := json.Marshal(set.workflows)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_rotation_targets SET
			credential_epoch = CASE WHEN visibility IS NOT DISTINCT FROM $2 AND selected_repository_ids = $3
				THEN credential_epoch END,
			visibility = $2, selected_repository_ids = $3, credential_kind = $4, workflows = $5, enabled = $6,
			updated_at = now() WHERE id = $1`,
			id, set.visibility, set.selected, set.kind, string(workflows), set.enabled); err != nil {
			return err
		}
		if out, err = oneTarget(ctx, tx, id); err != nil {
			return err
		}
		return targetAudit(ctx, tx, c, "fleet.target-change", fmt.Sprintf("%s changed (%s)", out.GitHub, onOff(set.enabled)))
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"target": out}, nil
}

// resumeTarget is a person's word that the rotator may write a target again after it stopped:
// the App lost its repository (which the App's having it again ends too, see installation), or
// someone else wrote the secret. The worker then sets the secret anew, over what is there: what core
// knows of the last write goes, so that value is not taken for a new write by someone else.
func (s *Store) resumeTarget(r *http.Request, c auth.Caller) (any, error) {
	id, err := targetID(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out *target
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := lockTarget(ctx, tx, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_rotation_targets SET broken_at = NULL, broken_reason = NULL,
			overwritten_at = NULL, last_error = NULL, last_error_at = NULL, credential_epoch = NULL,
			secret_updated_at = NULL, pending_at = NULL, pending_seen_at = NULL, updated_at = now() WHERE id = $1`, id); err != nil {
			return err
		}
		var err error
		if out, err = oneTarget(ctx, tx, id); err != nil {
			return err
		}
		return targetAudit(ctx, tx, c, "fleet.target-resume", out.GitHub.String()+" resumed")
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"target": out}, nil
}

// deleteTarget forgets a target and its rotations. The secret at GitHub stays as it is.
func (s *Store) deleteTarget(r *http.Request, c auth.Caller) (any, error) {
	id, err := targetID(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		was, err := lockTarget(ctx, tx, id)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM fleet_rotation_targets WHERE id = $1`, id); err != nil {
			return err
		}
		return targetAudit(ctx, tx, c, "fleet.target-delete", was.GitHub.String()+" deleted; its secret at GitHub stays")
	})
	if err != nil {
		return nil, err
	}
	return &crud.Reply{Status: http.StatusNoContent}, nil
}

// installation records what the GitHub App's webhook said of an installation (the fleet server's
// ghwebhook checked its signature): the App lost or gained an account (repos null) or some of its
// repositories. A lost target is broken, so core reveals no credential for it; one gained back is
// not. An organisation secret is lost only with the whole account, and is back with any part of it:
// a repository of the installation means that the App has the account.
func (s *Store) installation(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "owner", "repos", "lost")
	if err != nil {
		return nil, err
	}
	owner := b.Match("owner", 1, 100, githubOwner)
	lost := b.RequiredBool("lost")
	var repos []string
	if !b.Null("repos") {
		repos = []string{}
		for _, name := range b.TextItems("repos", b.List("repos", false, targetInstallationReposMax), 1, 100) {
			repos = append(repos, strings.ToLower(name))
		}
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	changed := []string{}
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		sql := `UPDATE fleet_rotation_targets SET broken_at = NULL, broken_reason = NULL, updated_at = now()
			WHERE broken_at IS NOT NULL AND ($2::text[] IS NULL OR repo IS NULL OR lower(repo) = ANY($2))`
		if lost {
			sql = `UPDATE fleet_rotation_targets SET broken_at = now(), broken_reason = '` + brokenAppLost + `',
				updated_at = now() WHERE broken_at IS NULL AND ($2::text[] IS NULL OR lower(repo) = ANY($2))`
		}
		found, err := tx.Query(ctx, sql+` AND lower(owner) = lower($1) RETURNING id::text`, owner, repos)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(found, pgx.RowTo[string])
		if err != nil {
			return err
		}
		for _, id := range ids {
			t, err := oneTarget(ctx, tx, id)
			if err != nil {
				return err
			}
			what := "the GitHub App has its installation again"
			if lost {
				what = "the GitHub App lost its installation"
			}
			if err := workerAudit(ctx, tx, fleet.Caller, "fleet.target-installation", "ok", t.GitHub.String()+": "+what); err != nil {
				return err
			}
			changed = append(changed, id)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"changed": changed}, nil
}

// targetInstallationReposMax is the most repositories one installation event names here.
const targetInstallationReposMax = 10000

// brokenAppLost is broken_reason when the App's installation no longer covers the target.
const brokenAppLost = "app-lost"

// workerAudit writes one ai_audit row of kind credential for a service caller with no machine.
func workerAudit(ctx context.Context, tx pgx.Tx, caller, action, outcome, detail string) error {
	if runes := []rune(detail); len(runes) > detailMax {
		detail = string(runes[:detailMax])
	}
	_, err := tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
		principal_label, outcome, detail, started_at, finished_at)
		VALUES ('credential', $1, 'http', 'service', $2, $2, $3, $4, now(), now())`,
		action, caller, outcome, detail)
	return err
}

// usableToken is a credential (alias c) that a github_secret target may be set to: of the kind
// $3, in the fleet's scope, not disabled, not cooling down, and sealed under the current KEK
// ($1; $2 is seal.V1).
const usableToken = `c.kind = $3 AND c.scope IN ('fleet', 'both') AND c.status <> 'disabled'
	AND NOT (c.status = 'cooling_down' AND c.cooldown_until > now())
	AND c.kek_id = $1 AND get_byte(c.secret_sealed, 0) <> $2`

// inCluster is whether the request's credential is caller fleet-rotator's with no machine: the
// in-cluster worker's, never a machine's proof or a fleet token.
func inCluster(r *http.Request) bool {
	svc := crud.ServiceOf(r)
	return svc != nil && svc.Machine == ""
}
