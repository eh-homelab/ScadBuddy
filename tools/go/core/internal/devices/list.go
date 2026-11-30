package devices

import (
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// Listed is one device in GET /api/v1/devices. ExpiresAt and HardCapAt are its live token's.
type Listed struct {
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Model        string     `json:"model"`
	AppVersion   string     `json:"app_version"`
	Capabilities []string   `json:"capabilities"`
	CreatedAt    crud.Time  `json:"created_at"`
	LastSeenAt   *crud.Time `json:"last_seen_at"`
	// Online says whether the device made a request in the last OnlineWindow (last_seen_at)
	// with a live token, in front or behind.
	Online bool `json:"online"`
	// InFront says whether the device is online and the app said it was in front in the last
	// OnlineWindow (front_at). A phone online but not in front is listening behind.
	InFront bool `json:"in_front"`
	// Callable says whether a call to the device would go through now: the call route's own
	// rule (Store.callable), so a device not callable gets 409 offline (#8772).
	Callable  bool       `json:"callable"`
	ExpiresAt *crud.Time `json:"expires_at"`
	HardCapAt *crud.Time `json:"hard_cap_at"`
	// TasksEnabled and Places are the device's flow questions switch and the task places it
	// follows, none meaning every place (#8574).
	TasksEnabled bool     `json:"tasks_enabled"`
	Places       []string `json:"places"`
}

const listMax = 100

// list is the caller's own devices that are not revoked, the newest first. A delegate
// service (the assistant, a flow) lists the devices of the person it names in
// ?on_behalf_of=, as it names that person in a call.
func (s *Store) list(r *http.Request) (any, error) {
	kind, who, err := s.viewer(r)
	if err != nil {
		return nil, err
	}
	if kind != "" && who == "" {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "on_behalf_of"}, Msg: "Field required"})
	}
	return s.listed(r, who, "")
}

// listed is who's devices, or the one id names ("" for all).
func (s *Store) listed(r *http.Request, who, id string) (any, error) {
	rows, err := s.Pool.Query(r.Context(), `SELECT d.id::text, d.name, d.model, d.app_version, d.capabilities,
		d.created_at, d.last_seen_at, d.front_at, t.expires_at, t.hard_cap_at, d.tasks_enabled, d.places
		FROM devices d LEFT JOIN LATERAL (SELECT expires_at, hard_cap_at FROM device_tokens
			WHERE device_id = d.id AND revoked_at IS NULL AND expires_at > $2 AND hard_cap_at > $2
			ORDER BY expires_at DESC LIMIT 1) t ON true
		WHERE d.owner = $1 AND d.revoked_at IS NULL AND ($4 = '' OR d.id::text = $4)
		ORDER BY d.created_at DESC, d.id LIMIT $3`,
		who, s.now(), listMax, id)
	if err != nil {
		return nil, err
	}
	out := []Listed{}
	var (
		l                             Listed
		created                       time.Time
		seen, front, expires, hardCap *time.Time
	)
	_, err = pgx.ForEachRow(rows, []any{&l.ID, &l.Name, &l.Model, &l.AppVersion, &l.Capabilities,
		&created, &seen, &front, &expires, &hardCap, &l.TasksEnabled, &l.Places}, func() error {
		l.CreatedAt, l.LastSeenAt, l.ExpiresAt, l.HardCapAt = crud.Time(created), crud.TimeOf(seen),
			crud.TimeOf(expires), crud.TimeOf(hardCap)
		l.Online = expires != nil && s.online(seen)
		l.InFront = l.Online && s.online(front)
		l.Callable = s.callable(front)
		l.Capabilities, l.Places = slices.Clone(l.Capabilities), slices.Clone(l.Places)
		if l.Places == nil {
			l.Places = []string{}
		}
		out = append(out, l)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if id != "" {
		if len(out) == 0 {
			return nil, notFound("device")
		}
		return out[0], nil
	}
	return map[string]any{"devices": out}, nil
}

const (
	// placesMax and placeMax bound a device's task places.
	placesMax = 20
	placeMax  = 100
)

// controlChar is a character a task's place may not hold (tasks.place's CHECK).
var controlChar = regexp.MustCompile(`[\x00-\x1f\x7f-\x9f]`)

// patch is PATCH /api/v1/devices/{id}: the owner turns the device's flow questions on or off
// and sets the places it follows (#8574). A field left out stays. It answers the device.
func (s *Store) patch(r *http.Request) (any, error) {
	id := r.PathValue("id")
	if !crud.IsUUID(id) {
		return nil, notFound("device")
	}
	var body struct {
		TasksEnabled *bool     `json:"tasks_enabled"`
		Places       *[]string `json:"places"`
	}
	d := json.NewDecoder(r.Body)
	d.DisallowUnknownFields()
	if err := d.Decode(&body); err != nil || d.More() {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body"},
			Msg: "the body is {tasks_enabled?: boolean, places?: [text]}"})
	}
	var places []string
	if body.Places != nil {
		if len(*body.Places) > placesMax {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "places"}, Msg: "at most 20 places"})
		}
		places = []string{}
		for i, p := range *body.Places {
			p = strings.TrimSpace(p)
			if p == "" || utf8.RuneCountInString(p) > placeMax || controlChar.MatchString(p) {
				return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "places", strconv.Itoa(i)},
					Msg: "a place is 1 to 100 characters, no control character"})
			}
			// As a task's place is kept: a location's code as L-7.
			if p = bus.FoldedPlace(p); !slices.Contains(places, p) {
				places = append(places, p)
			}
		}
	}
	tag, err := s.Pool.Exec(r.Context(), `UPDATE devices SET tasks_enabled = coalesce($3, tasks_enabled),
		places = coalesce($4::text[], places) WHERE id = $1::uuid AND owner = $2 AND revoked_at IS NULL`,
		id, principal(r.Context()), body.TasksEnabled, places)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, notFound("device")
	}
	return s.listed(r, principal(r.Context()), id)
}

