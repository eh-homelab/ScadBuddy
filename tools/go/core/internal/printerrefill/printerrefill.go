// Package printerrefill is area printer-refill (#9452): a registry printer's AMS auto-refill
// groups (Bambu Studio's "filament backup"), the slots that hold the same filament and take
// over from each other when one runs out, and whether auto-refill is on. The read takes only
// ScadBuddy's own stored LAN report (printer_reports.report), with no call to the printer or
// to Bambuddy, and decodes it as Bambu Studio does (decode.go). The switch (set.go) sends the
// printer Studio's command over ScadBuddy's LAN link, through Python's LanCommand workflow.
package printerrefill

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// Area names the route.
	Area = "printer-refill"
	path = "/api/v1/printers/{printer_id}/refill"
	// readTimeout gives a stuck read's connection back.
	readTimeout = 15 * time.Second
)

// Public is the area's routes, for core's router: the read, and the switch over commands
// (nil: the switch answers 503 writes_not_configured).
func Public(pool *pgxpool.Pool, _ *seal.Keys, commands LanCommands) map[string][]auth.Public {
	return map[string][]auth.Public{Area: {{
		Pattern: "GET " + path,
		Route:   auth.Route{Class: "api", Template: path},
		Handler: crud.Serve(func(r *http.Request) (any, error) { return read(r, pool) }, 0),
	}, {
		Pattern: "PUT " + path,
		Route:   auth.Route{Class: "api", Template: path},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { set(w, r, pool, commands) }),
	}}}
}

// PrinterRefill is the read's answer. With no stored report, seen_at, format, enabled,
// editable and supported are null and groups is empty.
type PrinterRefill struct {
	PrinterID string     `json:"printer_id"`
	SeenAt    *time.Time `json:"seen_at"`
	// Format is fila_backup or refill_info.
	Format *string `json:"format"`
	// Enabled is cfg bit 18; null when the report's cfg is missing or not a hex number.
	Enabled *bool `json:"enabled"`
	// Editable is true when the printer lets its RefillInfo groups be changed (fun2 bit 26).
	Editable *bool `json:"editable"`
	// Supported is whether the printer has auto-refill (Supported): the switch is sent only
	// when it is true.
	Supported *bool   `json:"supported"`
	Groups    []Group `json:"groups"`
}

// readError hides a read's cause from the log and keeps it for errors.As.
type readError struct{ err error }

func (e readError) Error() string { return "the printer's stored report could not be read" }
func (e readError) Unwrap() error { return e.err }

var errNoPrinter = errors.New("no printer has this id")

func read(r *http.Request, pool *pgxpool.Pool) (any, error) {
	printer := r.PathValue("printer_id")
	if !crud.IsUUID(printer) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"path", "printer_id"}, Msg: "Input should be a valid UUID"})
	}
	printer = strings.ToLower(printer)
	report, seenAt, err := storedReport(r.Context(), pool, printer)
	if errors.Is(err, errNoPrinter) {
		return nil, httpx.WithReason(http.StatusNotFound, "no printer has this id", "printer_not_found")
	}
	if err != nil {
		return nil, err
	}
	out := PrinterRefill{PrinterID: printer, Groups: []Group{}}
	if report == nil {
		return out, nil
	}
	decoded := Decode(report)
	at := seenAt.UTC()
	out.SeenAt, out.Format, out.Enabled, out.Editable, out.Groups = &at, &decoded.Format, decoded.Enabled, &decoded.Editable, decoded.Groups
	out.Supported = &decoded.Supported
	return out, nil
}

// storedReport is the printer's printer_reports row, nil with none. It is errNoPrinter when
// the registry holds no such printer.
func storedReport(ctx context.Context, pool *pgxpool.Pool, printer string) ([]byte, time.Time, error) {
	ctx, cancel := context.WithTimeout(ctx, readTimeout)
	defer cancel()
	var report []byte
	var seenAt *time.Time
	err := pool.QueryRow(ctx, `SELECT r.report, r.seen_at FROM printers AS p
		LEFT JOIN printer_reports AS r ON r.printer_id = p.id WHERE p.id = $1::uuid`, printer).Scan(&report, &seenAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, time.Time{}, errNoPrinter
	}
	if err != nil {
		return nil, time.Time{}, readError{err}
	}
	if report == nil || seenAt == nil {
		return nil, time.Time{}, nil
	}
	return report, *seenAt, nil
}
