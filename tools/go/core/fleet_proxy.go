package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

// fleetProxyVariable names the fleet server's URL. Set, core serves the Fleet page's
// `/fleet/api/sessions`, `/fleet/api/rotations`, `/fleet/api/continue`, `/fleet/api/channels`
// and `/fleet/api/channels/{channel}/messages` itself, for a caller
// of the class "person" (fleetProxy), by forwarding each to the fleet server's `/api/…` route. The page then
// works on every host that reaches core, not only on the LAN host whose route goes to the fleet
// server directly (eh-homelab/clusters#4657). Every such person sees and may continue every
// machine's sessions, as the LAN may (the owner's decision of 2026-12-01). Unset, core serves
// none of them.
const fleetProxyVariable = "SCADBUDDY_CORE_FLEET_URL"

// fleetProxyBodyMax bounds a continue's body: the fleet server takes one target and no text.
const fleetProxyBodyMax = 64 * 1024

// fleetProxy is the Fleet page's routes, forwarded to the fleet server at raw (an http:// or
// https:// URL). Each is a "person" route that sets auth.Route.PersonAlso, and the handler itself
// admits only a caller that passes the class (auth.PassesPerson: a person signed in themselves,
// or a caller the setting auth.PersonAlsoSetting names) whose request carries
// X-ScadBuddy-Request: 1, in every SCADBUDDY_AUTH_MODE. The forward carries no cookie,
// no Authorization and no X-Forwarded-* header: the fleet server has no auth of its own and is
// told nothing about the caller. Nothing is mounted when raw is empty.
func fleetProxy(raw string, tel *telemetry.Telemetry) ([]auth.Public, error) {
	if raw == "" {
		return nil, nil
	}
	target, err := url.Parse(raw)
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") || target.Host == "" ||
		target.RawQuery != "" || target.Fragment != "" || target.User != nil {
		return nil, errors.New(fleetProxyVariable + " is an http:// or https:// URL with no query")
	}
	base := strings.TrimSuffix(target.Path, "/")
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = 30 * time.Second
	proxy := &httputil.ReverseProxy{
		Transport: tel.Transport(transport, target.Hostname()),
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out.URL.Scheme, p.Out.URL.Host = target.Scheme, target.Host
			p.Out.URL.Path = base + "/api/" + strings.TrimPrefix(p.In.URL.Path, "/fleet/api/")
			p.Out.URL.RawPath = ""
			p.Out.URL.RawQuery = p.In.URL.RawQuery
			p.Out.Host = target.Host
			// Rewrite drops the hop-by-hop and X-Forwarded-* headers; these are the caller's own.
			for _, h := range []string{"Cookie", "Authorization", auth.RequestHeader, "Origin", "Referer"} {
				p.Out.Header.Del(h)
			}
		},
		ModifyResponse: func(r *http.Response) error {
			// The fleet server sets no cookie; one it did set must not land on ScadBuddy's origin.
			r.Header.Del("Set-Cookie")
			r.Header.Set("Cache-Control", "no-store")
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			slog.WarnContext(r.Context(), "the fleet server did not answer", "path", r.URL.Path, "error", err.Error())
			// JSON, so the page reads it as the fleet failing, not as the path being absent.
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"detail":"the fleet server did not answer"}`))
		},
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The gate refuses others only in enforce; the forward refuses them in every mode.
		if !auth.PassesPerson(r.Context()) {
			httpx.WriteProblem(w, r, httpx.WithReason(http.StatusForbidden, "only a person signed in themselves, or a caller the setting "+
				auth.PersonAlsoSetting+" names, may do this", "not_a_person"))
			return
		}
		// The fleet's continue changes what sessions do: a request from another site's page,
		// which cannot send this header without a preflight, is refused here too.
		if r.Header.Get(auth.RequestHeader) != "1" {
			httpx.WriteProblem(w, r, httpx.WithReason(http.StatusForbidden, "a signed-in request from the page carries "+auth.RequestHeader+": 1", "no_request_header"))
			return
		}
		// Read whole before the forward, so a body over the limit is the caller's 413, never a
		// failed forward's 502.
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, fleetProxyBodyMax))
		if err != nil {
			if tooLarge := (*http.MaxBytesError)(nil); errors.As(err, &tooLarge) {
				httpx.WriteProblem(w, r, httpx.WithReason(http.StatusRequestEntityTooLarge,
					fmt.Sprintf("a fleet request's body is at most %d bytes", fleetProxyBodyMax), "body_too_large"))
				return
			}
			httpx.WriteProblem(w, r, httpx.WithReason(http.StatusBadRequest, "the request's body could not be read", "unreadable_body"))
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		r.ContentLength = int64(len(body))
		proxy.ServeHTTP(w, r)
	})
	person := func(method, path string) auth.Public {
		return auth.Public{Pattern: method + " " + path, Handler: handler, Route: auth.Route{Class: "person", Template: path, PersonAlso: true}}
	}
	slog.Info("core forwards the Fleet page's routes to the fleet server", "host", target.Host)
	return []auth.Public{
		person("GET", "/fleet/api/sessions"),
		person("GET", "/fleet/api/rotations"),
		person("POST", "/fleet/api/continue"),
		person("GET", "/fleet/api/channels"),
		person("GET", "/fleet/api/channels/{channel}/messages"),
	}, nil
}
