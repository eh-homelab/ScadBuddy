// Package receiving is area receive-scans (#8778, design
// docs/superpowers/specs/2026-12-05-receive-by-rfid-design.md, Rulings D2, D3, D5, D10, D12):
// a receive scan is one streaming nfc.read (devices.StreamMaxTimeout) on the starter's phone,
// whose reads this package consumes (consumer.go, devices.Stream). Each Bambu tag's read is
// recorded through tagreads, kept as one receive_reads row per invoice and tray UID, matched
// to the invoice's lines by its variant (match.go), and answered to the phone with the tally.
//
// The area's public routes, class api, for a person or a delegate service that names the
// person in on_behalf_of (as the devices call route):
//
//   - POST /api/v1/inventory/invoices/{invoice_id}/receive-scans starts a scan;
//   - GET /api/v1/inventory/receive-scans/{scan_id}?wait_s= reads it and every read of its
//     invoice, holding while it scans when wait_s is above 0.
//
// Each refusal the area's routes answer carries `code` (coded): one that devices.Store.Start
// answers keeps its `reason` too, and a request that does not match a route's shape is
// receive_scan_invalid. The refusals that the gate or crud.Serve answer (401 and 403, a 413
// for a body too large, a 503 when the database is unavailable) are not the area's and carry
// none.
// Until the API has applied Migration, both routes answer 503 receive_scans_unavailable and
// the consumer owns no call.
package receiving

import (
	"context"
	"errors"
	"math/big"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/invoiceparse"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/tagreads"
)

const (
	// Area is the area's name in SCADBUDDY_CORE_AREAS.
	Area = "receive-scans"
	// Migration makes receive_scans and receive_reads. Until the API has applied it, the
	// routes answer 503 receive_scans_unavailable and the consumer owns no call.
	Migration = "20261205T0152Z_receive_scans"
	// StartPath and ScanPath are the area's routes.
	StartPath = "/api/v1/inventory/invoices/{invoice_id}/receive-scans"
	ScanPath  = "/api/v1/inventory/receive-scans/{scan_id}"
	// WaitMax bounds a read's wait_s, under a flow tool's timeout (plan Ruling 2).
	WaitMax = 100

	bodyMax = 4 << 10
	// titleMax is the most runes of a stream call's title (devices' bound).
	titleMax = 80
)

// Store is the area: its routes (Devices set) and the stream consumer (Reads set).
type Store struct {
	Pool *pgxpool.Pool
	// Devices starts a scan's call, reads who a route acts for, and ends a call past its
	// deadline. The routes need it.
	Devices *devices.Store
	// Reads records each read of a scan (tagreads.Reads.RecordDeviceRead). The consumer needs it.
	Reads *tagreads.Reads
	// Poll is how often a wait reads the scan again (default 500 ms).
	Poll time.Duration

	applied atomic.Bool
}

// Public are the area's routes.
func (s *Store) Public() []auth.Public {
	return []auth.Public{{
		Pattern: "POST " + StartPath,
		Route:   auth.Route{Class: "api", Template: StartPath},
		Handler: crud.Serve(coded(s.start), bodyMax),
	}, {
		Pattern: "GET " + ScanPath,
		Route:   auth.Route{Class: "api", Template: ScanPath},
		Handler: crud.Serve(coded(s.get), 0),
	}}
}

// ready says whether the API's ledger lists Migration; once it does, it is not read again.
func (s *Store) ready(ctx context.Context) (bool, error) {
	if s.applied.Load() {
		return true, nil
	}
	ok, err := devices.MigrationApplied(ctx, s.Pool, Migration)
	if ok {
		s.applied.Store(true)
	}
	return ok, err
}

// readyRoute is nil once Migration is applied, else 503 receive_scans_unavailable.
func (s *Store) readyRoute(ctx context.Context) error {
	ok, err := s.ready(ctx)
	if err != nil {
		return err
	}
	if !ok {
		return refused(http.StatusServiceUnavailable, "receive_scans_unavailable",
			"Receive scans wait for the API's database migration.")
	}
	return nil
}

// refused is one of the area's refusals, with its code.
func refused(status int, code, detail string, extra ...httpx.Field) *httpx.Problem {
	return &httpx.Problem{Status: status, Detail: detail,
		Extensions: append([]httpx.Field{{Key: "code", Value: code}}, extra...)}
}

