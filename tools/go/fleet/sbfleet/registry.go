package sbfleet

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// ErrUnknownSession says that the registry has no row for the session id (core's 404
// unknown-session).
var ErrUnknownSession = errors.New("the fleet registry has no such session")

// Machine is a machine of the session registry. ID is the SHA-256 of its /etc/machine-id
// and the OS user, never the raw machine id.
type Machine struct {
	ID             string    `json:"id"`
	Hostname       string    `json:"hostname"`
	OS             string    `json:"os"`
	OSUser         string    `json:"os_user"`
	ServiceVersion string    `json:"service_version"`
	FirstSeen      time.Time `json:"first_seen"`
	LastSeen       time.Time `json:"last_seen"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// Credential names the credential a session uses: never its secret.
type Credential struct {
	ID    string  `json:"id"`
	Name  *string `json:"name"`
	Kind  string  `json:"kind"`
	Last4 string  `json:"last4"`
}

// Session is a session and the machines it runs on. One session id can run on several
// machines at once: Hosts has one entry per machine, the most recently seen first, and
// LastSeen is the newest host's. Handle is nil for a session that fleet chat has not seen.
type Session struct {
	SessionID string  `json:"session_id"`
	Handle    *string `json:"handle"`
	// Summary is what the session says it works on (#8613), nil when it has none.
	Summary          *string    `json:"summary"`
	SummaryUpdatedAt *time.Time `json:"summary_updated_at"`
	LastSeen         time.Time  `json:"last_seen"`
	Hosts            []Host     `json:"hosts"`
}

// Host is where a session runs on one machine: the machine, process, paths, git facts and
// credential. A nil pointer is a fact the machine service did not send. Credential is nil
// when CredentialID is nil or names no credential that still exists. PreviousSessionID is
// the session of the same process on this machine before a /clear. Live is false for a
// session whose process has ended (#8612): such a row may have no PID, ProcStart or Cwd,
// and ContinuedInSessionID names the session that continued it, if one did. ArchivedAt is
// ScadBuddy's archive mark, which a person or `fleetd archive` sets.
type Host struct {
	PID                  *int64      `json:"pid"`
	ProcStart            *string     `json:"proc_start"`
	Cwd                  *string     `json:"cwd"`
	ConfigDir            string      `json:"config_dir"`
	TranscriptPath       *string     `json:"transcript_path"`
	GitRemote            *string     `json:"git_remote"`
	GitBranch            *string     `json:"git_branch"`
	WorktreeRoot         *string     `json:"worktree_root"`
	GitHead              *string     `json:"git_head"`
	CCVersion            *string     `json:"cc_version"`
	Kind                 *string     `json:"kind"`
	Entrypoint           *string     `json:"entrypoint"`
	Name                 *string     `json:"name"`
	Status               *string     `json:"status"`
	CredentialID         *string     `json:"credential_id"`
	Credential           *Credential `json:"credential"`
	AccountUUID          *string     `json:"account_uuid"`
	LastRateLimitAt      *time.Time  `json:"last_rate_limit_at"`
	LastResetAt          *time.Time  `json:"last_reset_at"`
	LastSeen             time.Time   `json:"last_seen"`
	PreviousSessionID    *string     `json:"previous_session_id"`
	Live                 bool        `json:"live"`
	ContinuedInSessionID *string     `json:"continued_in_session_id"`
	ArchivedAt           *time.Time  `json:"archived_at"`
	CreatedAt            time.Time   `json:"created_at"`
	UpdatedAt            time.Time   `json:"updated_at"`
	Machine              Machine     `json:"machine"`
}

// Registry reads core's session registry, under the fleet caller's routes.
type Registry struct{ c *client }

// NewRegistry returns a Registry over core's fleet routes at baseURL (core's URL, without
// the route prefix), with the `fleet` credential token returns; it takes the same options
// as NewStore.
func NewRegistry(baseURL string, token func() (string, error), opts ...Option) *Registry {
	return &Registry{c: newClient(baseURL, token, requestTimeout, opts)}
}

// Sessions is up to limit sessions, each with all its hosts, the most recently seen first
// (by its newest host), and whether more wait.
// A limit of 0 is core's default (50); core gives at most 200.
func (r *Registry) Sessions(ctx context.Context, limit int) ([]Session, bool, error) {
	return r.sessions(ctx, url.Values{}, limit)
}

// LiveSessions is Sessions with only the live hosts (core's ?live=true, #8926): limit counts
// the sessions with a live host, a session with none is left out, and the order and each
// session's LastSeen come from its live hosts alone.
func (r *Registry) LiveSessions(ctx context.Context, limit int) ([]Session, bool, error) {
	return r.sessions(ctx, url.Values{"live": {"true"}}, limit)
}

func (r *Registry) sessions(ctx context.Context, query url.Values, limit int) ([]Session, bool, error) {
	route := "/sessions"
	if limit > 0 {
		query.Set("limit", strconv.Itoa(limit))
	}
	if len(query) > 0 {
		route += "?" + query.Encode()
	}
	var out struct {
		Sessions []Session `json:"sessions"`
		More     bool      `json:"more"`
	}
	if err := r.c.do(ctx, http.MethodGet, route, nil, &out); err != nil {
		return nil, false, err
	}
	return out.Sessions, out.More, nil
}

// ChatRegistry is r as fleetchat's Registry: the view of fleet_sessions and GET
// /api/sessions. It copies only the fields fleetchat shows; a credential id that names no
// credential is a Credential with that id alone. It reads LiveSessions, so limit counts the
// sessions with a live host. It still leaves out each host that is not live, and a session
// with no live host. LastSeen is the newest live host's.
func ChatRegistry(r *Registry) fleetchat.Registry { return chatRegistry{r} }

type chatRegistry struct{ r *Registry }

func (c chatRegistry) Sessions(ctx context.Context, limit int) ([]fleetchat.SessionInfo, bool, error) {
	list, more, err := c.r.LiveSessions(ctx, limit)
	if err != nil {
		return nil, false, err
	}
	out := make([]fleetchat.SessionInfo, 0, len(list))
	for _, s := range list {
		info := fleetchat.SessionInfo{SessionID: s.SessionID, Handle: s.Handle, Summary: s.Summary,
			SummaryUpdatedAt: s.SummaryUpdatedAt, Hosts: make([]fleetchat.HostInfo, 0, len(s.Hosts))}
		for _, h := range s.Hosts {
			if !h.Live {
				continue
			}
			if h.LastSeen.After(info.LastSeen) {
				info.LastSeen = h.LastSeen
			}
			host := fleetchat.HostInfo{
				Machine: fleetchat.MachineInfo{ID: h.Machine.ID, Hostname: h.Machine.Hostname, OS: h.Machine.OS,
					OSUser: h.Machine.OSUser, ServiceVersion: h.Machine.ServiceVersion, LastSeen: h.Machine.LastSeen},
				PID: h.PID, Cwd: h.Cwd, ConfigDir: h.ConfigDir, TranscriptPath: h.TranscriptPath,
				WorktreeRoot: h.WorktreeRoot, GitRemote: h.GitRemote, GitBranch: h.GitBranch, GitHead: h.GitHead,
				CCVersion: h.CCVersion, Kind: h.Kind, Entrypoint: h.Entrypoint, Name: h.Name, Status: h.Status,
				LastRateLimitAt: h.LastRateLimitAt, LastResetAt: h.LastResetAt, LastSeen: h.LastSeen,
			}
			switch {
			case h.Credential != nil:
				host.Credential = &fleetchat.CredentialInfo{ID: h.Credential.ID, Name: h.Credential.Name,
					Kind: h.Credential.Kind, Last4: h.Credential.Last4}
			case h.CredentialID != nil:
				host.Credential = &fleetchat.CredentialInfo{ID: *h.CredentialID}
			}
			info.Hosts = append(info.Hosts, host)
		}
		if len(info.Hosts) > 0 {
			out = append(out, info)
		}
	}
	return out, more, nil
}

// Session is one session with all its hosts, or ErrUnknownSession.
func (r *Registry) Session(ctx context.Context, sessionID string) (*Session, error) {
	var out Session
	if err := r.c.do(ctx, http.MethodGet, "/sessions/"+url.PathEscape(sessionID), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}
