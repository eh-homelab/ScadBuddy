package rotator

// A machine's login capture (#9063): while core's setting fleet_capture_logins is on (read at
// start and at each rescan, rescan.go), a config dir whose Claude login is not in the pool (409 not-held) sends that login to
// core's POST …/machines/{machine_id}/logins. Core stores it as a fleet claude_login bound to
// this machine, and fleetd then adopts it by hash. fleetd reads the dir's .credentials.json and
// .claude.json and writes neither. It never logs the login.

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strings"
	"unicode"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// nameMax is core's longest credential name (tools/go/core/internal/secrets nameMax).
const nameMax = 60

// CaptureBody is POST …/machines/{machine_id}/logins's body.
type CaptureBody struct {
	ConfigDir   string          `json:"config_dir"`
	Login       json.RawMessage `json:"login"`
	Name        string          `json:"name"`
	Email       string          `json:"email,omitempty"`
	AccountUUID string          `json:"account_uuid"`
	// OrganizationUUID is the login's own organizationUuid, or empty when it names none: core
	// keeps one row per machine, account and organization.
	OrganizationUUID string `json:"organization_uuid,omitempty"`
}

// Capture stores the dir's login in the pool, bound to the machine, and answers its id and what
// core did ("created", "updated" or "kept").
func (c *HTTPCore) Capture(ctx context.Context, b CaptureBody) (string, string, error) {
	var out struct {
		Credential credential `json:"credential"`
		Outcome    string     `json:"outcome"`
	}
	err := c.Client.Call(ctx, http.MethodPost, "/machines/"+url.PathEscape(c.MachineID)+"/logins", b, &out)
	return out.Credential.ID, out.Outcome, err
}

// callerRefused tells whether core refused the caller's credential (401, or a 403 such as
// out_of_scope or machine-token-live), not the login. A 403 machine-bound is about the login
// (it is bound to another machine), so it is a final refusal, not the caller's.
func callerRefused(err error) bool {
	var pe *registry.ProblemError
	if !errors.As(err, &pe) {
		return false
	}
	return pe.Status == http.StatusUnauthorized || (pe.Status == http.StatusForbidden && reasonOf(err) != "machine-bound")
}

// oauthAccount is the part of a .claude.json's oauthAccount a capture names the login by.
type oauthAccount struct {
	AccountUUID  string `json:"accountUuid"`
	EmailAddress string `json:"emailAddress"`
	DisplayName  string `json:"displayName"`
}

// readOAuthAccount reads the dir's oauthAccount, or none.
func readOAuthAccount(path string) oauthAccount {
	var f struct {
		OAuthAccount oauthAccount `json:"oauthAccount"`
	}
	if b, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(b, &f)
	}
	return f.OAuthAccount
}

// plain is s with its control and formatting characters dropped and its ends trimmed.
func plain(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp) {
			return -1
		}
		return r
	}, s)
	return strings.TrimSpace(s)
}

// cut is s cut to n runes, its ends trimmed.
func cut(s string, n int) string {
	if r := []rune(s); len(r) > n {
		s = string(r[:n])
	}
	return strings.TrimSpace(s)
}

// captureName is a captured login's name: the account's display name, else its email, else
// "Claude login", then " (<subscription>)" when the login names its subscriptionType, so a
// person's Team and Max logins read apart, then " on <hostname>", at most nameMax characters
// (the person's part is cut first).
func captureName(display, email, sub, host string) string {
	who := plain(display)
	if who == "" {
		who = plain(email)
	}
	if who == "" {
		who = "Claude login"
	}
	plan := ""
	if sub = plain(sub); sub != "" {
		plan = " (" + cut(sub, 20) + ")"
	}
	host = plain(host)
	if host == "" {
		return cut(cut(who, nameMax-len([]rune(plan)))+plan, nameMax)
	}
	tail := plan + " on " + host
	room := nameMax - len([]rune(tail))
	if room < 1 {
		return cut(host, nameMax)
	}
	return cut(who, room) + tail
}

// noAccountKey starts each once-key of noAccount.
const noAccountKey = "no-account-"

// noAccount logs that fleetd did not learn the account of the dir's login, which names none,
// before what (capturing, writing it back, or rotating). A transient failure is logged each
// time, as failed does. A final one (the profile endpoint refused the access token, or no client
// of it) is logged once for each access token: Claude Code's next refresh brings a new token,
// which fleetd asks about, and its final failure is logged too. The dir keeps only the
// once-keys of its current access token, so they do not grow with each refresh.
func (r *Rotator) noAccount(d *dir, what string, login json.RawMessage, err error) {
	if profileTransient(err) {
		r.failed(d, "learning the account of the config dir's login (it names none) before "+what+" it", err)
		return
	}
	sha := accessSHA(login)
	if sha != d.noAccountSHA {
		for k := range d.logged {
			if strings.HasPrefix(k, noAccountKey) {
				delete(d.logged, k)
			}
		}
		d.noAccountSHA = sha
	}
	d.once(noAccountKey+what+"-"+sha, func() {
		slog.Warn("fleetd: the config dir's Claude login names no account, and Anthropic's OAuth profile endpoint did not name its access token's account; fleetd tries again with the next access token Claude Code refreshes",
			"config_dir", d.path, "while", what, "err", err)
	})
}

