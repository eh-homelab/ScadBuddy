package devices

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// heartbeat is the device's POST every 30 s: Authenticate has moved its token's expiry and
// its last_seen_at already. Its body {"foreground": bool} says whether the app is in front
// (#8574); an empty body is in front, as the app sent before it kept a socket behind. A call
// goes only to a device in front in the last OnlineWindow (front_at).
func (s *Store) heartbeat(r *http.Request, d Device) (any, error) {
	front := true
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, httpx.WithReason(http.StatusRequestEntityTooLarge, "A heartbeat is a small body.", "body_too_large")
	}
	if len(bytes.TrimSpace(raw)) > 0 {
		var body struct {
			Foreground *bool `json:"foreground"`
		}
		if json.Unmarshal(raw, &body) != nil || body.Foreground == nil {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "foreground"},
				Msg: "foreground is true or false"})
		}
		front = *body.Foreground
	}
	if _, err := s.Pool.Exec(r.Context(), `UPDATE devices SET front_at = CASE WHEN $2 THEN $3::timestamptz END
		WHERE id = $1::uuid`, d.ID, front, s.now()); err != nil {
		return nil, err
	}
	return &crud.Reply{Status: http.StatusNoContent}, nil
}

// DeviceOf is the device a realtime handshake's token names (realtime.DeviceTokens): its
// expiry moves, as at every device request.
func (s *Store) DeviceOf(ctx context.Context, authorization string) (string, error) {
	d, err := s.Authenticate(ctx, authorization)
	return d.ID, err
}

// CallVisible says whether principal owns the device of the call, or made the call: who may
// follow the call's events on the realtime socket.
func (s *Store) CallVisible(ctx context.Context, call, principal string) bool {
	if !crud.IsUUID(call) {
		return false
	}
	var owner, caller, kind string
	err := s.Pool.QueryRow(ctx, `SELECT d.owner, c.caller, c.caller_kind FROM device_calls c
		JOIN devices d ON d.id = c.device_id WHERE c.id = $1::uuid`, call).Scan(&owner, &caller, &kind)
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) {
			logFailed(ctx, "could not read who may follow a call", err)
		}
		return false
	}
	// A socket is a person's (a cookie or a person's token): the person rule of getCall.
	return visibleTo(owner, caller, kind, "", principal)
}