// invalidCode is the code of a 4xx refusal with no code and no reason: a body, a field or a
// query value that does not match the route's shape.
const invalidCode = "receive_scan_invalid"

// coded is the route with a `code` on each of its refusals (withCode).
func coded(route func(*http.Request) (any, error)) func(*http.Request) (any, error) {
	return func(r *http.Request) (any, error) {
		out, err := route(r)
		return out, withCode(err)
	}
}

// withCode is err with a `code`: its `reason` when it has one (a refusal the devices store
// answers), else invalidCode for a 4xx. A refusal that has a code, and a 5xx, are kept as
// they are.
func withCode(err error) error {
	var p *httpx.Problem
	if !errors.As(err, &p) {
		return err
	}
	code := ""
	for _, f := range p.Extensions {
		if f.Key == "code" {
			return err
		}
		if s, ok := f.Value.(string); ok && f.Key == "reason" {
			code = s
		}
	}
	if code == "" && p.Status >= 400 && p.Status < 500 {
		code = invalidCode
	}
	if code == "" {
		return err
	}
	out := *p
	out.Extensions = append(append([]httpx.Field{}, p.Extensions...), httpx.Field{Key: "code", Value: code})
	return &out
}

func invoiceNotFound() error {
	return refused(http.StatusNotFound, "invoice_not_found", "That invoice does not exist.")
}

func scanNotFound() error {
	return refused(http.StatusNotFound, "scan_not_found", "That receive scan is not there.")
}

// invoiceOf is the invoice with its lines, or 404 invoice_not_found.
func invoiceOf(ctx context.Context, q store.Querier, id string) (wire.InvoiceDetail, error) {
	d, err := store.InvoiceGet(ctx, q, id)
	var r *problem.Refused
	if errors.As(err, &r) && r.Status == http.StatusNotFound {
		return d, invoiceNotFound()
	}
	return d, err
}

// linesFor are the invoice's lines as a scan of mode matches them: each line but an
// expense's or a personal one's, with the whole units this delivery brings as its room. In a draft that is what
// the line receives (received_units, else its billed units, quantity × pack_size); in an owed
// scan, its owed units. A line with no room is left out, so a tag of its variant is no_line.
func linesFor(d wire.InvoiceDetail, mode string) []Line {
	out := []Line{}
	for _, l := range d.Lines {
		if l.Kind == "expense" || l.Kind == "personal" {
			continue
		}
		room := l.BilledUnits
		if l.ReceivedUnits != nil {
			room = *l.ReceivedUnits
		}
		if mode == "owed" {
			room = l.OwedUnits
		}
		line := Line{Position: l.Position, Room: units(room)}
		if line.Room <= 0 {
			continue
		}
		if l.SKU != nil {
			if variant, refill, ok := invoiceparse.VariantID(*l.SKU); ok {
				line.VariantID, line.Refill = variant, refill
			}
		}
		out = append(out, line)
	}
	return out
}

// units is a decimal count's whole units.
func units(s string) int {
	r, ok := new(big.Rat).SetString(s)
	if !ok || r.Sign() <= 0 {
		return 0
	}
	return int(new(big.Int).Quo(r.Num(), r.Denom()).Int64())
}

// scanned says whether a line of lines has a variant to scan for.
func scanned(lines []Line) bool {
	for _, l := range lines {
		if l.VariantID != "" && l.Room > 0 {
			return true
		}
	}
	return false
}

// titleFor is the stream call's title: "Receive invoice <number>", within titleMax runes and
// with no control character.
func titleFor(number *string) string {
	title := "Receive invoice"
	if number != nil {
		clean := strings.Map(func(r rune) rune {
			if unicode.IsControl(r) {
				return -1
			}
			return r
		}, strings.TrimSpace(*number))
		if clean != "" {
			title += " " + clean
		}
	}
	if utf8.RuneCountInString(title) > titleMax {
		title = string([]rune(title)[:titleMax])
	}
	return strings.TrimSpace(title)
}

// started is the start's answer.
type started struct {
	ScanID   string `json:"scan_id"`
	CallID   string `json:"call_id"`
	Mode     string `json:"mode"`
	Expected int    `json:"expected"`
}

