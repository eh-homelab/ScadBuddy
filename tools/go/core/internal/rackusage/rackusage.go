// Package rackusage is area printer-rack-usage (#10307): what each hotend on a registry
// printer's nozzle rack has printed, read from ScadBuddy's own stored LAN report
// (printer_reports.report's device.nozzle) and the rack_nozzle_* tables, with no call to
// Bambuddy. Python's GET /api/v1/print/printers/{bambuddy id}/rack-usage reads the same
// counts for a Bambuddy printer from Bambuddy's status; the answer here is its
// PrinterRackUsage, keyed by the registry id.
package rackusage

import (
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/filamentids"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
)

const (
	// Area names the route.
	Area = "printer-rack-usage"
	path = "/api/v1/printers/{printer_id}/rack-usage"
)

// PublicAreas is the area's route, for core's router.
func PublicAreas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	return map[string][]auth.Public{Area: {{
		Pattern: "GET " + path,
		Route:   auth.Route{Class: "api", Template: path},
		Handler: crud.Serve(func(r *http.Request) (any, error) { return read(r, pool) }, 0),
	}}}
}

// PrinterRackUsage is api/printing.py PrinterRackUsage with the registry id.
type PrinterRackUsage struct {
	PrinterID string            `json:"printer_id"`
	Hotends   []RackHotendUsage `json:"hotends"`
}

// RackHotendUsage is api/printing.py RackHotendUsage.
type RackHotendUsage struct {
	Position         int        `json:"position"`
	Serial           *string    `json:"serial"`
	NozzleDiameter   string     `json:"nozzle_diameter"`
	NozzleType       string     `json:"nozzle_type"`
	HighFlow         bool       `json:"high_flow"`
	Wear             *int       `json:"wear"`
	FilamentID       *string    `json:"filament_id"`
	FilamentName     *string    `json:"filament_name"`
	FilamentMaterial *string    `json:"filament_material"`
	FilamentColour   *string    `json:"filament_colour"`
	Spools           []SpoolUse `json:"spools"`
	Prints           int64      `json:"prints"`
	PrintSeconds     int64      `json:"print_seconds"`
	Grams            float64    `json:"grams"`
	Pending          int64      `json:"pending"`
	FirstSeenAt      *time.Time `json:"first_seen_at"`
	LastUsedAt       *time.Time `json:"last_used_at"`
}

func read(r *http.Request, pool *pgxpool.Pool) (any, error) {
	printer := r.PathValue("printer_id")
	if !crud.IsUUID(printer) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"path", "printer_id"}, Msg: "Input should be a valid UUID"})
	}
	printer = strings.ToLower(printer)
	block, err := nozzleBlock(r.Context(), pool, printer)
	if errors.Is(err, errNoPrinter) {
		return nil, httpx.WithReason(http.StatusNotFound, "no printer has this id", "printer_not_found")
	}
	if err != nil {
		return nil, err
	}
	rack := Rack(block)
	serials := make([]string, 0, len(rack))
	for _, h := range rack {
		serials = append(serials, h.Serial)
	}
	usage, history, err := readUsage(r.Context(), pool, serials)
	if err != nil {
		return nil, err
	}
	out := PrinterRackUsage{PrinterID: printer, Hotends: []RackHotendUsage{}}
	for _, h := range rack {
		out.Hotends = append(out.Hotends, hotendOf(h, usage, history))
	}
	return out, nil
}

// hotendOf is get_printer_rack_usage's row of one position.
func hotendOf(h Hotend, usage map[string]Usage, history map[string][]SpoolUse) RackHotendUsage {
	var use Usage
	spools := []SpoolUse{}
	if h.Serial != "" {
		use = usage[h.Serial]
		if found := history[h.Serial]; found != nil {
			spools = found
		}
	}
	row := RackHotendUsage{
		Position:       h.Position,
		Serial:         orNil(h.Serial),
		NozzleDiameter: h.NozzleDiameter,
		NozzleType:     h.NozzleType,
		HighFlow:       h.HighFlow(),
		Wear:           h.Wear,
		FilamentID:     orNil(h.FilamentID),
		FilamentColour: rackColour(h.FilamentColour),
		Spools:         spools,
		Prints:         use.Prints,
		PrintSeconds:   use.PrintSeconds,
		Grams:          use.Grams,
		Pending:        use.Pending,
		FirstSeenAt:    use.FirstSeenAt,
		LastUsedAt:     use.LastUsedAt,
	}
	if profile, ok := filamentids.Lookup(h.FilamentID); ok {
		row.FilamentName, row.FilamentMaterial = &profile.Name, &profile.Material
	}
	return row
}

func orNil(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

var hexColour = regexp.MustCompile(`^[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$`)

// rackColour is rack/rank.py rack_color: #RRGGBB, or nil for a zero alpha (the rack's
// 00000000 for a hotend with nothing loaded) and for what is not a colour
// (bambuddy/filaments.py normalise_colour).
func rackColour(raw string) *string {
	text := strings.TrimLeft(strings.TrimSpace(raw), "#")
	if len(text) == 8 && strings.EqualFold(text[6:], "00") {
		return nil
	}
	if !hexColour.MatchString(text) {
		return nil
	}
	colour := "#" + strings.ToUpper(text[:6])
	return &colour
}
