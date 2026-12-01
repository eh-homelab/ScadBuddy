package rotator

// The account of a login that does not name it (#9293). A login that an older Claude Code made
// has no claudeAiOauth.accountUuid or organizationUuid (measured 2026-12-01 on a machine whose
// sessions ran Claude Code 2.1.283 to 2.1.330; 2.1.333 writes both). Core takes a login only
// with its account in it, so fleetd asks Anthropic's OAuth profile endpoint which account the
// login's own access token is of, and adds that account to the login it sends. The .claude.json
// oauthAccount is never used for this: it can name another account than the token's.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// ProfileURL is the endpoint Claude Code calls with a login's access token to read its account
// and organization: `${BASE_API_URL}/api/oauth/profile`, BASE_API_URL
// "https://api.anthropic.com", GET with `Authorization: Bearer <accessToken>`, no redirects
// (read with `strings` from the Claude Code 2.1.333 binary on 2026-12-01). Its answer has
// account.uuid, account.email, account.display_name and organization.uuid (a call with a
// 2.1.333 login on 2026-12-01 answered 200, and both uuids equalled the login's own).
const ProfileURL = "https://api.anthropic.com/api/oauth/profile"

const (
	// profileTimeout bounds one call to the profile endpoint.
	profileTimeout = 5 * time.Second
	// lockedProfileTimeout bounds the profile call inside a rotation's locks. A rotation asks
	// before it takes a lease, and the answer is kept for the token, so inside the locks fleetd
	// calls the endpoint only when Claude Code refreshed the login in between. This bound plus
	// WriteBackTimeout stays under the 15 s stale time of Claude Code's .storage-write.lock.
	lockedProfileTimeout = 3 * time.Second
	// profileMax bounds the answer fleetd reads.
	profileMax = 1 << 20
	// ProfileRetry is the wait before fleetd asks again for an access token whose call failed
	// transiently. A final refusal of an access token is not asked again: the next refresh by
	// Claude Code brings a new one.
	ProfileRetry = time.Minute
	// profileMemoMax bounds the answers fleetd keeps.
	profileMemoMax = 32
)

// Profile is the account and organization an access token is of.
type Profile struct {
	AccountUUID, OrganizationUUID, Email, DisplayName string
}

// Profiles reads the account an access token is of.
type Profiles interface {
	Profile(ctx context.Context, accessToken string) (Profile, error)
}

// ProfileError is the profile endpoint's answer that is not 200.
type ProfileError struct{ Status int }

func (e *ProfileError) Error() string {
	return fmt.Sprintf("Anthropic's OAuth profile endpoint answered %d", e.Status)
}

var (
	errBadProfile   = errors.New("Anthropic's OAuth profile endpoint answered no account uuid")
	errNoAccess     = errors.New("the login has no access token")
	errNoProfiles   = errors.New("fleetd has no client of Anthropic's OAuth profile endpoint")
	errOtherOrg     = errors.New("the login's organizationUuid is not the organization its access token is of")
	errLoginNotJSON = errors.New("the login is not a JSON object")
)

// HTTPProfiles calls the profile endpoint.
type HTTPProfiles struct {
	// URL is ProfileURL unless a test sets it.
	URL string
	// Client is a client that follows no redirect, with profileTimeout, unless a test sets it.
	Client *http.Client
}