// start is POST …/invoices/{invoice_id}/receive-scans {device_id, run_id?, timeout_s?,
// on_behalf_of?}: 201 {scan_id, call_id, mode, expected}. Only a service delegate names a
// run_id; any other caller that does is 400 run_id_not_allowed, so a person cannot claim a
// run's scan or hold it from the run (plan Ruling F-3). A draft is scanned in mode draft by
// the run that holds its import claim (import_run_id is run_id, else 409 not_claimed); a
// confirmed invoice that owes units in mode owed; any other, or one with no line to scan for,
// is 409 nothing_to_receive. An open scan of the invoice is 409 scan_open with its scan_id when
// it is the caller's own run's, else 409 scan_held (openRefusal).
//
// The invoice is read twice: once to refuse before any call is made, and again under the
// invoice's lock in the transaction that inserts the call (devices.StartIn.Created), which
// writes the scan's row. So the row commits with its call, before the call reaches the phone,
// and the phone's first read finds the scan (plan Ruling T3-14).
func (s *Store) start(r *http.Request) (any, error) {
	ctx := r.Context()
	invoiceID := strings.ToLower(r.PathValue("invoice_id"))
	if !crud.IsUUID(invoiceID) {
		return nil, invoiceNotFound()
	}
	if err := s.readyRoute(ctx); err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "device_id", "run_id", "timeout_s", "on_behalf_of")
	if err != nil {
		return nil, err
	}
	kind, who, err := s.Devices.CallerOf(r, b)
	if err != nil {
		return nil, err
	}
	deviceID := b.UUID("device_id")
	runID := b.OptUUID("run_id")
	timeout := b.IntOr("timeout_s", devices.StreamMaxTimeout, 1, devices.StreamMaxTimeout)
	if err := b.Err(); err != nil {
		return nil, err
	}
	if runID != nil && auth.CallerOf(ctx).Kind != auth.KindService {
		return nil, refused(http.StatusBadRequest, "run_id_not_allowed",
			"Only a flow run's service names a run_id.")
	}
	// The scan keeps the starter's own kind, as a read of it names its viewer (visible, plan
	// Ruling T3-21); the call is a flow's when the scan is a run's.
	starter := kind
	if runID != nil {
		lower := strings.ToLower(*runID)
		runID, kind = &lower, "flow"
	}
	d, _, _, err := s.receivable(ctx, s.Pool, invoiceID, runID)
	if err != nil {
		return nil, err
	}
	args, err := httpx.Marshal(map[string]any{"stream": true, "title": titleFor(d.Number)})
	if err != nil {
		return nil, err
	}
	var out started
	created := func(ctx context.Context, tx pgx.Tx, callID string) error {
		// One start of an invoice at a time, so its one open scan is checked and made together.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('receive_scans:' || $1, 0))`,
			invoiceID); err != nil {
			return err
		}
		_, mode, lines, err := s.receivable(ctx, tx, invoiceID, runID)
		if err != nil {
			return err
		}
		var open string
		var call, holder *string
		err = tx.QueryRow(ctx, `SELECT id::text, call_id::text, run_id::text FROM receive_scans
			WHERE invoice_id = $1::uuid AND ended_at IS NULL`, invoiceID).Scan(&open, &call, &holder)
		if err == nil {
			ended, err := s.settle(ctx, tx, open, call)
			if err != nil {
				return err
			}
			if !ended {
				return openRefusal(open, holder, runID)
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		_, expected := Tally(lines, nil)
		out = started{CallID: callID, Mode: mode, Expected: expected}
		return tx.QueryRow(ctx, `INSERT INTO receive_scans (invoice_id, mode, run_id, device_id, call_id, started_by,
				caller_kind)
			VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::uuid, $6, $7) RETURNING id::text`,
			invoiceID, mode, runID, deviceID, callID, who, starter).Scan(&out.ScanID)
	}
	if _, _, err := s.Devices.Start(ctx, devices.StartIn{DeviceID: deviceID, CallerKind: kind, Caller: who,
		Method: "nfc.read", Args: args, TimeoutS: int(timeout), Created: created}); err != nil {
		if out.ScanID != "" {
			// The call committed with the scan but was not sent (devices ends it error): the
			// scan ends with it now, so no open scan names an ended call.
			if e := s.abandon(context.WithoutCancel(ctx), out.ScanID, out.CallID); e != nil {
				return nil, errors.Join(err, e)
			}
		}
		return nil, err
	}
	return &crud.Reply{Status: http.StatusCreated, Value: out}, nil
}

