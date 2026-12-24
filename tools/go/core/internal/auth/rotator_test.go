package auth

import (
	"context"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// A `fleet-rotator` credential of a bootstrap secret was a machine's (#8003, retired by #8367). The
// caller is the in-cluster worker's now, which opens logins, so core refuses one that is still
// live, also before the API has run the migration that revokes it.
func TestARotatorCredentialOfABootstrapSecretIsRefused(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx,
		`ALTER TABLE service_credentials DROP CONSTRAINT service_credentials_no_rotator_secret`); err != nil {
		t.Fatal(err)
	}
	r := &Resolver{Pool: pool}
	token, id := agentCredential(t, pool)
	for caller, live := range map[string]bool{"fleet": true, "fleet-rotator": false} {
		if _, err := pool.Exec(ctx, `UPDATE service_credentials SET caller = $1 WHERE id = $2`, caller, id); err != nil {
			t.Fatal(err)
		}
		if got := r.Resolve(ctx, "Bearer "+token); (got != nil) != live {
			t.Errorf("the bootstrap credential of %s is %v", caller, got)
		}
	}
}