// revoke ends a pairing at once: the device and its tokens are revoked, its open calls end
// offline, and device.revoked closes its realtime socket on every pod.
func (s *Store) revoke(r *http.Request) (any, error) {
	id := r.PathValue("id")
	if !crud.IsUUID(id) {
		return nil, notFound("device")
	}
	ctx := r.Context()
	now := s.now()
	var ended []string
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE devices SET revoked_at = $3 WHERE id = $1::uuid AND owner = $2
			AND revoked_at IS NULL`, id, principal(ctx), now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return notFound("device")
		}
		if _, err := tx.Exec(ctx, `UPDATE device_tokens SET revoked_at = $2 WHERE device_id = $1::uuid
			AND revoked_at IS NULL`, id, now); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `UPDATE device_calls SET outcome = 'offline', ended_at = $2
			WHERE device_id = $1::uuid AND outcome IS NULL RETURNING id::text`, id, now)
		if err != nil {
			return err
		}
		if ended, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
			return err
		}
		// An ended call's approval can do nothing now: it leaves the pending actions.
		if _, err := tx.Exec(ctx, `UPDATE ai_approvals SET decision = 'cancelled', decided_at = $2
			WHERE decision IS NULL AND id IN (SELECT approval_id FROM device_calls
				WHERE id = ANY($1::uuid[]) AND approval_id IS NOT NULL)`, ended, now); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE ai_approvals SET revoked_at = $2
			WHERE decision = 'approved' AND consumed_at IS NULL AND revoked_at IS NULL AND id IN (
				SELECT approval_id FROM device_calls WHERE id = ANY($1::uuid[]) AND approval_id IS NOT NULL)`, ended, now)
		return err
	})
	if err != nil {
		return nil, err
	}
	bus.Publish(ctx, s.Pool, "device.revoked", httpx.Field{Key: "device", Value: id},
		httpx.Field{Key: "topics", Value: []string{"device:" + id}})
	for _, call := range ended {
		s.publishFailed(ctx, call, id, "offline", "the device was revoked")
	}
	return &crud.Reply{Status: http.StatusNoContent}, nil
}
