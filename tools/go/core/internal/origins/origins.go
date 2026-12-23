// Package origins is the rule for a browser socket from a page on ScadBuddy's own origin
// (core/origins.py): the realtime socket (internal/realtime) and a live terminal's socket
// (internal/fleet) take it.
package origins

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Rule is ScadBuddy's own origins: the public URL's (the stored setting public_url, else
// PublicURL, SCADBUDDY_PUBLIC_URL) and Allowed (SCADBUDDY_ALLOWED_ORIGINS).
type Rule struct {
	Pool      *pgxpool.Pool
	PublicURL string
	Allowed   []string
}

// FromEnv is the rule with its settings read from env.
func FromEnv(pool *pgxpool.Pool, env func(string) string) Rule {
	r := Rule{Pool: pool, PublicURL: env("SCADBUDDY_PUBLIC_URL")}
	for item := range strings.SplitSeq(env("SCADBUDDY_ALLOWED_ORIGINS"), ",") {
		if item = strings.TrimSpace(item); item != "" {
			r.Allowed = append(r.Allowed, item)
		}
	}
	return r
}

// Own says whether the request names an Origin that is one of the rule's, exactly once
// normalised. A request with no Origin is not a page on ScadBuddy's own origin, and no loopback
// origin passes unless the rule names it.
func (o Rule) Own(r *http.Request) bool {
	values := r.Header["Origin"]
	if len(values) == 0 || values[0] == "" {
		return false
	}
	norm, ok := Normalised(values[0])
	return ok && o.Named(r.Context(), norm)
}

// Named says whether norm, a normalised origin, is the public URL's or one of Allowed.
func (o Rule) Named(ctx context.Context, norm string) bool {
	public := o.PublicURL
	if stored, found, err := publicURL(ctx, o.Pool); err != nil {
		slog.WarnContext(ctx, "could not read the public URL", "error", err.Error())
	} else if found {
		public = ""
		_ = json.Unmarshal(stored, &public)
	}
	for _, candidate := range append([]string{public}, o.Allowed...) {
		if c, ok := Normalised(candidate); ok && candidate != "" && c == norm {
			return true
		}
	}
	return false
}

// publicURL is the stored setting public_url's JSON value; found is false when it has no row.
func publicURL(ctx context.Context, pool *pgxpool.Pool) (json.RawMessage, bool, error) {
	if pool == nil {
		return nil, false, nil
	}
	var value json.RawMessage
	err := pool.QueryRow(ctx, `SELECT value FROM settings WHERE name = 'public_url'`).Scan(&value)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	return value, err == nil, err
}

// Normalised is origins.py normalised_origin: scheme://host[:port], lower-cased, the default
// port dropped; ok is false when it is not http(s).
func Normalised(value string) (string, bool) {
	u, err := url.Parse(strings.TrimSpace(value))
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Hostname() == "" {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 0 || n > 65535 {
			return "", false
		}
		if n == 80 && u.Scheme == "http" || n == 443 && u.Scheme == "https" || n == 0 {
			port = ""
		} else {
			port = strconv.Itoa(n)
		}
	}
	out := u.Scheme + "://" + host
	if port != "" {
		out += ":" + port
	}
	return out, true
}
