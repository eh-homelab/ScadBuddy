// Package registry is fleetd's client of core's session registry routes (#7985, #8003):
// PUT …/fleet-rotator/machines/{machine_id} and
// PUT …/fleet-rotator/machines/{machine_id}/sessions/{session_id}. It sends a personal
// access token from a file as `Authorization: Bearer`, as bambuddy-fs does (#8041), over
// https only (http only to localhost), and reads the file again for every request.
package registry

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
)

// path is the fleet-rotator caller's routes, under the API root (…/api/v1).
const path = "/internal/crud/fleet-rotator"

// requestTimeout bounds each request.
const requestTimeout = 30 * time.Second

// blobTimeout bounds a PUT of up to 32 MiB to the blob store, and a commit, for which core
// copies those bytes to their readable key.
const blobTimeout = 5 * time.Minute

var (
	// ErrRouteMissing is a 404 with no problem reason: the route is not there, as an older
	// core pod answers during a rollout (measured on prod, 2026-11-26). It is transient: try
	// again at the next scan.
	ErrRouteMissing = errors.New("core has no such route yet (an older core during a rollout?)")
	// ErrUnknownMachine is core's 404 unknown-machine: register the machine again.
	ErrUnknownMachine = errors.New("core does not know this machine")
	// ErrNotSent marks a Call that failed before its request went out, such as a token file
	// that does not read: core got nothing.
	ErrNotSent = errors.New("the request was not sent")
)

// notSent is an error from before a request went out. Its text is the cause's.
type notSent struct{ err error }

func (n notSent) Error() string   { return n.err.Error() }
func (n notSent) Unwrap() []error { return []error{n.err, ErrNotSent} }

// ProblemError is an answer that is not 2xx, with its problem reason when it has one.
// Detail is core's text: log it on stderr only. Issues are a 422's fields (core's httpx.Invalid).
// RetryAfter is the answer's Retry-After header, 0 when it has none or one that does not parse.
type ProblemError struct {
	Status         int
	Reason, Detail string
	Issues         []Issue
	RetryAfter     time.Duration
}

// retryAfter is h's Retry-After, in seconds or as an HTTP date, or 0.
func retryAfter(h http.Header) time.Duration {
	v := strings.TrimSpace(h.Get("Retry-After"))
	if v == "" {
		return 0
	}
	if s, err := strconv.Atoi(v); err == nil {
		return max(time.Duration(s)*time.Second, 0)
	}
	if at, err := http.ParseTime(v); err == nil {
		return max(time.Until(at), 0)
	}
	return 0
}

// Issue is one field a 422 names: its location (such as body, config_dir) and core's text.
type Issue struct {
	Loc []string `json:"loc"`
	Msg string   `json:"msg"`
}

func (p *ProblemError) Error() string {
	s := fmt.Sprintf("core answered %d", p.Status)
	if p.Reason != "" {
		s += " (" + p.Reason + ")"
	}
	if p.Detail != "" {
		s += ": " + p.Detail
	}
	return s
}

// Client writes this machine's registry rows.
type Client struct {
	base      string
	tokenFile string
	http      *http.Client
	// blobs has the longer timeout: the PUTs to the blob store's presigned URLs, which carry
	// no token, and the commits.
	blobs *http.Client
}

type options struct {
	base http.RoundTripper
	wrap func(http.RoundTripper) http.RoundTripper
}

// Option configures New.
type Option func(*options)

// WithBaseTransport sets the transport under any wrapper (a test's TLS client).
func WithBaseTransport(rt http.RoundTripper) Option { return func(o *options) { o.base = rt } }

// WrapTransport wraps the transport, such as (*telemetry.Telemetry).Transport.
func WrapTransport(wrap func(http.RoundTripper) http.RoundTripper) Option {
	return func(o *options) { o.wrap = wrap }
}

// CheckAPI refuses an API root that is not https, unless it is http to localhost.
func CheckAPI(api string) (*url.URL, error) {
	u, err := url.Parse(api)
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("--api %q is not a URL like https://host/api/v1", api)
	}
	switch u.Scheme {
	case "https":
		return u, nil
	case "http":
		if isLocal(u.Hostname()) {
			return u, nil
		}
		return nil, errors.New("--api must be https: the token is sent only over https, or http to localhost")
	}
	return nil, fmt.Errorf("--api must be https, not %q", u.Scheme)
}

