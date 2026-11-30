package fleetchat

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"time"
)

// The rotations' view: each time a machine moved a config dir from one Claude login to
// another, and the check of the sessions it told (spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.7, §6.8). As the registry's view,
// the types hold no field for a secret, token or email.

// MaxRotationsPage is the largest page of rotations (core's own limit).
const MaxRotationsPage = 200

var (
	// ErrNoRotations says that the host gave the Service no Rotations.
	ErrNoRotations = errors.New("this fleet has no rotations source")
	// ErrUnknownRotation says that a query's After names no rotation.
	ErrUnknownRotation = errors.New("no rotation has that id")

	uuidText = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	// machineText is core's fleet.MachinePattern. Core's TestFleetchatMachinePatternIsCores
	// reads this line from this file, so keep it here, as a raw-string literal.
	machineText = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// Rotations reads the rotations.
type Rotations interface {
	// Rotations is up to q.Limit rotations (1 to MaxRotationsPage), the newest first, and
	// whether more wait; ErrUnknownRotation when q.After names none.
	Rotations(ctx context.Context, q RotationsQuery) ([]RotationInfo, bool, error)
}

// RotationsQuery is a page of rotations: up to Limit, after the rotation After (empty for the
// first page), of the machine MachineID (empty for every machine).
type RotationsQuery struct {
	Limit     int
	After     string
	MachineID string
}

// RotationInfo is one rotation of a machine's config dir. From and To name the credentials
// (nil when the rotation names none); a credential that no longer exists has its ID alone.
// VerifiedAt is when a told session first passed the check.
type RotationInfo struct {
	ID         string          `json:"id"`
	Machine    RotationMachine `json:"machine"`
	ConfigDir  *string         `json:"config_dir"`
	From       *CredentialInfo `json:"from_credential"`
	To         *CredentialInfo `json:"to_credential"`
	Reason     string          `json:"reason"`
	RotatedAt  time.Time       `json:"rotated_at"`
	VerifiedAt *time.Time      `json:"verified_at"`
	Sessions   []RotationCheck `json:"sessions"`
}

// RotationMachine names a rotation's machine.
type RotationMachine struct {
	ID       string `json:"id"`
	Hostname string `json:"hostname"`
}

// RotationCheck is one told session's result: pending, passed, failed, no-answer or
// unreachable (§6.7).
type RotationCheck struct {
	SessionID string     `json:"session_id"`
	Result    string     `json:"result"`
	At        *time.Time `json:"at"`
}

// RotationsPage is a page of rotations.
type RotationsPage struct {
	Rotations []RotationInfo `json:"rotations"`
	More      bool           `json:"more"`
}

// WithRotations gives the Service the rotations, and so NewRotationsHandler's reads.
func (s *Service) WithRotations(r Rotations) *Service {
	s.rotations = r
	return s
}

// ListRotations is a page of rotations. A limit of 0 or less means the page size; a larger
// one is capped at the largest page and MaxRotationsPage.
func (s *Service) ListRotations(ctx context.Context, q RotationsQuery) (RotationsPage, error) {
	if s.rotations == nil {
		return RotationsPage{}, ErrNoRotations
	}
	if q.Limit <= 0 {
		q.Limit = s.cfg.PageSize
	}
	q.Limit = min(q.Limit, s.cfg.MaxPageSize, MaxRotationsPage)
	list, more, err := s.rotations.Rotations(ctx, q)
	if err != nil {
		return RotationsPage{}, err
	}
	if list == nil {
		list = []RotationInfo{}
	}
	return RotationsPage{Rotations: list, More: more}, nil
}

// NewRotationsHandler serves GET (and HEAD) of ListRotations as JSON. It takes the query
// parameters limit (1 to MaxRotationsPage), after (a rotation id) and machine_id, each at most
// once; any other is a 400, and any other method a 405. It reads no body. An after that names
// no rotation is a 404; a source error is a 502 that names no detail (it is logged).
func NewRotationsHandler(svc *Service) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			problem(w, http.StatusMethodNotAllowed, "only GET reads the rotations")
			return
		}
		var q RotationsQuery
		for k, v := range r.URL.Query() {
			if len(v) != 1 {
				problem(w, http.StatusBadRequest, "each query parameter is given once")
				return
			}
			switch k {
			case "limit":
				n, err := strconv.Atoi(v[0])
				if err != nil || n < 1 || n > MaxRotationsPage {
					problem(w, http.StatusBadRequest, "limit must be a whole number from 1 to 200")
					return
				}
				q.Limit = n
			case "after":
				if !uuidText.MatchString(v[0]) {
					problem(w, http.StatusBadRequest, "after must be a rotation id")
					return
				}
				q.After = v[0]
			case "machine_id":
				if !machineText.MatchString(v[0]) {
					problem(w, http.StatusBadRequest, "machine_id must be a machine id")
					return
				}
				q.MachineID = v[0]
			default:
				problem(w, http.StatusBadRequest, "the query parameters are limit, after and machine_id")
				return
			}
		}
		page, err := svc.ListRotations(r.Context(), q)
		switch {
		case errors.Is(err, ErrNoRotations):
			problem(w, http.StatusServiceUnavailable, err.Error())
			return
		case errors.Is(err, ErrUnknownRotation):
			problem(w, http.StatusNotFound, err.Error())
			return
		case err != nil:
			slog.WarnContext(r.Context(), "fleetchat: the rotations read failed", "err", err)
			problem(w, http.StatusBadGateway, "the rotations could not be read")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(page)
	})
}
