package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// agentCredential is a live exchanged credential of the agent, never used; it answers the
// token and the row's id.
func agentCredential(t *testing.T, pool *pgxpool.Pool) (token, id string) {
	t.Helper()
	raw, secret := make([]byte, 8), make([]byte, 32)
	_, _ = rand.Read(raw)
	_, _ = rand.Read(secret)
	id = hex.EncodeToString(raw)
	token = "sbsvc_" + id + "." + base64.RawURLEncoding.EncodeToString(secret)
	hash := sha256.Sum256([]byte(token))
	if _, err := pool.Exec(context.Background(),
		`INSERT INTO service_credentials (id, caller, scopes, secret_hash, expires_at, proof)
		 VALUES ($1, 'agent', '{crud.agent}', $2, now() + interval '15 minutes', 'bootstrap')`,
		id, hash[:]); err != nil {
		t.Fatal(err)
	}
	return token, id
}

// A credential whose row another request is writing passes at once: its last use is not
// waited for (#10433).
func TestACredentialBeingTouchedPassesAtOnce(t *testing.T) {
	pool := testdb.New(t)
	r := &Resolver{Pool: pool}
	token, id := agentCredential(t, pool)
	ctx := context.Background()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM service_credentials WHERE id = $1 FOR UPDATE`, id); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	s, err := r.Lookup(ctx, "Bearer "+token)
	if err != nil || s == nil || s.Caller != "agent" {
		t.Fatalf("a locked credential is %v, %v", s, err)
	}
	if took := time.Since(start); took > touchTimeout/2 {
		t.Errorf("the lookup waited %v for the row's lock", took)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	// Unlocked, the next lookup records the use.
	if s := r.Resolve(ctx, "Bearer "+token); s == nil {
		t.Fatal("the credential is refused")
	}
	var used bool
	if err := pool.QueryRow(ctx,
		`SELECT last_used_at IS NOT NULL FROM service_credentials WHERE id = $1`, id).Scan(&used); err != nil {
		t.Fatal(err)
	}
	if !used {
		t.Error("the use was not recorded")
	}
}

// A lookup the database does not answer is an error, not a credential that is not live.
func TestALookupThatFailsIsAnError(t *testing.T) {
	pool := testdb.New(t)
	r := &Resolver{Pool: pool}
	token, _ := agentCredential(t, pool)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if s, err := r.Lookup(ctx, "Bearer "+token); err == nil || s != nil {
		t.Fatalf("a lookup on a cancelled context is %v, %v", s, err)
	}
	if s, err := r.Lookup(context.Background(), "Bearer "+token); err != nil || s == nil {
		t.Fatalf("the credential is %v, %v", s, err)
	}
}
