package sbfleet

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// Rotation is a rotation of one config dir of a machine, from one login to another, with its
// check (#8693; core's GET …/crud/fleet/rotations). FromCredential and ToCredential are nil
// when the id is nil or names a credential that no longer exists.
type Rotation struct {
	ID               string          `json:"id"`
	MachineID        string          `json:"machine_id"`
	Machine          RotationMachine `json:"machine"`
	ConfigDir        *string         `json:"config_dir"`
	FromCredentialID *string         `json:"from_credential_id"`
	ToCredentialID   *string         `json:"to_credential_id"`
	FromCredential   *Credential     `json:"from_credential"`
	ToCredential     *Credential     `json:"to_credential"`
	Reason           string          `json:"reason"`
	RotatedAt        time.Time       `json:"rotated_at"`
	Sessions         []RotationCheck `json:"sessions"`
	VerifiedAt       *time.Time      `json:"verified_at"`
	CreatedAt        time.Time       `json:"created_at"`
	UpdatedAt        time.Time       `json:"updated_at"`
}

// RotationMachine names a rotation's machine.
type RotationMachine struct {
	ID       string `json:"id"`
	Hostname string `json:"hostname"`
}

// RotationCheck is one told session's result.
type RotationCheck struct {
	SessionID string     `json:"session_id"`
	Result    string     `json:"result"`
	At        *time.Time `json:"at"`
}

// Rotations is up to limit rotations, the newest first, after the rotation after (empty for
// the first page), of machine (empty for every machine), and whether more wait. A limit of 0
// is core's default (50); core gives at most 200. An after that names no rotation is
// fleetchat.ErrUnknownRotation.
func (r *Registry) Rotations(ctx context.Context, limit int, after, machine string) ([]Rotation, bool, error) {
	query := url.Values{}
	if limit > 0 {
		query.Set("limit", strconv.Itoa(limit))
	}
	if after != "" {
		query.Set("after", after)
	}
	if machine != "" {
		query.Set("machine_id", machine)
	}
	route := "/rotations"
	if len(query) > 0 {
		route += "?" + query.Encode()
	}
	var out struct {
		Rotations []Rotation `json:"rotations"`
		More      bool       `json:"more"`
	}
	if err := r.c.do(ctx, http.MethodGet, route, nil, &out); err != nil {
		return nil, false, err
	}
	return out.Rotations, out.More, nil
}

// ChatRotations is r as fleetchat's Rotations: the view of GET /api/rotations. It copies only
// the fields fleetchat shows; a credential id that names no credential is a CredentialInfo
// with that id alone.
func ChatRotations(r *Registry) fleetchat.Rotations { return chatRotations{r} }

type chatRotations struct{ r *Registry }

func (c chatRotations) Rotations(ctx context.Context, q fleetchat.RotationsQuery) ([]fleetchat.RotationInfo, bool, error) {
	list, more, err := c.r.Rotations(ctx, q.Limit, q.After, q.MachineID)
	if err != nil {
		return nil, false, err
	}
	out := make([]fleetchat.RotationInfo, 0, len(list))
	for _, o := range list {
		info := fleetchat.RotationInfo{
			ID: o.ID, Machine: fleetchat.RotationMachine{ID: o.Machine.ID, Hostname: o.Machine.Hostname},
			ConfigDir: o.ConfigDir, From: credentialInfo(o.FromCredentialID, o.FromCredential),
			To: credentialInfo(o.ToCredentialID, o.ToCredential), Reason: o.Reason, RotatedAt: o.RotatedAt,
			VerifiedAt: o.VerifiedAt, Sessions: make([]fleetchat.RotationCheck, 0, len(o.Sessions)),
		}
		for _, s := range o.Sessions {
			info.Sessions = append(info.Sessions, fleetchat.RotationCheck{SessionID: s.SessionID, Result: s.Result, At: s.At})
		}
		out = append(out, info)
	}
	return out, more, nil
}

func credentialInfo(id *string, c *Credential) *fleetchat.CredentialInfo {
	switch {
	case c != nil:
		return &fleetchat.CredentialInfo{ID: c.ID, Name: c.Name, Kind: c.Kind, Last4: c.Last4}
	case id != nil:
		return &fleetchat.CredentialInfo{ID: *id}
	}
	return nil
}
