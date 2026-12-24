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

// Held names what a config dir holds: a lease (the row and the lease's epoch), or a shared use
// of the row (Shared, with the dir; no lease epoch). A lease is optional (owner, 2026-11-28:
// "login is shared across machines. we try to lease, but we fall back to a working one. a lease
// should be optional").
type Held struct {
	CredentialID string `json:"credential_id"`
	LeaseEpoch   int64  `json:"lease_epoch"`
	Shared       bool   `json:"shared,omitempty"`
	ConfigDir    string `json:"config_dir,omitempty"`
}

// Lease is POST /leases's answer when it names a login: the row's facts and the claudeAiOauth
// login, as a lease or as a shared use (Held.Shared).
type Lease struct {
	Held
	// Epoch is the row's health epoch, which POST /events names.
	Epoch            int
	AccountUUID      *string
	OrganizationUUID *string
	Email            *string
	// Login is nil in an adoption's answer, and when Withheld.
	Login json.RawMessage
	// Withheld: core holds the row for the dir, but the row (or its account) is disabled or
	// cooling down, so the answer has no login. LeaseAnswer.RecoversAt says when it is usable
	// again (nil when disabled). A withheld answer takes nothing new: it names a holding the dir
	// already had, or the one an adoption took (#8751).
	Withheld bool
}

// LeaseAnswer is POST /leases's answer: a lease or a shared use, or none and when one is usable
// again.
type LeaseAnswer struct {
	Lease      *Lease
	RecoversAt *time.Time
	// Locked: a person locked the machine (#11538), so core gives the dir no other login.
	Locked bool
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
	// HoldsSHA256 is the SHA-256 of the refresh token in the dir: a shared use's permanent
	// failure disables the row only from the stored login (else 409 stale-copy).
	HoldsSHA256 string `json:"holds_sha256,omitempty"`
	// ConfigDir is the dir whose transcript has the entry, as POST /leases names it: core
	// applies a lease's or a shared use's rules by what that dir holds (#8611). Without it,
	// core applies the shared rules to a machine with any shared use of the row. A held failure
	// from a state file written before this field has none and is sent without it.
	ConfigDir string `json:"config_dir,omitempty"`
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
	// Lease asks for what the config dir holds, or (with replacing) its successor. Asked again,
	// core answers what the dir holds with the row's current login, or with none (Withheld)
	// while that row is disabled or cooling down.
	Lease(ctx context.Context, configDir string, replacing *Held) (LeaseAnswer, error)
	// LeaseChosen is Lease for the login a person chose for the machine (#11537): 409 not-chosen when
	// that is no longer their waiting choice, 409 login-unusable when it is gone or disabled by now.
	LeaseChosen(ctx context.Context, configDir string, replacing *Held, chosen string) (LeaseAnswer, error)
	// Holding asks only for what the config dir holds, with the row's current login, and takes
	// nothing new: a dir that holds nothing is 409 holds-nothing (#8751).
	Holding(ctx context.Context, configDir string) (LeaseAnswer, error)
	// Adopt takes the row whose stored refresh token has the SHA-256 holds, for a dir that
	// already holds that login (409 not-held otherwise). Its answer has no login.
	Adopt(ctx context.Context, configDir, holds string) (LeaseAnswer, error)
	// WriteBack, Renew: the row's health epoch after the call. A shared use's write-back names
	// previous, the SHA-256 of the refresh token it replaced; a shared use is never renewed.
	WriteBack(ctx context.Context, h Held, login json.RawMessage, previous string) (int, error)
	Renew(ctx context.Context, h Held) (int, error)
	Release(ctx context.Context, h Held) error
	// Event: whether core already had the entry.
	Event(ctx context.Context, e EventBody) (bool, error)
	// Rotation records a rotation and answers its id.
	Rotation(ctx context.Context, r RotationBody) (string, error)
	// PutRotation writes the rotation's check whole (#7990): each told session's result, and
	// verified_at once one passed.
	PutRotation(ctx context.Context, id string, sessions []Told, verifiedAt *time.Time) error
	// Continue asks core to tell the rotation's pending sessions to continue: core posts its
	// fixed text from the virtual sender rotator, and marks a session with no fleet agent
	// unreachable. It answers the rotation's sessions and the ones told.
	Continue(ctx context.Context, id string) (ContinueAnswer, error)
	// Capture stores a dir's login that is not in the pool, bound to this machine (#9063): the
	// row's id and what core did. Core answers 409 capture-off while its setting is off.
	Capture(ctx context.Context, b CaptureBody) (string, string, error)
}

