package discover

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoginIdentityNamesTheAccountAndTheOrganization(t *testing.T) {
	dir := t.TempDir()
	if got := LoginIdentity(dir); got != "" {
		t.Fatalf("no login: %q", got)
	}
	const a, o = "0B0C0D0E-1111-4222-8333-444455556666", "1b0c0d0e-1111-4222-8333-444455556666"
	for body, want := range map[string]string{
		`{"claudeAiOauth":{"accountUuid":"` + a + `","organizationUuid":"` + o + `"}}`: "0b0c0d0e-1111-4222-8333-444455556666|" + o,
		`{"claudeAiOauth":{"organizationUuid":"` + o + `"}}`:                           "",
	} {
		if err := os.WriteFile(filepath.Join(dir, ".credentials.json"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := LoginIdentity(dir); got != want {
			t.Errorf("%q, want %q", got, want)
		}
	}
}
