package rotator

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// Held names one lease: the row and the lease's epoch.
type Held struct {
	CredentialID string `json:"credential_id"`
	LeaseEpoch   int64  `json:"lease_epoch"`
}

// Lease is POST /leases's lease: the row's facts and the claudeAiOauth login.
type Lease struct {
	Held
	// Epoch is the row's health epoch, which POST /events names.
	Epoch            int
	AccountUUID      *string
	OrganizationUUID *string
	Email            *string
	Login            json.RawMessage
}

// LeaseAnswer is POST /leases's answer: a lease, or none and when one is usable again.
type LeaseAnswer struct {
	Lease      *Lease
	RecoversAt *time.Time
}

// EventBody is POST /events's body.
type EventBody struct {
	MachineID    string  `json:"machine_id"`
	EntryUUID    string  `json:"entry_uuid"`
	SessionID    string  `json:"session_id,omitempty"`
	CredentialID string  `json:"credential_id"`
	Epoch        int     `json:"epoch"`
	Kind         string  `json:"kind"`
	Reason       string  `json:"reason,omitempty"`
	Until        *string `json:"until,omitempty"`
	ResetSource  string  `json:"reset_source,omitempty"`
}

// RotationBody is POST /rotations's body.
type RotationBody struct {
	MachineID        string  `json:"machine_id"`
	ConfigDir        string  `json:"config_dir,omitempty"`
	FromCredentialID *string `json:"from_credential_id,omitempty"`
	ToCredentialID   string  `json:"to_credential_id"`
	Reason           string  `json:"reason"`
	RotatedAt        string  `json:"rotated_at"`
}

// Core is core's fleet-rotator lease, event and rotation routes (#7984, PR #8611; core's
// README, "Area `fleet-logins`").
type Core interface {
	Lease(ctx context.Context, configDir string, replacing *Held) (LeaseAnswer, error)
	// WriteBack, Renew: the row's health epoch after the call.
	WriteBack(ctx context.Context, h Held, login json.RawMessage) (int, error)
	Renew(ctx context.Context, h Held) (int, error)
	Release(ctx context.Context, h Held) error
	// Event: whether core already had the entry.
	Event(ctx context.Context, e EventBody) (bool, error)
	Rotation(ctx context.Context, r RotationBody) error
}

// HTTPCore is Core over the registry client: the same token, base URL and transport.
type HTTPCore struct {
	Client    *registry.Client
	MachineID string
}

type credential struct {
	ID               string  `json:"id"`
	Epoch            int     `json:"epoch"`
	AccountUUID      *string `json:"account_uuid"`
	OrganizationUUID *string `json:"organization_uuid"`
	Email            *string `json:"email"`
}

func leasePath(id string) string { return "/leases/" + url.PathEscape(id) }

// Lease asks for the config dir's lease, or (with replacing) its successor.
func (c *HTTPCore) Lease(ctx context.Context, configDir string, replacing *Held) (LeaseAnswer, error) {
	body := struct {
		MachineID string `json:"machine_id"`
		ConfigDir string `json:"config_dir"`
		Replacing *Held  `json:"replacing,omitempty"`
	}{c.MachineID, configDir, replacing}
	var out struct {
		Lease *struct {
			Credential credential      `json:"credential"`
			LeaseEpoch int64           `json:"lease_epoch"`
			Login      json.RawMessage `json:"login"`
		} `json:"lease"`
		RecoversAt *string `json:"recovers_at"`
	}
	if err := c.Client.Call(ctx, http.MethodPost, "/leases", body, &out); err != nil {
		return LeaseAnswer{}, err
	}
	var ans LeaseAnswer
	if out.RecoversAt != nil {
		if t, ok := parseTime(*out.RecoversAt); ok {
			ans.RecoversAt = &t
		}
	}
	if l := out.Lease; l != nil {
		if l.Credential.ID == "" || len(l.Login) == 0 {
			return LeaseAnswer{}, errors.New("core's lease has no credential id or no login")
		}
		ans.Lease = &Lease{Held: Held{l.Credential.ID, l.LeaseEpoch}, Epoch: l.Credential.Epoch,
			AccountUUID: l.Credential.AccountUUID, OrganizationUUID: l.Credential.OrganizationUUID,
			Email: l.Credential.Email, Login: l.Login}
	}
	return ans, nil
}

// WriteBack seals the live login over the leased row.
func (c *HTTPCore) WriteBack(ctx context.Context, h Held, login json.RawMessage) (int, error) {
	body := struct {
		MachineID  string          `json:"machine_id"`
		LeaseEpoch int64           `json:"lease_epoch"`
		Login      json.RawMessage `json:"login"`
	}{c.MachineID, h.LeaseEpoch, login}
	var out struct {
		Credential credential `json:"credential"`
	}
	err := c.Client.Call(ctx, http.MethodPut, leasePath(h.CredentialID), body, &out)
	return out.Credential.Epoch, err
}

// Renew moves the lease's end on.
func (c *HTTPCore) Renew(ctx context.Context, h Held) (int, error) {
	body := struct {
		MachineID  string `json:"machine_id"`
		LeaseEpoch int64  `json:"lease_epoch"`
	}{c.MachineID, h.LeaseEpoch}
	var out struct {
		Credential credential `json:"credential"`
	}
	err := c.Client.Call(ctx, http.MethodPost, leasePath(h.CredentialID)+"/renew", body, &out)
	return out.Credential.Epoch, err
}

// Release ends the lease.
func (c *HTTPCore) Release(ctx context.Context, h Held) error {
	q := url.Values{"machine_id": {c.MachineID}, "lease_epoch": {strconv.FormatInt(h.LeaseEpoch, 10)}}
	return c.Client.Call(ctx, http.MethodDelete, leasePath(h.CredentialID)+"?"+q.Encode(), nil, nil)
}

// Event records one transcript event.
func (c *HTTPCore) Event(ctx context.Context, e EventBody) (bool, error) {
	e.MachineID = c.MachineID
	var out struct {
		Duplicate bool `json:"duplicate"`
	}
	err := c.Client.Call(ctx, http.MethodPost, "/events", e, &out)
	return out.Duplicate, err
}

// Rotation records one rotation.
func (c *HTTPCore) Rotation(ctx context.Context, r RotationBody) error {
	r.MachineID = c.MachineID
	return c.Client.Call(ctx, http.MethodPost, "/rotations", r, nil)
}

// parseTime reads core's times: RFC 3339, or Python's isoformat with no zone, in UTC.
func parseTime(s string) (time.Time, bool) {
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC(), true
	}
	if t, err := time.ParseInLocation("2006-01-02T15:04:05.999999999", s, time.UTC); err == nil {
		return t, true
	}
	return time.Time{}, false
}

// reasonOf is core's problem reason, or "".
func reasonOf(err error) string {
	var pe *registry.ProblemError
	if errors.As(err, &pe) {
		return pe.Reason
	}
	return ""
}

// transient tells whether a call may succeed when sent again. Only core's refusal (a 4xx
// with a reason, such as 409 lease-stale or not-leased, or a 422) is final; 408, 429,
// unknown-machine (the registry registers the machine again), a 5xx, a route that is not
// there yet, no answer and a token file that does not read are all sent again.
func transient(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, registry.ErrUnknownMachine) {
		return true
	}
	var pe *registry.ProblemError
	if errors.As(err, &pe) {
		return pe.Status >= 500 || pe.Status == http.StatusRequestTimeout || pe.Status == http.StatusTooManyRequests
	}
	return true
}
