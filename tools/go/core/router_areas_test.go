package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/activities"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// noFileWrites lets newRouter mount the invoice uploads' routes; no test here calls it.
type noFileWrites struct{}

func (noFileWrites) SetFile(context.Context, activities.Input) (store.Answer, error) {
	return store.Answer{}, nil
}

// TestEveryAreaStartsTogether builds one router with every area on, as a deployment may:
// net/http's ServeMux panics on two patterns that overlap when neither is more specific, and
// an area alone does not show that. It runs without Postgres, so it leaves out area ws, which
// reads a setting at the start and has no pattern on the mux.
func TestEveryAreaStartsTogether(t *testing.T) {
	areas := slices.DeleteFunc(areaNames(), func(name string) bool { return name == "ws" })
	proxy, err := fleetProxy("http://fleet.invalid", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := newRouter(nil, http.NotFoundHandler(), &seal.Keys{}, strings.Join(areas, ","), "", callerPackages,
		nil, func(string) (string, bool) { return "", false }, nil,
		withInvoiceFileWrites(noFileWrites{}), withFleetProxy(proxy)); err != nil {
		t.Fatal(err)
	}
}

// The print library file's path overlaps the print recordings': each request goes to its own
// route, and a path both match goes to the recording's.
func TestThePrintLibraryFileAndTheRecordingsShareTheirPrefix(t *testing.T) {
	for _, areas := range []string{"print-library-file,print-recordings", "print-recordings,print-library-file"} {
		router, err := newRouter(nil, http.NotFoundHandler(), &seal.Keys{}, areas, "", nil, nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		const one, file = "/api/v1/prints/recordings/{recording_id}", "/api/v1/prints/{archive_id}/library-file"
		for _, c := range []struct{ method, path, want string }{
			{"GET", "/api/v1/prints/373/library-file", "GET " + file},
			{"PUT", "/api/v1/prints/373/library-file", "PUT " + file},
			{"DELETE", "/api/v1/prints/373/library-file", ""},
			{"GET", "/api/v1/prints/recordings/r1", "GET " + one},
			{"DELETE", "/api/v1/prints/recordings/r1", "DELETE " + one},
			{"GET", "/api/v1/prints/recordings/r1/conditions", "GET " + one + "/conditions"},
			{"GET", "/api/v1/prints/footage/p1", "GET /api/v1/prints/footage/{printer_id}"},
			{"GET", "/api/v1/prints/recordings/library-file", "GET " + one},
			{"GET", "/api/v1/prints/373", ""},
		} {
			got := ""
			for _, mux := range router.(*publicFront).muxes {
				if _, got = mux.Handler(httptest.NewRequest(c.method, c.path, nil)); got != "" {
					break
				}
			}
			if got != c.want {
				t.Errorf("%s: %s %s: %q, want %q", areas, c.method, c.path, got, c.want)
			}
		}
	}
}
