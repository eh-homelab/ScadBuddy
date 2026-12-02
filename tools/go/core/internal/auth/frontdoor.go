package auth

import (
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// The front door's identity (#9444): a person whom Pomerium signed in, read from Pomerium's
// signed JWT in X-Pomerium-Jwt-Assertion, as backend/scadbuddy/auth/front_door.py reads it.
// While the stored setting front_door_identity is on and the issuer, the audience and the
// JWKS URL are set, a request with no session and no bearer is a person when that header
// verifies: an ES256 signature by a key of the JWKS, iss and aud equal to the settings, exp
// and iat within FrontDoorSkew of now, and an email that front_door_people lists. The header
// is never trusted unsigned: a request that reaches core without Pomerium (the LAN host) can
// send any header. The shared vectors (auth-vectors.json front_door) hold the ports equal.

// FrontDoorHeader is the header Pomerium signs its identity into (pomerium v0.33.1
// authorize/evaluator/headers_evaluator_evaluation.go fillJWTAssertionHeader).
const FrontDoorHeader = "X-Pomerium-Jwt-Assertion"

// SessionFrontDoor is the session kind of a front-door caller. It has no auth_sessions row.
const SessionFrontDoor = "front_door"

const (
	// FrontDoorSkew is how far exp and iat may be off this host's clock.
	FrontDoorSkew = 60 * time.Second
	// frontDoorAlgorithm is the one algorithm taken: Pomerium's key on prod is P-256 (its
	// JWKS, read 2026-12-01).
	frontDoorAlgorithm = "ES256"
	jwksTTL            = time.Hour
	jwksRefetchMin     = 30 * time.Second
	jwksMaxBytes       = 64 << 10
	jwksTimeout        = 5 * time.Second
	// jwksUserAgent names the fetch: some fronts refuse a default client name.
	jwksUserAgent = "scadbuddy-front-door"
	// frontDoorLogInterval is how often a refused header is logged per source.
	frontDoorLogInterval = 10 * time.Minute
	frontDoorSourcesMax  = 1024
)

// FrontDoorSettings are the stored settings the check reads.
type FrontDoorSettings struct {
	Enabled                   bool
	Issuer, Audience, JWKSURL string
	People                    []string
}

// Ready says whether the check runs: on, with the issuer, the audience and the JWKS URL set.
func (s FrontDoorSettings) Ready() bool {
	return s.Enabled && s.Issuer != "" && s.Audience != "" && s.JWKSURL != ""
}

// FrontDoorIdentity is who a verified header names.
type FrontDoorIdentity struct {
	Email, Principal, Subject string
	// Expires is the JWT's exp.
	Expires time.Time
}

// asciiLower lowers A to Z only, as front_door.py ascii_lower does.
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + 32
		}
	}
	return string(b)
}

// FrontDoorPeople is front_door_people as email to principal: an entry is email or
// email=principal, and with no principal it is user:<issuer>#<email>.
func FrontDoorPeople(entries []string, issuer string) map[string]string {
	out := map[string]string{}
	for _, entry := range entries {
		email, principal, _ := strings.Cut(entry, "=")
		email = asciiLower(pyStrip(email))
		principal = pyStrip(principal)
		if email == "" {
			continue
		}
		if principal == "" {
			principal = "user:" + issuer + "#" + email
		}
		out[email] = principal
	}
	return out
}

var b64url = regexp.MustCompile(`^[A-Za-z0-9_-]*$`)

func b64(part string) ([]byte, bool) {
	if !b64url.MatchString(part) || len(part)%4 == 1 {
		return nil, false
	}
	out, err := base64.RawURLEncoding.DecodeString(part)
	return out, err == nil
}

func jsonObject(part string) (map[string]any, bool) {
	raw, ok := b64(part)
	if !ok {
		return nil, false
	}
	var v any
	if json.Unmarshal(raw, &v) != nil {
		return nil, false
	}
	m, ok := v.(map[string]any)
	return m, ok
}

// FrontDoorKeys are a JWKS document's P-256 signing keys by kid; any other key is left out.
func FrontDoorKeys(doc []byte) (map[string]*ecdsa.PublicKey, error) {
	var jwks struct {
		Keys []map[string]any `json:"keys"`
	}
	if err := json.Unmarshal(doc, &jwks); err != nil {
		return nil, err
	}
	out := map[string]*ecdsa.PublicKey{}
	for _, k := range jwks.Keys {
		text := func(name, def string) (string, bool) {
			v, given := k[name]
			if !given {
				return def, true
			}
			s, ok := v.(string)
			return s, ok
		}
		kty, _ := text("kty", "")
		crv, _ := text("crv", "")
		use, useOK := text("use", "sig")
		alg, algOK := text("alg", frontDoorAlgorithm)
		kid, kidOK := k["kid"].(string)
		x, xOK := k["x"].(string)
		y, yOK := k["y"].(string)
		if kty != "EC" || crv != "P-256" || !useOK || use != "sig" || !algOK || alg != frontDoorAlgorithm ||
			!kidOK || !xOK || !yOK {
			continue
		}
		xb, okx := b64(x)
		yb, oky := b64(y)
		if !okx || !oky || len(xb) != 32 || len(yb) != 32 {
			continue
		}
		// ecdh refuses a point that is not on P-256.
		if _, err := ecdh.P256().NewPublicKey(append(append([]byte{4}, xb...), yb...)); err != nil {
			continue
		}
		out[kid] = &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(xb), Y: new(big.Int).SetBytes(yb)}
	}
	return out, nil
}

