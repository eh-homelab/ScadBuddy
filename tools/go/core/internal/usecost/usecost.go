// Package usecost is area filament-use-costs (#10757): the cost of filament uses, each an
// SB spool's number and the grams a slice gives it, at that spool's cost per kg (package
// costing's use query: the spool's own cost, else its type's, else the default). The print
// dialog's footer asks it for the slice's filament cost. Python has no handler at this
// path: without the area it answers 404 with no reason, and the dialog shows no cost.
package usecost

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"regexp"
	"strconv"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/assistantcost"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// Area names the route.
	Area = "filament-use-costs"
	path = "/api/v1/filament/use-costs"
	// UsesMax is the most uses one request prices.
	UsesMax = 64
	maxBody = 16 << 10
)

// plainGrams is grams as costing reads them: a plain decimal of 0 or more, no exponent.
var plainGrams = regexp.MustCompile(`^[0-9]+(\.[0-9]+)?$`)

// PublicAreas is the area's route, for core's router. The defaults are core's own
// environment, as the inventory worker's Cost activity reads them (main.go).
func PublicAreas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	d := costing.Defaults{
		Shop:             or(os.Getenv("SCADBUDDY_ORDERS_CURRENCY"), "USD"),
		DefaultCostPerKg: os.Getenv("SCADBUDDY_FILAMENT_DEFAULT_COST_PER_KG"),
		Method:           os.Getenv("SCADBUDDY_PRICE_BOOK_SPOOL_COST"),
	}
	return map[string][]auth.Public{Area: {{
		Pattern: "POST " + path,
		Route:   auth.Route{Class: "api", Template: path},
		Handler: crud.Serve(func(r *http.Request) (any, error) { return price(r, pool, d) }, maxBody),
	}}}
}

// Use is one spool's grams: Spool is the SB spool's number, Grams a plain decimal.
type Use struct {
	Spool int64  `json:"spool"`
	Grams string `json:"grams"`
}

// Result is the uses' cost, in the shop's currency. Total sums the priced uses' costs with 4
// places, nil when none is priced; Unpriced counts the uses with no cost (a spool that is
// not there, or one with no cost per kg and no default).
type Result struct {
	Currency string `json:"currency"`
	// MinorExponent is the currency's decimals (ISO 4217, assistantcost.MinorExponent).
	MinorExponent int       `json:"minor_exponent"`
	Total         *string   `json:"total"`
	Unpriced      int       `json:"unpriced"`
	Uses          []UseCost `json:"uses"`
}

// UseCost is one use's cost: Cost and CostPerKg as costing answers them (nil: no value).
// Source is costing's (spool, type, default or none), or "missing" for a number no spool has.
type UseCost struct {
	Spool     int64   `json:"spool"`
	Grams     string  `json:"grams"`
	CostPerKg *string `json:"cost_per_kg"`
	Cost      *string `json:"cost"`
	Source    string  `json:"source"`
}

// SourceMissing is a use whose number names no spool.
const SourceMissing = "missing"

func price(r *http.Request, pool *pgxpool.Pool, d costing.Defaults) (Result, error) {
	uses, err := read(r)
	if err != nil {
		return Result{}, err
	}
	return Price(r.Context(), pool, d, uses)
}

// read is the body {"uses": [{"spool": n, "grams": g}]}: 1 to UsesMax uses, each a spool
// number of 1 or more and grams a JSON number or string that is a plain decimal.
func read(r *http.Request) ([]Use, error) {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return nil, &httpx.Problem{Status: http.StatusRequestEntityTooLarge,
				Detail: fmt.Sprintf("a body is at most %d bytes", maxBody)}
		}
		return nil, err
	}
	var body struct {
		Uses []struct {
			Spool json.RawMessage `json:"spool"`
			Grams json.RawMessage `json:"grams"`
		} `json:"uses"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body"}, Msg: "Input should be an object with uses"})
	}
	if len(body.Uses) == 0 || len(body.Uses) > UsesMax {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "uses"},
			Msg: fmt.Sprintf("List should have 1 to %d items", UsesMax)})
	}
	uses := make([]Use, len(body.Uses))
	issues := []httpx.Issue{}
	for i, u := range body.Uses {
		at := []string{"body", "uses", strconv.Itoa(i)}
		n, err := strconv.ParseInt(string(u.Spool), 10, 64)
		if err != nil || n < 1 {
			issues = append(issues, httpx.Issue{Loc: append(at, "spool"), Msg: "Input should be a spool number of 1 or more"})
		}
		grams := string(u.Grams)
		var text string
		if json.Unmarshal(u.Grams, &text) == nil {
			grams = text
		}
		if !plainGrams.MatchString(grams) {
			issues = append(issues, httpx.Issue{Loc: append(at, "grams"), Msg: "Input should be a plain decimal of 0 or more"})
		}
		uses[i] = Use{Spool: n, Grams: grams}
	}
	if len(issues) > 0 {
		return nil, httpx.Invalid(issues...)
	}
	return uses, nil
}

// Price answers each use, in order, with one read of the spools' numbers and one costing.Costs.
func Price(ctx context.Context, pool *pgxpool.Pool, d costing.Defaults, uses []Use) (Result, error) {
	numbers := make([]int64, len(uses))
	for i, u := range uses {
		numbers[i] = u.Spool
	}
	rows, err := pool.Query(ctx, `SELECT number, id::text FROM filament_spools WHERE number = ANY($1)`, numbers)
	if err != nil {
		return Result{}, err
	}
	ids := map[int64]string{}
	for rows.Next() {
		var n int64
		var id string
		if err := rows.Scan(&n, &id); err != nil {
			rows.Close()
			return Result{}, err
		}
		ids[n] = id
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return Result{}, err
	}
	queries, asked := []costing.Query{}, make([]int, len(uses))
	for i, u := range uses {
		asked[i] = -1
		if id, ok := ids[u.Spool]; ok {
			grams := u.Grams
			asked[i] = len(queries)
			queries = append(queries, costing.Query{SpoolIDs: []string{id}, Grams: &grams})
		}
	}
	out := Result{Uses: make([]UseCost, len(uses))}
	var answers []costing.Answer
	if len(queries) > 0 {
		if answers, err = costing.Costs(ctx, pool, d, queries); err != nil {
			return Result{}, err
		}
		out.Currency = answers[0].Currency
	} else if out.Currency, err = store.ShopCurrency(ctx, pool, d.Shop); err != nil {
		return Result{}, err
	}
	out.MinorExponent = assistantcost.MinorExponent(out.Currency)
	var total *big.Rat
	for i, u := range uses {
		c := UseCost{Spool: u.Spool, Grams: u.Grams, Source: SourceMissing}
		if asked[i] >= 0 {
			a := answers[asked[i]]
			c.CostPerKg, c.Cost, c.Source = a.CostPerKg, a.Cost, a.Source
		}
		if c.Cost == nil {
			out.Unpriced++
		} else if cost, ok := new(big.Rat).SetString(*c.Cost); ok {
			if total == nil {
				total = new(big.Rat)
			}
			total.Add(total, cost)
		}
		out.Uses[i] = c
	}
	if total != nil {
		text := costing.Round4(total)
		out.Total = &text
	}
	return out, nil
}

func or(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}