// Profile asks the endpoint which account the access token is of. Neither the token nor the
// request is ever in an error or a log line.
func (p *HTTPProfiles) Profile(ctx context.Context, accessToken string) (Profile, error) {
	u, client := p.URL, p.Client
	if u == "" {
		u = ProfileURL
	}
	if client == nil {
		client = &http.Client{Timeout: profileTimeout, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return Profile{}, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return Profile{}, fmt.Errorf("asking Anthropic's OAuth profile endpoint: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, profileMax))
		return Profile{}, &ProfileError{Status: resp.StatusCode}
	}
	var body struct {
		Account struct {
			UUID        string `json:"uuid"`
			Email       string `json:"email"`
			DisplayName string `json:"display_name"`
		} `json:"account"`
		Organization struct {
			UUID string `json:"uuid"`
		} `json:"organization"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, profileMax)).Decode(&body); err != nil {
		return Profile{}, errBadProfile
	}
	if !uuidPattern.MatchString(body.Account.UUID) ||
		(body.Organization.UUID != "" && !uuidPattern.MatchString(body.Organization.UUID)) {
		return Profile{}, errBadProfile
	}
	return Profile{AccountUUID: strings.ToLower(body.Account.UUID), OrganizationUUID: strings.ToLower(body.Organization.UUID),
		Email: body.Account.Email, DisplayName: body.Account.DisplayName}, nil
}

// profileTransient tells whether a failed profile call may succeed when sent again with the same
// access token: no answer, a 5xx, 408 or 429. A 401 or 403 (the token has expired or was
// revoked), another answer and an answer with no account are final for that token.
func profileTransient(err error) bool {
	var pe *ProfileError
	if errors.As(err, &pe) {
		return pe.Status >= 500 || pe.Status == http.StatusRequestTimeout || pe.Status == http.StatusTooManyRequests
	}
	switch {
	case errors.Is(err, errBadProfile), errors.Is(err, errNoAccess), errors.Is(err, errNoProfiles),
		errors.Is(err, errOtherOrg), errors.Is(err, errLoginNotJSON):
		return false
	}
	return true
}

// profileMemo is one access token's answer: its profile, or its error and when to ask again (zero
// for never).
type profileMemo struct {
	p       Profile
	err     error
	retryAt time.Time
}

// withAccount answers the login with its account in it. A login with a claudeAiOauth.accountUuid
// is answered as it is, with a zero Profile. Otherwise fleetd asks Anthropic's OAuth profile
// endpoint, with the login's own access token, which account the token is of, and adds that
// accountUuid, and the organizationUuid when the login has none, to every other field of the
// login. A login whose organizationUuid is not the token's organization is refused. The answer
// for each access token is kept, so fleetd asks once per token.
func (r *Rotator) withAccount(ctx context.Context, login json.RawMessage) (json.RawMessage, Profile, error) {
	var m map[string]json.RawMessage
	if json.Unmarshal(login, &m) != nil || m == nil {
		return nil, Profile{}, errLoginNotJSON
	}
	var own loginAccount
	_ = json.Unmarshal(login, &own)
	if own.AccountUUID != "" {
		return login, Profile{}, nil
	}
	var access string
	if raw, ok := m["accessToken"]; !ok || json.Unmarshal(raw, &access) != nil || access == "" {
		return nil, Profile{}, errNoAccess
	}
	if r.o.Profiles == nil {
		return nil, Profile{}, errNoProfiles
	}
	key := tokenSHA(access)
	memo, ok := r.profiles[key]
	if !ok || (memo.err != nil && !memo.retryAt.IsZero() && !r.now().Before(memo.retryAt)) {
		p, err := r.o.Profiles.Profile(ctx, access)
		memo = profileMemo{p: p, err: err}
		if err != nil && profileTransient(err) {
			memo.retryAt = r.now().Add(ProfileRetry)
		}
		if len(r.profiles) >= profileMemoMax {
			r.profiles = map[string]profileMemo{}
		}
		r.profiles[key] = memo
	}
	if memo.err != nil {
		return nil, Profile{}, memo.err
	}
	p := memo.p
	if own.OrganizationUUID != "" && !strings.EqualFold(own.OrganizationUUID, p.OrganizationUUID) {
		return nil, Profile{}, errOtherOrg
	}
	m["accountUuid"], _ = json.Marshal(p.AccountUUID)
	if own.OrganizationUUID == "" && p.OrganizationUUID != "" {
		m["organizationUuid"], _ = json.Marshal(p.OrganizationUUID)
	}
	out, err := json.Marshal(m)
	if err != nil {
		return nil, Profile{}, err
	}
	return out, p, nil
}

// tokenSHA is the hex SHA-256 of an access token.
func tokenSHA(access string) string {
	sum := sha256.Sum256([]byte(access))
	return hex.EncodeToString(sum[:])
}

// accessSHA is the hex SHA-256 of the login's access token, or "" when it has none.
func accessSHA(login json.RawMessage) string {
	var l struct {
		AccessToken string `json:"accessToken"`
	}
	if json.Unmarshal(login, &l) != nil || l.AccessToken == "" {
		return ""
	}
	return tokenSHA(l.AccessToken)
}
