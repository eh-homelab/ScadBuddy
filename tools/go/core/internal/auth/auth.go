// Package auth resolves who a request is from, as backend/scadbuddy/auth does: a service
// credential (service_credentials.py `resolve`), a person's session cookie (store.py),
// Pomerium's signed identity (front_door.py, frontdoor.go) or
// access token (personal_tokens.py), as gate.py picks one. check.go applies
// SCADBUDDY_AUTH_MODE to a public route as check.py does. The shared vectors
// (backend/tests/fixtures/auth-vectors.json) hold the two equal.
package auth

import (
	"context"
	"crypto/sha256"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// touchInterval is how old a credential's last use may be before it is written again.
const touchInterval = time.Minute

// timeout bounds one lookup, as the backend's scadbuddy-auth pool does.
const timeout = 5 * time.Second

// touchTimeout bounds the write of a credential's last use. The write is a record only: one
// that does not finish in time is dropped, and the credential still passes.
const touchTimeout = time.Second

var tokenPattern = regexp.MustCompile(`^sbsvc_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$`)

// perMachineCallers have one bootstrap secret per machine, each in <caller>.<machine>
// (exchange.py PER_MACHINE_CALLERS).
var perMachineCallers = []string{"fleet-rotator"}

// machinePattern is a machine's name in such a file (exchange.py MACHINE_NAME).
var machinePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// Service is the caller a live service credential names.
type Service struct {
	// ID is the credential's id (models.py Service.credential_id).
	ID     string
	Caller string
	Scopes []string
	// Machine is the <machine> of the bootstrap proof file fleet-rotator.<machine> the
	// credential was exchanged for; empty for every other credential.
	Machine string
}

// Has says whether the credential's scopes hold class.
func (s *Service) Has(class string) bool { return slices.Contains(s.Scopes, class) }

type serviceKey struct{}

// WithService is ctx with the service a route's guard let in.
func WithService(ctx context.Context, s *Service) context.Context {
	return context.WithValue(ctx, serviceKey{}, s)
}

// ServiceOf is the service the guard let in, nil when none did.
func ServiceOf(ctx context.Context) *Service {
	s, _ := ctx.Value(serviceKey{}).(*Service)
	return s
}

// Resolver looks credentials up in Postgres. It keeps no cache: a revocation holds at once.
type Resolver struct {
	Pool *pgxpool.Pool
	Now  func() time.Time
	// BootstrapDir is SCADBUDDY_SERVICE_BOOTSTRAP_DIR, where a per-machine caller's proof
	// files are (exchange.py BootstrapVerifier). A credential that names a machine passes
	// only while its file is there; with no directory, none passes.
	BootstrapDir string
	// FrontDoor checks Pomerium's signed identity on a request with no session or bearer
	// (#9444, frontdoor.go); nil checks none.
	FrontDoor *FrontDoor

	// mu guards the failed lookups' log (caller.go failed).
	mu       sync.Mutex
	loggedAt time.Time
	unlogged int
}

// Resolve is the service the Authorization header names, or nil. A database that does not
// answer is no service, as gate.py's anonymous caller; Lookup tells that apart.
func (r *Resolver) Resolve(ctx context.Context, authorization string) *Service {
	service, _ := r.Lookup(ctx, authorization)
	return service
}

// Lookup is Resolve with the lookup's error: a database that does not answer is an error,
// not a credential that is not live, so a route can answer 503 and the caller keeps its
// credential (crud.go refusal).
func (r *Resolver) Lookup(ctx context.Context, authorization string) (*Service, error) {
	scheme, bearer, _ := strings.Cut(authorization, " ")
	token := strings.TrimSpace(bearer)
	if !strings.EqualFold(scheme, "bearer") || !tokenPattern.MatchString(token) {
		return nil, nil
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	now := time.Now
	if r.Now != nil {
		now = r.Now
	}
	service, err := r.lookup(ctx, sha256.Sum256([]byte(token)), now().UTC())
	if err != nil {
		slog.WarnContext(ctx, "a service credential could not be looked up", "error", err.Error())
		return nil, err
	}
	return service, nil
}

func (r *Resolver) lookup(ctx context.Context, hash [32]byte, now time.Time) (*Service, error) {
	var (
		id   string
		s    Service
		last *time.Time
	)
	err := r.Pool.QueryRow(ctx,
		`SELECT id, caller, scopes, coalesce(machine, ''), last_used_at FROM service_credentials c
		 WHERE secret_hash = $1 AND revoked_at IS NULL AND expires_at > $2
		   AND NOT EXISTS (SELECT 1 FROM service_caller_suspensions s WHERE s.caller = c.caller)`,
		hash[:], now).Scan(&id, &s.Caller, &s.Scopes, &s.Machine, &last)
	s.ID = id
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if s.Machine != "" && !r.HasProof(s.Caller, s.Machine) {
		// The machine was revoked (its proof file went): refused now and revoked, as
		// service_credentials.py resolve does.
		if _, err := r.Pool.Exec(ctx,
			`UPDATE service_credentials SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL`,
			now, id); err != nil {
			return nil, err
		}
		return nil, nil
	}
	if last == nil || now.Sub(*last) >= touchInterval {
		r.touch(ctx, id, now)
	}
	return &s, nil
}

// touch writes the credential's last use, as service_credentials.py `_touch` does. It never
// refuses the credential and never waits for a lock: concurrent requests on one credential
// all saw the old value, and each UPDATE queued behind the last one's commit until the
// lookups ran out of time and their routes answered 401 (#10433). A row another request is
// writing is skipped, the commit does not wait for the WAL flush (a last use lost in a crash
// costs nothing), and a failure is logged.
func (r *Resolver) touch(ctx context.Context, id string, now time.Time) {
	ctx, cancel := context.WithTimeout(ctx, touchTimeout)
	defer cancel()
	err := pgx.BeginFunc(ctx, r.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SET LOCAL synchronous_commit = off`); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE service_credentials SET last_used_at = $1
			WHERE id = (SELECT id FROM service_credentials WHERE id = $2
			            AND (last_used_at IS NULL OR last_used_at <= $3)
			            FOR UPDATE SKIP LOCKED)`,
			now, id, now.Add(-touchInterval))
		return err
	})
	if err != nil {
		slog.WarnContext(ctx, "a service credential's last use was not written", "error", err.Error())
	}
}

// proofName is the bootstrap proof file of caller's machine, <caller>.<machine>; false when
// caller has no secret per machine or machine is no machine's name (exchange.py
// MACHINE_NAME), so the name never leaves the bootstrap directory.
func proofName(caller, machine string) (string, bool) {
	if !slices.Contains(perMachineCallers, caller) || !machinePattern.MatchString(machine) {
		return "", false
	}
	return caller + "." + machine, true
}

// HasProof says whether the proof file of caller's machine is a regular file in the
// bootstrap directory now (one stat), as exchange.py BootstrapVerifier.has_machine does.
// The file alone decides, not whether this replica read it at start: during a rollout, a
// replica older than the file never revokes the new machine's credentials. With no
// bootstrap directory, no machine has its proof.
func (r *Resolver) HasProof(caller, machine string) bool {
	name, ok := proofName(caller, machine)
	if !ok || r.BootstrapDir == "" {
		return false
	}
	info, err := os.Stat(filepath.Join(r.BootstrapDir, name))
	return err == nil && info.Mode().IsRegular()
}
