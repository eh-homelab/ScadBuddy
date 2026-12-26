package devices

// The phone's print notices (#11911): what each printer has to say, as Gooey `notification`
// surfaces. Which printers, the words and the markup are the web bell's (tools/go/gooeypages
// printers/notice.go). Core reads the printers from Python as the device's owner, and keeps
// nothing: a phone reads its notices again with each heartbeat. So a printer whose read failed
// has no notice here, where the bell keeps its last card. Core names it as unread, and the
// phone leaves what it shows of it.

import (
	"encoding/json"
	"net/http"
	"net/url"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/gooeypages/printers"
)

// DeviceNotice is one notice as the phone gets it.
type DeviceNotice struct {
	// ID is the surface's id: a printer has one notice, which a later read brings up to date.
	ID string `json:"id"`
	// Attention says that a person has to look, so the phone may make a sound.
	Attention bool `json:"attention"`
	// News is the same for as long as the notice says the same thing (printers.Notice.News).
	News string `json:"news"`
	// Path is the web page that a tap opens.
	Path string `json:"path"`
	// Snapshot is the surface's tree: a gooey.serve.v1.Snapshot in the proto JSON mapping.
	Snapshot json.RawMessage `json:"snapshot"`
}

// notices is GET /api/v1/devices/notices: the notices of the printers, those that need a
// person first. A read that failed is a 503, and the phone keeps what it shows.
func (s *Store) notices(r *http.Request, d Device) (any, error) {
	reply, err := s.python(r, d, assertedPrinters, RoutePrinters, http.MethodGet, printers.Path, "", nil)
	if err != nil {
		return nil, err
	}
	utc := func(t time.Time) string { return t.UTC().Format("15:04") }
	read, unread, err := printers.Notices(reply.Status, reply.Body, utc)
	if err != nil {
		return nil, httpx.WithReason(http.StatusServiceUnavailable, "The printers could not be read.", "printers_unread")
	}
	out := make([]DeviceNotice, len(read))
	for i, n := range read {
		snapshot, err := n.Snapshot()
		if err != nil {
			return nil, err
		}
		out[i] = DeviceNotice{ID: n.Surface.ID, Attention: n.Attention, News: n.News,
			Path: "/printers/" + url.PathEscape(n.Printer), Snapshot: snapshot}
	}
	return map[string]any{"notices": out, "unread": unread}, nil
}
