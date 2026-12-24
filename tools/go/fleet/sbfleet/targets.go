package sbfleet

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// rotatorPath is caller fleet-rotator's routes, under core's URL.
const rotatorPath = "/api/v1/internal/crud/fleet-rotator"

// RotatorCaller is the caller whose in-cluster credential Targets needs.
const RotatorCaller = "fleet-rotator"

// Target is a GitHub Actions secret that the fleet's rotator keeps set (#8011), as core's
// …/crud/fleet-rotator/targets routes answer it.
type Target struct {
	ID           string       `json:"id"`
	CredentialID *string      `json:"credential_id"`
	GitHub       GitHubTarget `json:"github"`
}

// GitHubTarget is the secret, and what core knows of it.
type GitHubTarget struct {
	Owner string `json:"owner"`
	// Repo is nil for an organisation secret.
	Repo                  *string  `json:"repo"`
	Name                  string   `json:"name"`
	Visibility            *string  `json:"visibility"`
	SelectedRepositoryIDs []int64  `json:"selected_repository_ids"`
	Workflows             []Reader `json:"workflows"`
	// Wants is why the secret needs a credential set, nil when it needs none. Core decides it.
	Wants         *string    `json:"wants"`
	BrokenAt      *time.Time `json:"broken_at"`
	OverwrittenAt *time.Time `json:"overwritten_at"`
}

// Reader is a workflow that reads the secret.
type Reader struct {
	Repo string `json:"repo"`
	File string `json:"file"`
}

// Revealed is a credential core revealed for a target, with its secret, or with none usable
// (Credential nil) when one is again (RecoversAt nil: none recovers on its own).
type Revealed struct {
	Credential *Credential `json:"credential"`
	Epoch      int         `json:"epoch"`
	Reason     string      `json:"reason"`
	Secret     string      `json:"secret"`
	RecoversAt *time.Time  `json:"recovers_at"`
}

// ErrNotWanted says that a target wants no credential any more: it was turned off, stopped, or
// holds a usable one.
var ErrNotWanted = errors.New("the target wants no credential")

// ErrNotClaimed says that this worker's claim of a target ended.
var ErrNotClaimed = errors.New("the target's claim is not this worker's")

// Targets is the in-cluster worker's client of core's target routes. Credential is the one call
// whose answer holds a secret; no error holds one.
type Targets struct {
	c      *client
	worker string
}

// NewTargets returns the client of worker (a random id of 16 to 64 characters of the process) at
// core's URL. token returns a `fleet-rotator` credential that names no machine.
func NewTargets(coreURL string, token func() (string, error), worker string, opts ...Option) *Targets {
	c := newClient(coreURL, token, requestTimeout, opts)
	c.base = strings.TrimRight(coreURL, "/") + rotatorPath
	return &Targets{c: c, worker: worker}
}

func (t *Targets) call(ctx context.Context, method, route string, body map[string]any, out any) error {
	body["worker"] = t.worker
	err := t.c.do(ctx, method, "/targets"+route, body, out)
	var refused *statusError
	if errors.As(err, &refused) {
		switch refused.reason {
		case "not-wanted":
			return errors.Join(ErrNotWanted, err)
		case "not-claimed":
			return errors.Join(ErrNotClaimed, err)
		}
	}
	return err
}

func (t *Targets) one(ctx context.Context, method, id, action string, body map[string]any) (Target, error) {
	var out struct {
		Target Target `json:"target"`
	}
	err := t.call(ctx, method, "/"+url.PathEscape(id)+"/"+action, body, &out)
	return out.Target, err
}

// Claim claims each target that is on and that no other worker holds, and answers this worker's.
func (t *Targets) Claim(ctx context.Context) ([]Target, error) {
	var out struct {
		Targets []Target `json:"targets"`
	}
	err := t.call(ctx, http.MethodPost, "/claims", map[string]any{}, &out)
	return out.Targets, err
}

// Credential asks core for the credential the target is to be set to.
func (t *Targets) Credential(ctx context.Context, id string) (Revealed, error) {
	var out Revealed
	err := t.call(ctx, http.MethodPost, "/"+url.PathEscape(id)+"/credential", map[string]any{}, &out)
	return out, err
}

// Record tells core that the revealed credential is the secret's value, written at updatedAt by
// GitHub's clock.
func (t *Targets) Record(ctx context.Context, id string, set Revealed, updatedAt time.Time) (Target, error) {
	return t.one(ctx, http.MethodPut, id, "credential", map[string]any{"credential_id": set.Credential.ID,
		"epoch": set.Epoch, "secret_updated_at": updatedAt.UTC().Format(time.RFC3339Nano)})
}

// Observed tells core the secret's updated_at at GitHub now, nil when the secret does not exist.
func (t *Targets) Observed(ctx context.Context, id string, updatedAt *time.Time) (Target, error) {
	var at any
	if updatedAt != nil {
		at = updatedAt.UTC().Format(time.RFC3339Nano)
	}
	return t.one(ctx, http.MethodPost, id, "observed", map[string]any{"secret_updated_at": at})
}

// Failed tells core that a call to GitHub for the target failed. lost says that the App's
// installation does not cover the target.
func (t *Targets) Failed(ctx context.Context, id, message string, lost bool) (Target, error) {
	return t.one(ctx, http.MethodPost, id, "failed", map[string]any{"error": message, "lost": lost})
}

// Installation tells core that the GitHub App lost or gained repos of owner, or with repos nil the
// whole account (caller `fleet`'s POST …/fleet/targets/installation).
func (r *Registry) Installation(ctx context.Context, owner string, repos []string, lost bool) error {
	return r.c.do(ctx, http.MethodPost, "/targets/installation",
		map[string]any{"owner": owner, "repos": repos, "lost": lost}, nil)
}