// openRefusal is the refusal of a start while the invoice has a scan open (plan Ruling T7-7):
// 409 scan_open with its scan_id when the open scan is the caller's own run's (a retried
// start), else 409 scan_held with no scan_id, so two runs never share a scan.
func openRefusal(scanID string, holder, runID *string) *httpx.Problem {
	if holder != nil && runID != nil && strings.EqualFold(*holder, *runID) {
		return refused(http.StatusConflict, "scan_open", "That invoice has a scan open.",
			httpx.Field{Key: "scan_id", Value: scanID})
	}
	return refused(http.StatusConflict, "scan_held", "Another scan is open on that invoice.")
}

// abandon ends a scan whose call was not sent: as its call ended (settle), else error. A scan
// whose row never committed is left as it is.
func (s *Store) abandon(ctx context.Context, scanID, callID string) error {
	ended, err := s.settle(ctx, s.Pool, scanID, &callID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil || ended {
		return err
	}
	_, err = s.Pool.Exec(ctx, `UPDATE receive_scans SET ended_at = now(), outcome = 'error'
		WHERE id = $1::uuid AND ended_at IS NULL`, scanID)
	return err
}

// receivable is the invoice, the mode a scan of it by runID takes and its lines as that mode
// matches them, or the refusal: 404 invoice_not_found, 409 not_claimed (a draft whose import
// claim is not runID's) or 409 nothing_to_receive (no line a tag can match).
func (s *Store) receivable(ctx context.Context, q store.Querier, invoiceID string, runID *string) (
	wire.InvoiceDetail, string, []Line, error) {
	d, err := invoiceOf(ctx, q, invoiceID)
	if err != nil {
		return d, "", nil, err
	}
	mode := "owed"
	if d.Status == "draft" {
		mode = "draft"
		if runID == nil || d.ImportRunID == nil || strings.ToLower(*d.ImportRunID) != *runID {
			return d, "", nil, refused(http.StatusConflict, "not_claimed",
				"A draft is scanned by the import run that holds its claim.")
		}
	}
	lines := linesFor(d, mode)
	if !scanned(lines) {
		return d, "", nil, refused(http.StatusConflict, "nothing_to_receive",
			"That invoice has no line a Bambu tag can be matched to that is still to come.")
	}
	return d, mode, lines, nil
}

// querier is a pool or a transaction.
type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// settle ends the scan once its call has ended: ended_at and outcome are the call's. When the
// call's retention deleted it first, the scan ends as its reads say (plan Ruling T3-19): done
// when it has a read (kept or counted), as a stream with a read ends done at its deadline,
// else gone. It ends the call first when its deadline has passed. It says whether the scan
// has ended.
func (s *Store) settle(ctx context.Context, q querier, scanID string, callID *string) (bool, error) {
	outcome, at := "", time.Now().UTC()
	if callID != nil {
		if _, err := s.Devices.Expire(ctx, *callID); err != nil {
			return false, err
		}
		var o *string
		var ended *time.Time
		err := q.QueryRow(ctx, `SELECT outcome, ended_at FROM device_calls WHERE id = $1::uuid`, *callID).Scan(&o, &ended)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
		case err != nil:
			return false, err
		case o == nil || ended == nil:
			return false, nil
		default:
			outcome, at = *o, *ended
		}
	}
	if outcome == "" {
		err := q.QueryRow(ctx, `SELECT CASE WHEN sc.repeats + sc.partials + sc.not_bambu > 0
				OR EXISTS (SELECT 1 FROM receive_reads r WHERE r.scan_id = sc.id) THEN 'done' ELSE 'gone' END
			FROM receive_scans sc WHERE sc.id = $1::uuid`, scanID).Scan(&outcome)
		if err != nil {
			return false, err
		}
	}
	_, err := q.Exec(ctx, `UPDATE receive_scans SET ended_at = $2, outcome = $3 WHERE id = $1::uuid AND ended_at IS NULL`,
		scanID, at, outcome)
	return err == nil, err
}

// scanRow is a receive_scans row.
type scanRow struct {
	id, invoiceID, mode, startedBy, callerKind string
	callID, outcome                            *string
	createdAt                                  time.Time
	endedAt                                    *time.Time
	repeats, partials, notBambu                int
}

const scanSelect = `SELECT id::text, invoice_id::text, mode, started_by, caller_kind, call_id::text, outcome, created_at,
	ended_at, repeats, partials, not_bambu FROM receive_scans`