func isLocal(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// New is a client of the API root api (like https://host/api/v1) with the token in
// tokenFile.
func New(api, tokenFile string, opts ...Option) (*Client, error) {
	if _, err := CheckAPI(api); err != nil {
		return nil, err
	}
	if tokenFile == "" {
		return nil, errors.New("no token file: pass --token-file or set $FLEETD_TOKEN_FILE")
	}
	o := options{base: http.DefaultTransport}
	for _, f := range opts {
		f(&o)
	}
	rt := o.base
	if o.wrap != nil {
		rt = o.wrap(rt)
	}
	return &Client{
		base:      strings.TrimRight(api, "/") + path,
		tokenFile: tokenFile,
		http: &http.Client{
			Timeout:   requestTimeout,
			Transport: rt,
			// A redirect could take the token to another scheme or host: never follow one.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		blobs: &http.Client{
			Timeout:       blobTimeout,
			Transport:     rt,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

// token is the token file's contents, trimmed, read now.
func (c *Client) token() (string, error) {
	b, err := os.ReadFile(c.tokenFile)
	if err != nil {
		return "", fmt.Errorf("reading the token file: %w", err)
	}
	t := strings.TrimSpace(string(b))
	if t == "" {
		return "", errors.New("the token file is empty")
	}
	return t, nil
}

func machinePath(id string) string { return "/machines/" + url.PathEscape(id) }

// PutMachine registers the machine, or refreshes its facts and last_seen.
func (c *Client) PutMachine(ctx context.Context, m discover.Machine) error {
	return c.put(ctx, machinePath(m.ID), m)
}

// PutSession writes the session's row on the machine, whole.
func (c *Client) PutSession(ctx context.Context, machineID string, r discover.Row) error {
	return c.put(ctx, machinePath(machineID)+"/sessions/"+url.PathEscape(r.SessionID), r)
}

func (c *Client) put(ctx context.Context, route string, body any) error {
	token, err := c.token()
	if err != nil {
		return err
	}
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, c.base+route, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode/100 == 2 {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<20))
		return nil
	}
	return problemOf(res)
}

// SetArchived sets or clears core's archive mark on a session's row on this machine (#11410). Core
// refuses to archive a session that still runs (409 session-live) and a session it has no row
// of on the machine (404 unknown-session). It answers where the push of the session's files
// stands; nil when core asked for none.
func (c *Client) SetArchived(ctx context.Context, machineID, sessionID string, archived bool) (*PushState, error) {
	return c.archived(ctx, http.MethodPut, machineID, sessionID, map[string]bool{"archived": archived})
}

// PushState is where the push of an archived session's files stands: Unsent is nil until the
// machine's `fleetd run` answers.
type PushState struct {
	Files  *int `json:"files"`
	Unsent *int `json:"unsent"`
}

// ArchivePush reads where the push of a session's files stands; nil when there is none, such as
// a session whose mark was cleared.
func (c *Client) ArchivePush(ctx context.Context, machineID, sessionID string) (*PushState, error) {
	return c.archived(ctx, http.MethodGet, machineID, sessionID, nil)
}

func (c *Client) archived(ctx context.Context, method, machineID, sessionID string, body any) (*PushState, error) {
	var out struct {
		Push *PushState `json:"push"`
	}
	err := c.Call(ctx, method, machinePath(machineID)+"/sessions/"+url.PathEscape(sessionID)+"/archived", body, &out)
	return out.Push, err
}

func problemOf(res *http.Response) error {
	var p struct {
		Detail string  `json:"detail"`
		Reason string  `json:"reason"`
		Errors []Issue `json:"errors"`
	}
	_ = json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&p)
	if res.StatusCode == http.StatusNotFound && p.Reason == "" {
		return ErrRouteMissing
	}
	pe := &ProblemError{Status: res.StatusCode, Reason: p.Reason, Detail: p.Detail, Issues: p.Errors,
		RetryAfter: retryAfter(res.Header)}
	if p.Reason == "unknown-machine" {
		return fmt.Errorf("%w: %w", ErrUnknownMachine, pe)
	}
	return pe
}

// Call sends one request to route under the fleet-rotator routes, with body as JSON (none
// when nil), and decodes a 2xx answer into out (when not nil). Its errors are those of the
// registry PUTs: ErrRouteMissing, ErrUnknownMachine or a *ProblemError (#7988, #7989). An
// error from before the request goes out is also ErrNotSent.
func (c *Client) Call(ctx context.Context, method, route string, body, out any) error {
	token, err := c.token()
	if err != nil {
		return notSent{err}
	}
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return notSent{err}
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+route, rd)
	if err != nil {
		return notSent{err}
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		return problemOf(res)
	}
	if out == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<20))
		return nil
	}
	return json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(out)
}

// Dial opens a WebSocket to route under the fleet-rotator routes: the API root's URL as wss (ws
// for http to localhost), with header and the token as `Authorization: Bearer`, and no redirect
// followed. requestTimeout bounds the handshake only. An answer that is not 101 is the same error
// as Call's, such as a *ProblemError with Status 403; an error from before the request goes out
// is also ErrNotSent.
func (c *Client) Dial(ctx context.Context, route string, header http.Header) (*websocket.Conn, error) {
	token, err := c.token()
	if err != nil {
		return nil, notSent{err}
	}
	h := header.Clone()
	if h == nil {
		h = http.Header{}
	}
	h.Set("Authorization", "Bearer "+token)
	u := c.base + route
	if rest, ok := strings.CutPrefix(u, "https://"); ok {
		u = "wss://" + rest
	} else if rest, ok := strings.CutPrefix(u, "http://"); ok {
		u = "ws://" + rest
	}
	conn, res, err := websocket.Dial(ctx, u, &websocket.DialOptions{HTTPClient: c.http, HTTPHeader: h})
	if err != nil {
		if res != nil && res.StatusCode != http.StatusSwitchingProtocols {
			return nil, problemOf(res)
		}
		return nil, err
	}
	return conn, nil
}