// capture sends the dir's login to core while capture is on, and tells whether core holds it
// now. A 409 capture-off, or a core with no such route, turns capture off until the next rescan
// (rescan.go). A 409 capture-cap (the pool is full) is logged once, and the login is sent again at
// the next due adoption, so a place that comes free is taken with no rescan. A dir remembers the
// account and organization of the login that core answered last (captured), and sends no login of
// them again until the next rescan, or until core answered another one: a /login to another account
// or organization in the same dir is a new login, and is sent. So is a later /login back to the first
// one, also after a final refusal: it brings new tokens, which core may take where it refused the old
// ones (expires-too-late), or which replace those it holds. An answer "kept" means the row of the
// account holds a newer login than the dir's, so the dir's hash stays not held, and the dir is left
// as it is. Core's final refusal of the dir's login (a 4xx such as 400 for an email it refuses, 422
// expires-too-late or 409 login-disabled) is remembered like any other answer; a
// transient failure, and a 401 or 403 that refuses fleetd's own token, is sent again at the
// next due adoption. A refusal of the token is a warning once per dir, then a debug line at each
// repeat.
func (r *Rotator) capture(ctx context.Context, d *dir, login json.RawMessage) bool {
	if !r.captureOn.Load() || r.captureOff {
		return false
	}
	// A login that names no account gets the account its access token is of (profile.go).
	sent, learned, err := r.withAccount(ctx, login)
	if err != nil {
		r.noAccount(d, "capturing", login, err)
		return false
	}
	login = sent
	var own loginAccount
	_ = json.Unmarshal(login, &own)
	identity := strings.ToLower(own.AccountUUID + "|" + own.OrganizationUUID)
	if d.captured == identity {
		return false
	}
	acct := readOAuthAccount(d.homeJSON)
	body := CaptureBody{ConfigDir: d.path, Login: login, AccountUUID: own.AccountUUID,
		OrganizationUUID: own.OrganizationUUID}
	if learned.AccountUUID != "" {
		// The profile endpoint named the token's account: name the login after it.
		body.Name = captureName(learned.DisplayName, learned.Email, own.SubscriptionType, r.o.Hostname)
		body.Email = plain(learned.Email)
	} else if strings.EqualFold(acct.AccountUUID, own.AccountUUID) {
		body.Name = captureName(acct.DisplayName, acct.EmailAddress, own.SubscriptionType, r.o.Hostname)
		body.Email = plain(acct.EmailAddress)
	} else {
		// .claude.json names another account (or none): name nothing after it.
		body.Name = captureName("", "", own.SubscriptionType, r.o.Hostname)
	}
	id, outcome, err := r.o.Core.Capture(ctx, body)
	switch {
	case reasonOf(err) == "capture-off" || errors.Is(err, registry.ErrRouteMissing):
		r.captureOff = true
		slog.Info("fleetd: core does not take captured logins (409 capture-off, or no such route); none until fleetd restarts or a person asks for a rescan",
			"config_dir", d.path, "reason", reasonOf(err))
		return false
	case reasonOf(err) == "capture-cap":
		d.once("capture-cap", func() {
			slog.Warn("fleetd: core holds as many captured logins as it takes (409 capture-cap); fleetd sends the config dir's login again at each due adoption",
				"config_dir", d.path)
		})
		return false
	case err != nil && transient(err):
		r.failed(d, "capturing the config dir's login", err)
		return false
	case callerRefused(err):
		// The 401 or 403 is about fleetd's token, not the dir's login: send it again later. The
		// first refusal is a warning. The next ones are debug lines.
		level := slog.LevelDebug
		if !d.tokenRefused {
			d.tokenRefused, level = true, slog.LevelWarn
		}
		slog.Log(ctx, level, "fleetd: core refuses fleetd's token on the capture call (401 or 403); fleetd sends the config dir's login again at the next due adoption",
			"config_dir", d.path, "err", err)
		return false
	case reasonOf(err) == "expires-too-late":
		d.captured = identity
		slog.Warn("fleetd: core refuses the config dir's login: its expiresAt is more than 24 hours on (422 expires-too-late); fleetd captures it no more until fleetd restarts or a person asks for a rescan",
			"config_dir", d.path)
		return false
	case reasonOf(err) == "login-disabled":
		d.captured = identity
		slog.Info("fleetd: a person disabled this machine's captured login of the config dir's account (409 login-disabled); fleetd captures it no more until fleetd restarts or a person asks for a rescan",
			"config_dir", d.path)
		return false
	case err != nil:
		d.captured = identity
		slog.Warn("fleetd: core refuses the config dir's login; fleetd captures it no more until fleetd restarts or a person asks for a rescan",
			"config_dir", d.path, "err", err)
		return false
	}
	d.captured = identity
	delete(d.logged, "capture-cap")
	if outcome == "kept" {
		slog.Info("fleetd: core holds a newer login of the config dir's account for this machine; fleetd leaves the dir as it is and captures it no more until fleetd restarts or a person asks for a rescan",
			"config_dir", d.path, "credential", id, "outcome", outcome)
		return false
	}
	slog.Info("fleetd: captured the config dir's Claude login into the pool, bound to this machine",
		"config_dir", d.path, "credential", id, "outcome", outcome)
	return true
}