// frontDoorKeyID is the kid of a token's header, or "".
func frontDoorKeyID(token string) string {
	head, ok := jsonObject(strings.Split(token, ".")[0])
	if !ok {
		return ""
	}
	kid, _ := head["kid"].(string)
	return kid
}

func number(v any) (float64, bool) {
	f, ok := v.(float64)
	return f, ok
}

// VerifyFrontDoor is the identity a header names, or "" and why (never the token), as
// front_door.py verify decides.
func VerifyFrontDoor(token string, s FrontDoorSettings, keys map[string]*ecdsa.PublicKey,
	now time.Time) (*FrontDoorIdentity, string) {
	if !s.Ready() {
		return nil, "off"
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, "malformed"
	}
	head, okh := jsonObject(parts[0])
	claims, okc := jsonObject(parts[1])
	sig, oks := b64(parts[2])
	if !okh || !okc || !oks {
		return nil, "malformed"
	}
	if alg, _ := head["alg"].(string); alg != frontDoorAlgorithm {
		return nil, "algorithm"
	}
	kid, _ := head["kid"].(string)
	key := keys[kid]
	if _, isText := head["kid"].(string); !isText || key == nil {
		return nil, "unknown_key"
	}
	if len(sig) != 64 {
		return nil, "signature"
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(key, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		return nil, "signature"
	}
	if iss, ok := claims["iss"].(string); !ok || iss != s.Issuer {
		return nil, "issuer"
	}
	audOK := false
	switch aud := claims["aud"].(type) {
	case string:
		audOK = aud == s.Audience
	case []any:
		for _, a := range aud {
			if a == s.Audience {
				audOK = true
			}
		}
	}
	if !audOK {
		return nil, "audience"
	}
	exp, okExp := number(claims["exp"])
	iat, okIat := number(claims["iat"])
	if !okExp || !okIat {
		return nil, "malformed"
	}
	at := float64(now.UnixNano()) / 1e9
	if at >= exp+FrontDoorSkew.Seconds() {
		return nil, "expired"
	}
	if iat > at+FrontDoorSkew.Seconds() {
		return nil, "not_yet_valid"
	}
	email, ok := claims["email"].(string)
	if !ok || email == "" {
		return nil, "no_email"
	}
	email = asciiLower(email)
	principal, listed := FrontDoorPeople(s.People, s.Issuer)[email]
	if !listed {
		return nil, "not_allowed"
	}
	sub, _ := claims["sub"].(string)
	expires := time.Unix(0, int64(exp*1e9)).UTC()
	return &FrontDoorIdentity{Email: email, Principal: principal, Subject: sub, Expires: expires}, ""
}

// FrontDoor is the resolver's check: the settings read at each request that carries the
// header with no session or bearer, so a person's change applies at once (Python reads them
// from its settings cache, which each change's notification refreshes); the JWKS kept for
// jwksTTL and read again early for an unknown kid, at most every jwksRefetchMin.
type FrontDoor struct {
	// Settings reads the stored settings (LoadFrontDoorSettings in NewFrontDoor).
	Settings func(ctx context.Context) (FrontDoorSettings, error)
	// Fetch reads a JWKS; a GET with jwksTimeout when nil.
	Fetch func(ctx context.Context, url string) ([]byte, error)
	Now   func() time.Time

	mu     sync.Mutex
	jwks   map[string]jwksEntry
	tried  map[string]time.Time
	logged map[string]time.Time
}

type jwksEntry struct {
	at   time.Time
	keys map[string]*ecdsa.PublicKey
}

// NewFrontDoor is the check over the settings rows of pool.
func NewFrontDoor(pool *pgxpool.Pool) *FrontDoor {
	return &FrontDoor{Settings: func(ctx context.Context) (FrontDoorSettings, error) {
		return LoadFrontDoorSettings(ctx, pool)
	}}
}

// LoadFrontDoorSettings reads the stored settings, each at its default with no row.
func LoadFrontDoorSettings(ctx context.Context, pool *pgxpool.Pool) (FrontDoorSettings, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	rows, err := pool.Query(ctx, `SELECT name, value FROM settings WHERE name = ANY($1)`,
		[]string{"front_door_identity", "front_door_issuer", "front_door_audience",
			"front_door_jwks_url", "front_door_people"})
	if err != nil {
		return FrontDoorSettings{}, err
	}
	defer rows.Close()
	var s FrontDoorSettings
	for rows.Next() {
		var name string
		var value json.RawMessage
		if err := rows.Scan(&name, &value); err != nil {
			return FrontDoorSettings{}, err
		}
		// A value of another type than the setting's is its default, as no write stores one.
		switch name {
		case "front_door_identity":
			_ = json.Unmarshal(value, &s.Enabled)
		case "front_door_issuer":
			_ = json.Unmarshal(value, &s.Issuer)
		case "front_door_audience":
			_ = json.Unmarshal(value, &s.Audience)
		case "front_door_jwks_url":
			_ = json.Unmarshal(value, &s.JWKSURL)
		case "front_door_people":
			_ = json.Unmarshal(value, &s.People)
		}
	}
	return s, rows.Err()
}

func (f *FrontDoor) now() time.Time {
	if f.Now != nil {
		return f.Now()
	}
	return time.Now()
}

func fetchJWKS(ctx context.Context, url string) ([]byte, error) {
	if !strings.HasPrefix(url, "https://") {
		return nil, errors.New("the front door's JWKS URL must be https")
	}
	ctx, cancel := context.WithTimeout(ctx, jwksTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", jwksUserAgent)
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("the JWKS answered HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, jwksMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > jwksMaxBytes {
		return nil, errors.New("the JWKS is too large")
	}
	return body, nil
}

// keys is the JWKS at url, read again when it is older than jwksTTL or lacks kid, at most
// every jwksRefetchMin. A failed read keeps the keys it had. It holds f.mu while it reads,
// so one read serves every request that waits for it.
func (f *FrontDoor) keys(ctx context.Context, url, kid string) map[string]*ecdsa.PublicKey {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	cached, have := f.jwks[url]
	if have && now.Sub(cached.at) < jwksTTL && (kid == "" || cached.keys[kid] != nil) {
		return cached.keys
	}
	if tried, ok := f.tried[url]; ok && now.Sub(tried) < jwksRefetchMin {
		return cached.keys
	}
	if f.tried == nil {
		f.tried, f.jwks = map[string]time.Time{}, map[string]jwksEntry{}
	}
	f.tried[url] = now
	fetch := f.Fetch
	if fetch == nil {
		fetch = fetchJWKS
	}
	doc, err := fetch(ctx, url)
	var keys map[string]*ecdsa.PublicKey
	if err == nil {
		keys, err = FrontDoorKeys(doc)
	}
	if err != nil {
		slog.WarnContext(ctx, "the front door's JWKS could not be read ("+errorType(err)+")")
		return cached.keys
	}
	f.jwks[url] = jwksEntry{at: now, keys: keys}
	return keys
}

// Resolve is the caller a header names, or nil: the setting off, no header, or a header that
// does not verify (logged once per source in frontDoorLogInterval).
func (f *FrontDoor) Resolve(ctx context.Context, header, source string) (*Caller, error) {
	s, err := f.Settings(ctx)
	if err != nil {
		return nil, err
	}
	if !s.Ready() || header == "" {
		return nil, nil
	}
	token := pyStrip(header)
	identity, reason := VerifyFrontDoor(token, s, f.keys(ctx, s.JWKSURL, frontDoorKeyID(token)), f.now())
	if identity == nil {
		f.refused(ctx, source, reason)
		return nil, nil
	}
	return &Caller{Kind: KindPerson, Principal: identity.Principal, SessionKind: SessionFrontDoor,
		Expires: identity.Expires}, nil
}

func (f *FrontDoor) refused(ctx context.Context, source, reason string) {
	f.mu.Lock()
	now := f.now()
	if last, ok := f.logged[source]; ok && now.Sub(last) < frontDoorLogInterval {
		f.mu.Unlock()
		return
	}
	if f.logged == nil || len(f.logged) >= frontDoorSourcesMax {
		f.logged = map[string]time.Time{}
	}
	f.logged[source] = now
	f.mu.Unlock()
	// The reason and the source only: never the token or its claims.
	slog.WarnContext(ctx, "refused a front-door identity header ("+reason+"); serving the request as anonymous",
		"source", source)
}

type sourceKey struct{}

// withSource is ctx naming the peer a request came from, for the front door's log.
func withSource(ctx context.Context, remoteAddr string) context.Context {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		host = remoteAddr
	}
	return context.WithValue(ctx, sourceKey{}, host)
}

func sourceOf(ctx context.Context) string {
	if s, ok := ctx.Value(sourceKey{}).(string); ok && s != "" {
		return s
	}
	return "unknown"
}