func scanScan(row pgx.Row) (scanRow, error) {
	var sc scanRow
	err := row.Scan(&sc.id, &sc.invoiceID, &sc.mode, &sc.startedBy, &sc.callerKind, &sc.callID, &sc.outcome,
		&sc.createdAt, &sc.endedAt, &sc.repeats, &sc.partials, &sc.notBambu)
	return sc, err
}

// visible says whether the viewer (devices.Store.ViewerOf: kind "" for a person) may read the
// scan, by the devices read rule (plan Rulings T3-20, T3-21): the person it was started for, or
// a delegate that started it as that kind for that person. Its kind is the delegate's own, as
// ViewerOf answers it, never the call's flow kind of a run's scan.
func visible(sc scanRow, kind, who string) bool {
	return who != "" && sc.startedBy == who && (kind == "" || sc.callerKind == kind)
}

// get is GET …/receive-scans/{scan_id}?wait_s=0..100: the scan, its tally and every read of
// its invoice, oldest first, each with its holder read now. With wait_s it holds while the scan
// is scanning, until its call ends or wait_s passes. A scan the viewer may not read (visible)
// is 404 scan_not_found.
func (s *Store) get(r *http.Request) (any, error) {
	ctx := r.Context()
	scanID := strings.ToLower(r.PathValue("scan_id"))
	if !crud.IsUUID(scanID) {
		return nil, scanNotFound()
	}
	if err := s.readyRoute(ctx); err != nil {
		return nil, err
	}
	kind, who, err := s.Devices.ViewerOf(r)
	if err != nil {
		return nil, err
	}
	waitS, _, err := crud.QueryInt(r, "wait_s", 0, WaitMax)
	if err != nil {
		return nil, err
	}
	poll := s.Poll
	if poll <= 0 {
		poll = 500 * time.Millisecond
	}
	until := time.Now().Add(time.Duration(waitS) * time.Second)
	for {
		sc, err := scanScan(s.Pool.QueryRow(ctx, scanSelect+` WHERE id = $1::uuid`, scanID))
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && !visible(sc, kind, who)) {
			return nil, scanNotFound()
		}
		if err != nil {
			return nil, err
		}
		if sc.endedAt == nil {
			ended, err := s.settle(ctx, s.Pool, sc.id, sc.callID)
			if err != nil {
				return nil, err
			}
			if ended {
				continue
			}
		}
		left := time.Until(until)
		if sc.endedAt != nil || left <= 0 {
			return s.view(ctx, sc)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(min(poll, left)):
		}
	}
}

// The view's JSON.
type (
	scanView struct {
		ID          string     `json:"id"`
		InvoiceID   string     `json:"invoice_id"`
		Mode        string     `json:"mode"`
		State       string     `json:"state"`
		CallOutcome *string    `json:"call_outcome"`
		CallError   *string    `json:"call_error"`
		CreatedAt   crud.Time  `json:"created_at"`
		EndedAt     *crud.Time `json:"ended_at"`
		Repeats     int        `json:"repeats"`
		Partials    int        `json:"partials"`
		NotBambu    int        `json:"not_bambu"`
	}
	tallyView struct {
		Matched  int `json:"matched"`
		Expected int `json:"expected"`
	}
	holderView struct {
		SpoolID  string  `json:"spool_id"`
		ItemID   *string `json:"item_id"`
		Costed   bool    `json:"costed"`
		Archived bool    `json:"archived"`
		Received bool    `json:"received"`
	}
	readView struct {
		ID        string      `json:"id"`
		Seq       int         `json:"seq"`
		At        crud.Time   `json:"at"`
		TrayUID   string      `json:"tray_uid"`
		TagUID    string      `json:"tag_uid"`
		TagID     *string     `json:"tag_id"`
		VariantID *string     `json:"variant_id"`
		Colour    *string     `json:"colour"`
		Lines     []int       `json:"lines"`
		Choice    *int        `json:"choice"`
		Holder    *holderView `json:"holder"`
	}
	view struct {
		Scan  scanView   `json:"scan"`
		Tally tallyView  `json:"tally"`
		Reads []readView `json:"reads"`
	}
)

