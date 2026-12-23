package find

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// Area names the person route in SCADBUDDY_CORE_AREAS.
	Area = "find"
	path = "/api/v1/find"
	// BodyMax is the most bytes a find's body holds: CodesMax QR codes of the largest size.
	BodyMax = 256 << 10
)

// Public are the area's routes.
func (r Runner) Public() []auth.Public {
	return []auth.Public{{
		Pattern: "POST " + path,
		Route:   auth.Route{Class: "api", Template: path},
		Handler: crud.Serve(func(req *http.Request) (any, error) {
			body, err := ReadRequest(req)
			if err != nil {
				return nil, err
			}
			return r.Find(req.Context(), body)
		}, BodyMax),
	}}
}

// ReadRequest is a find's JSON body.
func ReadRequest(r *http.Request) (Request, error) {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return Request{}, err
	}
	var req Request
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || dec.More() {
		return Request{}, httpx.Invalid(httpx.Issue{Loc: []string{"body"}, Msg: "Input should be a find request"})
	}
	if req.Definition == "" {
		return Request{}, httpx.Invalid(httpx.Issue{Loc: []string{"body", "definition"}, Msg: "Field required"})
	}
	return req, nil
}