// Told is one session of a rotation's check: its result (pending, passed, failed, no-answer
// or unreachable) and when it was set (RFC 3339), as core keeps it.
type Told struct {
	SessionID string  `json:"session_id"`
	Result    string  `json:"result"`
	At        *string `json:"at"`
}

// ContinueAnswer is POST /rotations/{id}/continue's answer: the rotation's sessions after the
// call, and the session ids that got the message.
type ContinueAnswer struct {
	Sessions []Told
	Told     []string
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

// replacingBody is POST /leases's replacing: a lease with its epoch, a shared use with none.
type replacingBody struct {
	CredentialID string `json:"credential_id"`
	LeaseEpoch   *int64 `json:"lease_epoch,omitempty"`
}

// Lease asks for the config dir's lease or shared use, or (with replacing) its successor.
func (c *HTTPCore) Lease(ctx context.Context, configDir string, replacing *Held) (LeaseAnswer, error) {
	return c.LeaseChosen(ctx, configDir, replacing, "")
}

// LeaseChosen asks for the login a person chose, in place of the one the dir holds (replacing).
func (c *HTTPCore) LeaseChosen(ctx context.Context, configDir string, replacing *Held, chosen string) (LeaseAnswer, error) {
	body := struct {
		MachineID string         `json:"machine_id"`
		ConfigDir string         `json:"config_dir"`
		Replacing *replacingBody `json:"replacing,omitempty"`
		Chosen    string         `json:"chosen,omitempty"`
	}{MachineID: c.MachineID, ConfigDir: configDir, Chosen: chosen}
	if replacing != nil {
		body.Replacing = &replacingBody{CredentialID: replacing.CredentialID}
		if !replacing.Shared {
			epoch := replacing.LeaseEpoch
			body.Replacing.LeaseEpoch = &epoch
		}
	}
	return c.lease(ctx, configDir, body, false)
}

// Holding asks for the config dir's lease or shared use with holding_only. A core that takes no
// holding_only yet (before #8751) refuses it with a 422 that names the field; the ask is then
// sent again as a plain Lease, which may take a new login when the dir holds none.
func (c *HTTPCore) Holding(ctx context.Context, configDir string) (LeaseAnswer, error) {
	body := struct {
		MachineID   string `json:"machine_id"`
		ConfigDir   string `json:"config_dir"`
		HoldingOnly bool   `json:"holding_only"`
	}{c.MachineID, configDir, true}
	ans, err := c.lease(ctx, configDir, body, false)
	if refusesField(err, "holding_only") {
		return c.Lease(ctx, configDir, nil)
	}
	return ans, err
}

// Adopt proves the dir holds a pool login (the SHA-256 of its refresh token, never the token)
// and takes its row. Core answers no login.
func (c *HTTPCore) Adopt(ctx context.Context, configDir, holds string) (LeaseAnswer, error) {
	body := struct {
		MachineID   string `json:"machine_id"`
		ConfigDir   string `json:"config_dir"`
		HoldsSHA256 string `json:"holds_sha256"`
	}{c.MachineID, configDir, holds}
	return c.lease(ctx, configDir, body, true)
}

func (c *HTTPCore) lease(ctx context.Context, configDir string, body any, adopting bool) (LeaseAnswer, error) {
	type part struct {
		Credential credential      `json:"credential"`
		LeaseEpoch int64           `json:"lease_epoch"`
		Login      json.RawMessage `json:"login"`
	}
	// The answer's mode is not read: lease and shared say the same.
	var out struct {
		Lease      *part   `json:"lease"`
		Shared     *part   `json:"shared"`
		RecoversAt *string `json:"recovers_at"`
		Withheld   bool    `json:"withheld"`
		Locked     bool    `json:"locked"`
	}
	if err := c.Client.Call(ctx, http.MethodPost, "/leases", body, &out); err != nil {
		return LeaseAnswer{}, err
	}
	ans := LeaseAnswer{Locked: out.Locked}
	if out.RecoversAt != nil {
		if t, ok := parseTime(*out.RecoversAt); ok {
			ans.RecoversAt = &t
		}
	}
	p, shared := out.Lease, false
	if p == nil && out.Shared != nil {
		p, shared = out.Shared, true
	}
	if p != nil {
		if string(p.Login) == "null" {
			p.Login = nil
		}
		if p.Credential.ID == "" {
			return LeaseAnswer{}, errors.New("core's lease has no credential id")
		}
		h := Held{CredentialID: p.Credential.ID, LeaseEpoch: p.LeaseEpoch}
		if shared {
			h = Held{CredentialID: p.Credential.ID, Shared: true, ConfigDir: configDir}
		}
		ans.Lease = &Lease{Held: h, Epoch: p.Credential.Epoch,
			AccountUUID: p.Credential.AccountUUID, OrganizationUUID: p.Credential.OrganizationUUID,
			Email: p.Credential.Email, Login: p.Login,
			// A core before #8751 sends no withheld: a lease with no login is one, and an adoption
			// is never marked.
			Withheld: out.Withheld || (len(p.Login) == 0 && !adopting)}
	}
	return ans, nil
}

// WriteBack seals the live login over the row: a lease's at its epoch, a shared use's only over
// the stored login it replaced (previous) and only when it is later (else 409 older-login).
func (c *HTTPCore) WriteBack(ctx context.Context, h Held, login json.RawMessage, previous string) (int, error) {
	body := struct {
		MachineID  string          `json:"machine_id"`
		LeaseEpoch *int64          `json:"lease_epoch,omitempty"`
		ConfigDir  string          `json:"config_dir,omitempty"`
		Previous   string          `json:"previous_sha256,omitempty"`
		Login      json.RawMessage `json:"login"`
	}{MachineID: c.MachineID, Login: login}
	if h.Shared {
		body.ConfigDir, body.Previous = h.ConfigDir, previous
	} else {
		epoch := h.LeaseEpoch
		body.LeaseEpoch = &epoch
	}
	var out struct {
		Credential credential `json:"credential"`
	}
	err := c.Client.Call(ctx, http.MethodPut, leasePath(h.CredentialID), body, &out)
	return out.Credential.Epoch, err
}

// Renew moves the lease's end on. A shared use has none: its machine's registry PUT keeps it.
func (c *HTTPCore) Renew(ctx context.Context, h Held) (int, error) {
	if h.Shared {
		return 0, errors.New("a shared use is not renewed")
	}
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

// Release ends the lease, or the dir's shared use.
func (c *HTTPCore) Release(ctx context.Context, h Held) error {
	q := url.Values{"machine_id": {c.MachineID}, "lease_epoch": {strconv.FormatInt(h.LeaseEpoch, 10)}}
	if h.Shared {
		q = url.Values{"machine_id": {c.MachineID}, "config_dir": {h.ConfigDir}}
	}
	return c.Client.Call(ctx, http.MethodDelete, leasePath(h.CredentialID)+"?"+q.Encode(), nil, nil)
}

// Event records one transcript event. A core that takes no config_dir yet (before #8611)
// refuses it with a 422 that names the field; the event is then sent again without it.
func (c *HTTPCore) Event(ctx context.Context, e EventBody) (bool, error) {
	e.MachineID = c.MachineID
	var out struct {
		Duplicate bool `json:"duplicate"`
	}
	err := c.Client.Call(ctx, http.MethodPost, "/events", e, &out)
	if e.ConfigDir != "" && refusesField(err, "config_dir") {
		e.ConfigDir = ""
		err = c.Client.Call(ctx, http.MethodPost, "/events", e, &out)
	}
	return out.Duplicate, err
}

// refusesField tells whether err is a 422 that names the body's field name.
func refusesField(err error, name string) bool {
	var pe *registry.ProblemError
	if !errors.As(err, &pe) || pe.Status != http.StatusUnprocessableEntity {
		return false
	}
	for _, is := range pe.Issues {
		if len(is.Loc) == 2 && is.Loc[0] == "body" && is.Loc[1] == name {
			return true
		}
	}
	return false
}

// Rotation records one rotation and answers its id.
func (c *HTTPCore) Rotation(ctx context.Context, r RotationBody) (string, error) {
	r.MachineID = c.MachineID
	var out struct {
		ID string `json:"id"`
	}
	err := c.Client.Call(ctx, http.MethodPost, "/rotations", r, &out)
	return out.ID, err
}

func rotationPath(id string) string { return "/rotations/" + url.PathEscape(id) }

// PutRotation writes the rotation's check.
func (c *HTTPCore) PutRotation(ctx context.Context, id string, sessions []Told, verifiedAt *time.Time) error {
	body := struct {
		Sessions   []Told  `json:"sessions"`
		VerifiedAt *string `json:"verified_at"`
	}{Sessions: sessions}
	if verifiedAt != nil {
		s := verifiedAt.UTC().Format(time.RFC3339Nano)
		body.VerifiedAt = &s
	}
	return c.Client.Call(ctx, http.MethodPut, rotationPath(id), body, nil)
}

// RemoteControlResult is what fleetd typed into one live session of a rotated dir (#9413):
// Result is sent, not-in-tmux or failed.
type RemoteControlResult struct {
	SessionID string  `json:"session_id"`
	Result    string  `json:"result"`
	At        *string `json:"at"`
}

// RemoteControlCore is core's route for a rotation's Remote Control results.
type RemoteControlCore interface {
	PutRemoteControl(ctx context.Context, id string, results []RemoteControlResult) error
}

// PutRemoteControl records the rotation's Remote Control results.
func (c *HTTPCore) PutRemoteControl(ctx context.Context, id string, results []RemoteControlResult) error {
	body := struct {
		Sessions []RemoteControlResult `json:"sessions"`
	}{results}
	return c.Client.Call(ctx, http.MethodPut, rotationPath(id)+"/remote-control", body, nil)
}

// Continue asks core to tell the rotation's pending sessions to continue.
func (c *HTTPCore) Continue(ctx context.Context, id string) (ContinueAnswer, error) {
	var out struct {
		Rotation struct {
			Sessions []Told `json:"sessions"`
		} `json:"rotation"`
		Told []struct {
			SessionID string `json:"session_id"`
		} `json:"told"`
	}
	body := struct {
		MachineID string `json:"machine_id"`
	}{c.MachineID}
	err := c.Client.Call(ctx, http.MethodPost, rotationPath(id)+"/continue", body, &out)
	ans := ContinueAnswer{Sessions: out.Rotation.Sessions}
	for _, t := range out.Told {
		ans.Told = append(ans.Told, t.SessionID)
	}
	return ans, err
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

// mayHaveReached tells whether a failed call may have reached core and changed what it holds:
// a 5xx, 408 or 429, a request sent with no reply, or a 2xx whose answer does not decode. A
// call that failed before it was sent (registry.ErrNotSent, such as a token file that does not
// read), unknown-machine, a route that is not there and core's refusal did not.
func mayHaveReached(err error) bool {
	if err == nil || errors.Is(err, registry.ErrNotSent) || errors.Is(err, registry.ErrUnknownMachine) ||
		errors.Is(err, registry.ErrRouteMissing) {
		return false
	}
	var pe *registry.ProblemError
	if errors.As(err, &pe) {
		return pe.Status >= 500 || pe.Status == http.StatusRequestTimeout || pe.Status == http.StatusTooManyRequests
	}
	return true
}