// state is a scan's state: scanning while its call runs, ended when it ended done (the
// person's Done or, with a read, its deadline; or, with a read, a call retention deleted),
// else failed.
func state(sc scanRow) string {
	switch {
	case sc.endedAt == nil:
		return "scanning"
	case sc.outcome != nil && *sc.outcome == "done":
		return "ended"
	}
	return "failed"
}

func (s *Store) view(ctx context.Context, sc scanRow) (*view, error) {
	d, err := invoiceOf(ctx, s.Pool, sc.invoiceID)
	if err != nil {
		return nil, err
	}
	reads, err := readsOf(ctx, s.Pool, sc.invoiceID)
	if err != nil {
		return nil, err
	}
	out := &view{Scan: scanView{ID: sc.id, InvoiceID: sc.invoiceID, Mode: sc.mode, State: state(sc),
		CallOutcome: sc.outcome, CreatedAt: crud.Time(sc.createdAt), Repeats: sc.repeats, Partials: sc.partials,
		NotBambu: sc.notBambu}, Reads: reads}
	if sc.endedAt != nil {
		at := crud.Time(*sc.endedAt)
		out.Scan.EndedAt = &at
	}
	if sc.callID != nil && sc.outcome != nil && *sc.outcome != "done" {
		err := s.Pool.QueryRow(ctx, `SELECT result ->> 'error' FROM device_calls WHERE id = $1::uuid`, *sc.callID).
			Scan(&out.Scan.CallError)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
	}
	out.Tally.Matched, out.Tally.Expected = Tally(linesFor(d, sc.mode), assigned(reads))
	return out, nil
}

// assigned are the reads the tally counts: every read but one whose spool an invoice line
// received before.
func assigned(reads []readView) []Assigned {
	out := make([]Assigned, 0, len(reads))
	for _, r := range reads {
		if r.Holder != nil && r.Holder.Received {
			continue
		}
		out = append(out, Assigned{Lines: r.Lines, Choice: r.Choice})
	}
	return out
}

// holderSQL is the spool bound to the tag of the UID $1 (or r.tag_uid): its item (its unit's,
// else its type's), costed as store/candidates.go adoptSQL reads it, archived when the spool
// is or its unit is not in stock, received when the spool or its unit has an invoice line.
const holderSQL = `SELECT s.id::text AS spool_id, coalesce(un.item_id, t.item_id)::text AS item_id,
		(coalesce(NOT un.cost_unknown, false) OR s.cost_per_kg IS NOT NULL) AS costed,
		(s.archived_at IS NOT NULL OR coalesce(un.status <> 'in_stock', false)) AS archived,
		(s.invoice_line_id IS NOT NULL OR un.invoice_line_id IS NOT NULL) AS received
	FROM filament_tag_uids u
	JOIN filament_tag_bindings b ON b.tag_id = u.tag_id AND b.unbound_at IS NULL
	JOIN filament_spools s ON s.id = b.spool_id
	LEFT JOIN stock_units un ON un.id = s.unit_id
	LEFT JOIN filament_spool_types t ON t.id = s.type_id`

// readsSQL is every read of the invoice $1, oldest first, with its holder.
var readsSQL = `SELECT r.id::text, r.seq, r.at, r.tray_uid, r.tag_uid, r.tag_id::text, r.variant_id, r.colour, r.lines,
	r.choice, h.spool_id, h.item_id, h.costed, h.archived, h.received
FROM receive_reads r
LEFT JOIN LATERAL (` + holderSQL + ` WHERE u.uid = r.tag_uid) h ON true
WHERE r.invoice_id = $1::uuid ORDER BY r.seq`

func readsOf(ctx context.Context, q interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}, invoiceID string) ([]readView, error) {
	rows, err := q.Query(ctx, readsSQL, invoiceID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (readView, error) {
		var v readView
		var at time.Time
		var spool, item *string
		var costed, archived, received *bool
		err := row.Scan(&v.ID, &v.Seq, &at, &v.TrayUID, &v.TagUID, &v.TagID, &v.VariantID, &v.Colour, &v.Lines, &v.Choice,
			&spool, &item, &costed, &archived, &received)
		v.At = crud.Time(at)
		if v.Lines == nil {
			v.Lines = []int{}
		}
		if spool != nil {
			v.Holder = &holderView{SpoolID: *spool, ItemID: item, Costed: deref(costed), Archived: deref(archived),
				Received: deref(received)}
		}
		return v, err
	})
}

func deref(b *bool) bool { return b != nil && *b }
