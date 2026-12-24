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

// Service is the caller a live service credential names.
type Service struct {
	// ID is the credential's id (models.py Service.credential_id).
	ID     string
	Caller string
	Scopes []string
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
		`SELECT id, caller, scopes, last_used_at FROM service_credentials c
		 WHERE secret_hash = $1 AND revoked_at IS NULL AND expires_at > $2
		   AND NOT EXISTS (SELECT 1 FROM service_caller_suspensions s WHERE s.caller = c.caller)
		   -- A retired machine proof (#8367): the caller is the in-cluster worker's alone now.
		   AND NOT (caller = 'fleet-rotator' AND proof = 'bootstrap')`,
		hash[:], now).Scan(&id, &s.Caller, &s.Scopes, &last)
	s.ID = id
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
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
