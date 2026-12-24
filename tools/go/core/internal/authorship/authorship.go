// Package authorship says who a request's write is by, as Python's orders/actor.py does.
package authorship

import (
	"net/http"
	"regexp"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// authorPattern and sessionPattern are core/authorship.py _PRINCIPAL and _SESSION: the
// agent's X-ScadBuddy-Agent-Author and X-ScadBuddy-Agent-Author-Session.
var (
	authorPattern  = regexp.MustCompile(`^[\x21-\x7e]{1,300}$`)
	sessionPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// Actor is orders/models.py Actor: who made a write.
type Actor struct {
	Kind      string  `json:"kind"`
	Principal *string `json:"principal"`
	Session   *string `json:"session"`
	RunID     *string `json:"run_id"`
}

// Of is orders/actor.py current_actor: the agent its author headers name, when the
// caller is the agent's service credential (auth/authorship_rule.py: the agent's headers
// stand, whoever they name), else the browser, with the signed-in person's principal when
// there is one. Headers from any other caller name no author.
func Of(r *http.Request) (Actor, error) {
	author, err := Headers(r)
	if err != nil {
		return Actor{}, err
	}
	c := auth.CallerOf(r.Context())
	if author != nil && c.Kind == auth.KindService && c.Service != nil && c.Service.Caller == "agent" {
		return *author, nil
	}
	a := Actor{Kind: "browser"}
	if (c.Kind == auth.KindPerson || c.Kind == auth.KindToken) && c.Principal != "" {
		principal := c.Principal
		a.Principal = &principal
	}
	return a, nil
}

// Headers is core/authorship.py author_from, read before the caller is: nil when the
// request names neither an author nor a session (a tool alone labels nothing), else the
// agent they name. A malformed header, an empty one included, is a 400 from any caller.
func Headers(r *http.Request) (*Actor, error) {
	_, hasAuthor := header(r, "X-ScadBuddy-Agent-Author")
	_, hasSession := header(r, "X-ScadBuddy-Agent-Author-Session")
	if !hasAuthor && !hasSession {
		return nil, nil
	}
	const printable = " must be 1 to 300 printable characters, no spaces"
	const word = " must be 1 to 64 of A-Z, a-z, 0-9, _ and -"
	a := Actor{Kind: "agent"}
	for _, h := range []struct {
		name    string
		pattern *regexp.Regexp
		rule    string
		to      **string
	}{
		{"X-ScadBuddy-Agent-Author", authorPattern, printable, &a.Principal},
		{"X-ScadBuddy-Agent-Tool", authorPattern, printable, nil},
		{"X-ScadBuddy-Agent-Author-Session", sessionPattern, word, &a.Session},
		{"X-ScadBuddy-Flow-Run", sessionPattern, word, &a.RunID},
	} {
		v, ok := header(r, h.name)
		if !ok {
			continue
		}
		if !h.pattern.MatchString(v) {
			return nil, httpx.WithReason(http.StatusBadRequest, h.name+h.rule, "invalid_author")
		}
		if h.to != nil {
			*h.to = &v
		}
	}
	return &a, nil
}

// header is a request header's first value, and whether the request sent it at all: a sent
// empty value is there, as Starlette's headers.get gives "" for it.
func header(r *http.Request, name string) (string, bool) {
	v := r.Header.Values(name)
	if len(v) == 0 {
		return "", false
	}
	return v[0], true
}
