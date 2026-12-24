package spooloffers

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/eventrules"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/unknowntrays"
)

const (
	listPath    = "/api/v1/filament/spool-offers"
	dismissPath = listPath + "/{id}/dismiss"
)

// Spool names a spool.
type Spool struct {
	ID   string `json:"id"`
	Code string `json:"code"`
}

// Slot names a printer's AMS slot.
type Slot struct {
	Printer string `json:"printer_name"`
	Slot    string `json:"slot"`
}

// Box is the dry box an offer puts the spool in.
type Box struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Code string `json:"code"`
	// LeftBy is the spool that went from the box into the AMS.
	LeftBy Spool `json:"left_by"`
}

// Tray is the unknown tray an offer says the spool is in.
type Tray struct {
	ID string `json:"id"`
	Slot
}

// Offer is one offer in the list's JSON. Box is set for the kind box, Tray for the kind slot.
type Offer struct {
	ID       string    `json:"id"`
	Kind     string    `json:"kind"`
	Spool    Spool     `json:"spool"`
	CameFrom Slot      `json:"came_from"`
	CameOut  time.Time `json:"came_out_at"`
	Box      *Box      `json:"box"`
	Tray     *Tray     `json:"tray"`
}

// Listing is the list route's answer.
type Listing struct {
	Offers []Offer `json:"offers"`
}

// Public are the routes by area name. They are part of the unknown-spool flow's areas: the
// list where that list is read, the dismiss where its dismiss is.
func Public(pool *pgxpool.Pool, offers *eventrules.Offers) map[string][]auth.Public {
	list := auth.Public{
		Pattern: "GET " + listPath,
		Route:   auth.Route{Class: "api", Template: listPath},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			listing, err := List(r.Context(), pool, offers)
			if err != nil {
				httpx.WriteProblem(w, r, crud.ProblemOf(r, err))
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			if err := httpx.WriteJSON(w, listing); err != nil {
				httpx.WriteProblem(w, r, crud.ProblemOf(r, err))
			}
		}),
	}
	dismiss := auth.Public{
		Pattern: "POST " + dismissPath,
		Route:   auth.Route{Class: "api", Template: dismissPath},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id := strings.ToLower(r.PathValue("id"))
			found := false
			var err error
			if crud.IsUUID(id) {
				found, err = offers.Dismiss(r.Context(), RuleName, id, libraryrun.Actor(auth.CallerOf(r.Context())))
			}
			switch {
			case err != nil:
				httpx.WriteProblem(w, r, crud.ProblemOf(r, err))
			case !found:
				httpx.WriteProblem(w, r, &httpx.Problem{
					Status: http.StatusNotFound, Detail: "That offer is gone.",
					Extensions: []httpx.Field{{Key: "code", Value: "offer_gone"}},
				})
			default:
				w.WriteHeader(http.StatusNoContent)
			}
		}),
	}
	return map[string][]auth.Public{unknowntrays.Read: {list}, unknowntrays.Area: {list, dismiss}}
}

// List reads the offers that stand, and the names of what they are about, in one read-only
// snapshot.
func List(ctx context.Context, pool *pgxpool.Pool, offers *eventrules.Offers) (*Listing, error) {
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	standing, err := offers.List(ctx, tx, RuleName)
	if err != nil {
		return nil, err
	}
	all, err := readSaved(standing)
	if err != nil {
		return nil, err
	}
	out := &Listing{Offers: []Offer{}}
	if len(all) == 0 {
		return out, nil
	}
	var spools, boxes, trays, printers []string
	for _, s := range all {
		spools, printers = append(spools, s.pair.Out.SpoolID), append(printers, s.pair.Out.PrinterID)
		if e := s.pair.Emptied; e != nil {
			spools, boxes = append(spools, e.SpoolID), append(boxes, e.BoxID)
		} else {
			trays = append(trays, s.pair.Appeared.TrayID)
		}
	}
	codes, err := numbers(ctx, tx, `SELECT id::text, '', number FROM filament_spools WHERE id = ANY($1::uuid[])`, spools)
	if err != nil {
		return nil, err
	}
	places, err := numbers(ctx, tx, `SELECT id::text, name, number FROM filament_locations WHERE id = ANY($1::uuid[])`, boxes)
	if err != nil {
		return nil, err
	}
	names, err := numbers(ctx, tx, `SELECT id::text, name, 0 FROM printers WHERE id = ANY($1::uuid[])`, printers)
	if err != nil {
		return nil, err
	}
	slots, err := readTrays(ctx, tx, trays)
	if err != nil {
		return nil, err
	}
	spool := func(id string) Spool { return Spool{ID: id, Code: unknowntrays.SpoolCode(codes[id].number)} }
	for _, s := range all {
		o := s.pair.Out
		one := Offer{ID: s.ID, Kind: s.Kind, Spool: spool(o.SpoolID), CameOut: o.At,
			CameFrom: Slot{Printer: names[o.PrinterID].name, Slot: unknowntrays.TrayLabel(o.AmsID, o.TrayID)}}
		if e := s.pair.Emptied; e != nil {
			place := places[e.BoxID]
			one.Box = &Box{ID: e.BoxID, Name: place.name, Code: unknowntrays.PlaceCode(place.number), LeftBy: spool(e.SpoolID)}
		} else {
			one.Tray = &Tray{ID: s.pair.Appeared.TrayID, Slot: slots[s.pair.Appeared.TrayID]}
		}
		out.Offers = append(out.Offers, one)
	}
	return out, nil
}

type named struct {
	name   string
	number int
}

func numbers(ctx context.Context, tx pgx.Tx, sql string, ids []string) (map[string]named, error) {
	out := map[string]named{}
	if len(ids) == 0 {
		return out, nil
	}
	res, err := tx.Query(ctx, sql, ids)
	if err != nil {
		return nil, err
	}
	defer res.Close()
	for res.Next() {
		var id string
		var n named
		if err := res.Scan(&id, &n.name, &n.number); err != nil {
			return nil, err
		}
		out[id] = n
	}
	return out, res.Err()
}

func readTrays(ctx context.Context, tx pgx.Tx, ids []string) (map[string]Slot, error) {
	out := map[string]Slot{}
	if len(ids) == 0 {
		return out, nil
	}
	res, err := tx.Query(ctx, `SELECT u.id::text, p.name, u.ams_id, u.tray_id
		FROM filament_unknown_trays u JOIN printers p ON p.id = u.printer_id WHERE u.id = ANY($1::uuid[])`, ids)
	if err != nil {
		return nil, err
	}
	defer res.Close()
	for res.Next() {
		var id string
		var s Slot
		var ams, tray int
		if err := res.Scan(&id, &s.Printer, &ams, &tray); err != nil {
			return nil, err
		}
		s.Slot = unknowntrays.TrayLabel(ams, tray)
		out[id] = s
	}
	return out, res.Err()
}
