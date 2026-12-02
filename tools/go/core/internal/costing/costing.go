// Package costing answers the cost per kg of a filament: the spools of one group, one
// spool, or the spool types of one price book row, priced by one rule (design 2026-12-01-costing-plumbing-design.md §1). It also
// holds the price rule (prices.go): which price point of an offer is the newest
// (NewestFirst, NewestPrices), which offer price of an item is the newest
// (NewestItemPrices), and a pack's price per unit and per kg (PerUnit, PerKg),
// which Go's reads use in process and Python reaches through the activity inventory.Cost.
//
// Each spool's cost is its own cost_per_kg when above 0, else its type's when above 0, else
// the default cost when above 0, else none. The default cost is the setting
// filament_default_cost_per_kg; with no row, the environment's value the caller passes in
// Defaults. A row holding JSON null is a cleared default, which the environment's value
// does not override (library/settings_store.py SettingsStore.read). The method is the
// setting price_book_spool_cost; with no row, the environment's method in Defaults, else
// average. A default cost row that is no decimal, or a method row that is not a known
// method, is ignored with a logged warning, and the environment's value stands. Archived spools are left
// out of a group. A group's cost is the average weighted by grams_left (the plain mean when every
// weight is 0), or the cost of its highest-numbered priced spool, rounded once to 4 places,
// half to even. A Query's Keep is the book's cost: a computed cost less than KeepTolerance
// from it answers Keep unchanged, so a change of less than a cent per kg (rounding, or a print from spools of one price) does not reprice a colour. The
// currency is the setting orders_currency; with no row holding a string, Defaults.Shop,
// else USD.
//
// A type query (TypeIDs set, SpoolIDs empty) prices a price book row that only spool types
// hold: each named unarchived type's cost_per_kg above 0, made one cost by the method (the
// plain mean, or the highest-numbered type's), else the default cost, else none. It takes a
// Keep and rounds as a group does, and names no Grams.
//
// A use query (Grams set) prices what one spool gave to a print: it names exactly one
// spool and no Keep, and an archived spool counts, since a spool that printed may be empty
// since. Its Answer's Cost is the grams at the spool's cost per kg before CostPerKg's
// rounding, per 1000 g, rounded once to 4 places, half to even, in its Currency.
//
// The stock rule (stock.go) prices items and lots in minor units of the shop's currency:
// a move's Amount and a lot's UnitCost from a total, each rounded once to 6 places, half
// away from zero, as the CHECK stock_moves_amount holds a stored amount; what a take would
// charge (TakeCost) and an order item's parts from its moves (PartsCost, Moved); an item's
// stock value (StockValues, each lot at the Amount of what it holds); and what one unit of
// an invoice line cost (LineUnitCost in major units, 4 places, half to even, and
// LineUnitCostMinor, the cost a confirm stores). The store's reads and writes use these
// in process, and Python reaches them through inventory.Cost. The lot, unit and move costs
// are stored when Go writes them; the value, an estimate, the parts and a line's unit cost
// are computed when read.
//
// Besides a move's amount, which the CHECK stock_moves_amount fixes (and store.Recost's
// UPDATE repeats), one cost formula stays in SQL: the spool rule trigger's
// filament_spool_rule_cost, which restates a spool's own cost_per_kg at its label grams as
// its unit's minor cost in the spool writer's own transaction. It chooses no source and has no fallback: a unit's cost
// is what was paid, a null cost is unknown and 0 is a known 0, so it does not take
// Costs's type or default cost. Moving it to Go would leave each Python spool writer's unit
// at its old cost until Go wrote the new one. stock_test.go pins its values.
package costing

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"math/big"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
)

// Method is how a group's spool costs make one cost.
type Method string

const (
	Average Method = "average"
	Newest  Method = "newest"
)

// SettingMethod names the setting that holds the Method a Query with none uses.
const SettingMethod = "price_book_spool_cost"

// SettingDefaultCost names the setting that prices a spool with no cost of its own or its type's.
const SettingDefaultCost = "filament_default_cost_per_kg"

// SettingCurrency names the setting that holds the shop's currency.
const SettingCurrency = "orders_currency"

// KeepTolerance is how far, per kg, a computed cost may be from a Query's Keep and still
// answer Keep: less than one cent.
const KeepTolerance = "0.01"

var keepTolerance, _ = new(big.Rat).SetString(KeepTolerance)

// plainDecimal is a decimal of 0 or more with no sign, exponent or fraction bar.
var plainDecimal = regexp.MustCompile(`^\d+(\.\d+)?$`)

// Source values: no spool gave a value, several did, or where the one spool's value came
// from.
const (
	SourceNone    = "none"
	SourceSpools  = "spools"
	SourceSpool   = "spool"
	SourceType    = "type"
	SourceDefault = "default"
)

// Defaults are the values Costs takes from its caller.
type Defaults struct {
	// Shop is the shop's currency, as activities.New takes it.
	Shop string
	// DefaultCostPerKg is SCADBUDDY_FILAMENT_DEFAULT_COST_PER_KG, a decimal; empty is none.
	// A settings row for filament_default_cost_per_kg beats it.
	DefaultCostPerKg string
	// Method is SCADBUDDY_PRICE_BOOK_SPOOL_COST, average or newest; empty is none. A
	// settings row for price_book_spool_cost beats it.
	Method string
}

// Query names the spools of one group, one spool, or (SpoolIDs empty) spool types.
type Query struct {
	SpoolIDs []string `json:"spool_ids"`
	// TypeIDs makes this a type query; it is read only when SpoolIDs is empty.
	TypeIDs []string `json:"type_ids,omitempty"`
	Method  Method   `json:"method,omitempty"`
	// Keep is the book's cost per kg for this group, a plain decimal; nil is none. A
	// computed cost less than KeepTolerance from it answers Keep unchanged.
	Keep *string `json:"keep,omitempty"`
	// Grams makes this a use query: the grams one spool gave to a print, a plain decimal;
	// nil is none.
	Grams *string `json:"grams,omitempty"`
}

// Answer is one Query's cost. CostPerKg is a decimal string with 4 places, nil when no
// spool gives a value. Priced counts the spools that gave one. Source follows Priced: 0 is
// SourceNone, 1 is that spool's own source (SourceSpool, SourceType or SourceDefault), more
// is SourceSpools. A type query's Priced counts the types that gave a cost, and its Source
// is SourceType, SourceDefault (Priced 0) or SourceNone. Cost answers a use query: Grams at the cost per kg before CostPerKg's
// rounding, with 4 places; nil for any other query, and when CostPerKg is nil.
type Answer struct {
	CostPerKg *string `json:"cost_per_kg"`
	Currency  string  `json:"currency"`
	Method    Method  `json:"method"`
	Source    string  `json:"source"`
	Priced    int     `json:"priced"`
	Cost      *string `json:"cost,omitempty"`
}

// Querier is the part of a pool or transaction that Costs reads with.
type Querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// ErrNoSpools is a Query that names no spool and no type.
var ErrNoSpools = errors.New("costing: a query names no spool or type")

// ErrMethod is a method that is neither average nor newest.
var ErrMethod = errors.New("costing: unknown method")

// ErrBadSpoolID is a spool id that is no UUID.
var ErrBadSpoolID = errors.New("costing: a spool id is no UUID")

// ErrBadKeep is a Keep that is no plain decimal.
var ErrBadKeep = errors.New("costing: keep is no plain decimal")

// ErrBadGrams is a Grams that is no plain decimal.
var ErrBadGrams = errors.New("costing: grams is no plain decimal")

// ErrBadTypeID is a type id that is no UUID.
var ErrBadTypeID = errors.New("costing: a type id is no UUID")

// ErrTypeQuery is a query that names both spools and types, or types and Grams.
var ErrTypeQuery = errors.New("costing: a type query names no spool and no grams")

// ErrUseQuery is a use query that names more than one spool, or a Keep.
var ErrUseQuery = errors.New("costing: a use query names one spool and no keep")

type kind struct {
	number   int64
	archived bool
	cost     *big.Rat // nil: no value
}

type spool struct {
	number   int64
	archived bool
	cost     *big.Rat // nil: no value
	source   string
	weight   *big.Rat
}

// Costs answers each Query, in order, from one read of the spools, one of the types and one
// of the settings. Every id is checked before any read, as pydantic reads a UUID
// (crud.PyUUID): one that is no UUID is ErrBadSpoolID or ErrBadTypeID. An id that names no
// spool or type is ignored.
func Costs(ctx context.Context, db Querier, d Defaults, qs []Query) ([]Answer, error) {
	envDefault, err := envCost(d.DefaultCostPerKg)
	if err != nil {
		return nil, err
	}
	if err := ValidateMethod(d.Method); err != nil {
		return nil, err
	}
	envMethod := Average
	if d.Method != "" {
		envMethod = Method(d.Method)
	}
	ids, typeIDs := []string{}, []string{}
	seen, seenType := map[string]bool{}, map[string]bool{}
	named := make([][]string, len(qs))
	types := make([][]string, len(qs))
	keeps := make([]*big.Rat, len(qs))
	uses := make([]*big.Rat, len(qs))
	for i, q := range qs {
		if q.Grams != nil {
			r, ok := plainRat(*q.Grams)
			if !ok {
				return nil, fmt.Errorf("query %d: %w: %q", i, ErrBadGrams, truncate(*q.Grams))
			}
			if len(q.SpoolIDs) > 1 || q.Keep != nil {
				return nil, fmt.Errorf("query %d: %w", i, ErrUseQuery)
			}
			uses[i] = r
		}
		if q.Keep != nil {
			r, ok := plainRat(*q.Keep)
			if !ok {
				return nil, fmt.Errorf("query %d: %w: %q", i, ErrBadKeep, truncate(*q.Keep))
			}
			keeps[i] = r
		}
		if len(q.TypeIDs) > 0 && (len(q.SpoolIDs) > 0 || q.Grams != nil) {
			return nil, fmt.Errorf("query %d: %w", i, ErrTypeQuery)
		}
		if len(q.SpoolIDs) == 0 && len(q.TypeIDs) == 0 {
			return nil, fmt.Errorf("query %d: %w", i, ErrNoSpools)
		}
		if q.Method != "" && !valid(q.Method) {
			return nil, fmt.Errorf("query %d: %w %q", i, ErrMethod, q.Method)
		}
		for _, raw := range q.SpoolIDs {
			id, ok := crud.PyUUID(raw)
			if !ok {
				return nil, fmt.Errorf("query %d: %w: %q", i, ErrBadSpoolID, truncate(raw))
			}
			named[i] = append(named[i], id)
			if !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
		for _, raw := range q.TypeIDs {
			id, ok := crud.PyUUID(raw)
			if !ok {
				return nil, fmt.Errorf("query %d: %w: %q", i, ErrBadTypeID, truncate(raw))
			}
			types[i] = append(types[i], id)
			if !seenType[id] {
				seenType[id] = true
				typeIDs = append(typeIDs, id)
			}
		}
	}
	shop := d.Shop
	if shop == "" {
		shop = "USD"
	}
	method, fallback, currency, err := readSettings(ctx, db, envMethod, envDefault, shop)
	if err != nil {
		return nil, err
	}
	spools, err := readSpools(ctx, db, ids, fallback)
	if err != nil {
		return nil, err
	}
	kinds, err := readTypes(ctx, db, typeIDs)
	if err != nil {
		return nil, err
	}
	answers := make([]Answer, len(qs))
	for i, q := range qs {
		m := q.Method
		if m == "" {
			m = method
		}
		var perKg *big.Rat
		if len(types[i]) > 0 {
			answers[i] = typeAnswer(types[i], m, currency, kinds, fallback)
		} else {
			answers[i], perKg = answer(named[i], m, currency, spools, uses[i] != nil)
		}
		if uses[i] != nil && perKg != nil {
			exact := new(big.Rat).Mul(perKg, uses[i])
			cost := Round4(exact.Quo(exact, big.NewRat(1000, 1)))
			answers[i].Cost = &cost
		}
		if keeps[i] != nil && answers[i].CostPerKg != nil {
			computed, _ := new(big.Rat).SetString(*answers[i].CostPerKg)
			if computed.Sub(computed, keeps[i]).Abs(computed).Cmp(keepTolerance) < 0 {
				kept := *q.Keep
				answers[i].CostPerKg = &kept
			}
		}
	}
	return answers, nil
}

func valid(m Method) bool { return m == Average || m == Newest }

// ValidateDefaultCost reports whether text is an acceptable SCADBUDDY_FILAMENT_DEFAULT_COST_PER_KG:
// empty, or a plain decimal of 0 or more (digits, an optional fraction). Core checks it at its start so that Costs never meets a malformed one.
func ValidateDefaultCost(text string) error {
	_, err := envCost(text)
	return err
}

// ValidateMethod reports whether text is an acceptable SCADBUDDY_PRICE_BOOK_SPOOL_COST:
// empty, average or newest, spelled exactly, as pydantic reads the setting's Literal. Core
// checks it at its start so that Costs never meets a bad one.
func ValidateMethod(text string) error {
	if text != "" && !valid(Method(text)) {
		return fmt.Errorf("%w %q: want average or newest", ErrMethod, truncate(text))
	}
	return nil
}

// envCost is the environment's default cost, nil when it is empty or 0. Anything but a
// plain decimal (a sign, an exponent, a fraction such as 1/2) is an error, as pydantic's
// ge=0 refuses a negative.
func envCost(text string) (*big.Rat, error) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, nil
	}
	r, ok := plainRat(text)
	if !ok {
		return nil, fmt.Errorf("costing: default cost per kg %q is not a plain decimal of 0 or more", truncate(text))
	}
	if r.Sign() == 0 {
		return nil, nil
	}
	return r, nil
}

// plainRat reads a plain decimal of 0 or more.
func plainRat(text string) (*big.Rat, bool) {
	if !plainDecimal.MatchString(text) {
		return nil, false
	}
	return new(big.Rat).SetString(text)
}

// readSettings gives the method a Query with none uses, the default cost and the
// currency: each row's value, else envMethod, envDefault or shop when there is no row. A
// row that cannot be decoded is logged and ignored, as SettingsStore.read ignores one: the
// environment's value stands. The currency row counts only when it holds a non-empty
// string, as store.ShopCurrency reads it.
func readSettings(ctx context.Context, db Querier, envMethod Method, envDefault *big.Rat, shop string) (Method, *big.Rat, string, error) {
	rows, err := db.Query(ctx, `SELECT name, value FROM settings WHERE name = ANY($1)`,
		[]string{SettingMethod, SettingDefaultCost, SettingCurrency})
	if err != nil {
		return "", nil, "", err
	}
	defer rows.Close()
	values := map[string][]byte{}
	for rows.Next() {
		var name string
		var value []byte
		if err := rows.Scan(&name, &value); err != nil {
			return "", nil, "", err
		}
		values[name] = value
	}
	if err := rows.Err(); err != nil {
		return "", nil, "", err
	}
	currency := shop
	if raw, ok := values[SettingCurrency]; ok {
		var code any
		if json.Unmarshal(raw, &code) == nil {
			if text, ok := code.(string); ok && text != "" {
				currency = text
			}
		}
	}
	method := envMethod
	if raw, ok := values[SettingMethod]; ok {
		var stored *string
		switch err := json.Unmarshal(raw, &stored); {
		case err != nil:
			slog.WarnContext(ctx, "ignoring a stored setting this version refuses",
				"setting", SettingMethod, "error", err)
		case stored == nil || !valid(Method(*stored)):
			value := "null"
			if stored != nil {
				value = truncate(*stored)
			}
			slog.WarnContext(ctx, "ignoring a stored setting this version refuses",
				"setting", SettingMethod, "error", ErrMethod, "value", value)
		default:
			method = Method(*stored)
		}
	}
	fallback := envDefault
	if raw, ok := values[SettingDefaultCost]; ok {
		cost, err := decimalJSON(raw)
		if err != nil {
			slog.WarnContext(ctx, "ignoring a stored setting this version refuses",
				"setting", SettingDefaultCost, "error", truncate(err.Error()))
		} else {
			fallback = nil
			if cost != nil && cost.Sign() > 0 {
				fallback = cost
			}
		}
	}
	return method, fallback, currency, nil
}

// truncate cuts a stored value short for a log line.
func truncate(s string) string {
	if len(s) > 64 {
		return s[:64] + "..."
	}
	return s
}

// decimalJSON reads a JSON decimal the way Python stores one: a string, or a number. JSON
// null is nil.
func decimalJSON(raw []byte) (*big.Rat, error) {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	var v any
	if err := d.Decode(&v); err != nil {
		return nil, err
	}
	var text string
	switch t := v.(type) {
	case nil:
		return nil, nil
	case string:
		text = strings.TrimSpace(t)
	case json.Number:
		text = t.String()
	default:
		return nil, fmt.Errorf("not a decimal: %s", raw)
	}
	r, ok := new(big.Rat).SetString(text)
	if !ok {
		return nil, fmt.Errorf("not a decimal: %q", text)
	}
	return r, nil
}

func readSpools(ctx context.Context, db Querier, ids []string, fallback *big.Rat) (map[string]spool, error) {
	rows, err := db.Query(ctx, `SELECT s.id::text, s.number, s.cost_per_kg::text, t.cost_per_kg::text, s.grams_left,
		s.archived_at IS NOT NULL
		FROM filament_spools s LEFT JOIN filament_spool_types t ON t.id = s.type_id
		WHERE s.id = ANY($1::uuid[])`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]spool{}
	for rows.Next() {
		var id string
		var number int64
		var own, typ *string
		var grams *float64
		var archived bool
		if err := rows.Scan(&id, &number, &own, &typ, &grams, &archived); err != nil {
			return nil, err
		}
		s := spool{number: number, archived: archived, weight: new(big.Rat)}
		if grams != nil && *grams > 0 && !math.IsInf(*grams, 0) {
			s.weight.SetFloat64(*grams)
		}
		if c := positive(own); c != nil {
			s.cost, s.source = c, SourceSpool
		} else if c := positive(typ); c != nil {
			s.cost, s.source = c, SourceType
		} else if fallback != nil {
			s.cost, s.source = fallback, SourceDefault
		}
		out[id] = s
	}
	return out, rows.Err()
}

func readTypes(ctx context.Context, db Querier, ids []string) (map[string]kind, error) {
	out := map[string]kind{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := db.Query(ctx, `SELECT id::text, number, cost_per_kg::text, archived_at IS NOT NULL
		FROM filament_spool_types WHERE id = ANY($1::uuid[])`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var k kind
		var cost *string
		if err := rows.Scan(&id, &k.number, &cost, &k.archived); err != nil {
			return nil, err
		}
		k.cost = positive(cost)
		out[id] = k
	}
	return out, rows.Err()
}

// typeAnswer is the cost of the unarchived types ids name that have a cost above 0: their
// plain mean, or the highest-numbered one's; else fallback; else none.
func typeAnswer(ids []string, m Method, shop string, kinds map[string]kind, fallback *big.Rat) Answer {
	a := Answer{Currency: shop, Method: m, Source: SourceNone}
	var priced []kind
	named := map[string]bool{}
	for _, id := range ids {
		if named[id] {
			continue
		}
		named[id] = true
		if k, ok := kinds[id]; ok && k.cost != nil && !k.archived {
			priced = append(priced, k)
		}
	}
	a.Priced = len(priced)
	var cost *big.Rat
	switch {
	case len(priced) == 0 && fallback == nil:
		return a
	case len(priced) == 0:
		cost, a.Source = fallback, SourceDefault
	case m == Newest:
		newest := priced[0]
		for _, k := range priced[1:] {
			if k.number > newest.number {
				newest = k
			}
		}
		cost, a.Source = newest.cost, SourceType
	default:
		sum := new(big.Rat)
		for _, k := range priced {
			sum.Add(sum, k.cost)
		}
		cost, a.Source = sum.Quo(sum, new(big.Rat).SetInt64(int64(len(priced)))), SourceType
	}
	text := Round4(cost)
	a.CostPerKg = &text
	return a
}

// positive is a numeric column's value when it is above 0, else nil.
func positive(text *string) *big.Rat {
	if text == nil {
		return nil
	}
	r, ok := new(big.Rat).SetString(*text)
	if !ok || r.Sign() <= 0 {
		return nil
	}
	return r
}

// answer is the cost of the spools ids name, and that cost per kg unrounded (nil with no
// value); an archived spool counts only for a use.
func answer(ids []string, m Method, shop string, spools map[string]spool, use bool) (Answer, *big.Rat) {
	a := Answer{Currency: shop, Method: m}
	var priced []spool
	named := map[string]bool{}
	for _, id := range ids {
		if named[id] {
			continue
		}
		named[id] = true
		if s, ok := spools[id]; ok && s.cost != nil && (use || !s.archived) {
			priced = append(priced, s)
		}
	}
	a.Priced = len(priced)
	switch len(priced) {
	case 0:
		a.Source = SourceNone
		return a, nil
	case 1:
		a.Source = priced[0].source
	default:
		a.Source = SourceSpools
	}
	var cost *big.Rat
	switch m {
	case Newest:
		newest := priced[0]
		for _, s := range priced[1:] {
			if s.number > newest.number {
				newest = s
			}
		}
		cost = newest.cost
	default:
		cost = average(priced)
	}
	text := Round4(cost)
	a.CostPerKg = &text
	return a, cost
}

// average is the mean of the costs weighted by each spool's weight, or the plain mean when
// every weight is 0.
func average(priced []spool) *big.Rat {
	sum, weights := new(big.Rat), new(big.Rat)
	for _, s := range priced {
		sum.Add(sum, new(big.Rat).Mul(s.cost, s.weight))
		weights.Add(weights, s.weight)
	}
	if weights.Sign() > 0 {
		return sum.Quo(sum, weights)
	}
	sum.SetInt64(0)
	for _, s := range priced {
		sum.Add(sum, s.cost)
	}
	return sum.Quo(sum, new(big.Rat).SetInt64(int64(len(priced))))
}

// Round4 writes r with 4 places, rounding half to even. A negative r rounds as its absolute
// value and gets a "-"; one that rounds to zero prints "0.0000".
func Round4(r *big.Rat) string {
	scaled := new(big.Rat).Abs(r)
	scaled.Mul(scaled, big.NewRat(10000, 1))
	q, rem := new(big.Int).DivMod(scaled.Num(), scaled.Denom(), new(big.Int))
	switch new(big.Int).Lsh(rem, 1).Cmp(scaled.Denom()) {
	case 1:
		q.Add(q, big.NewInt(1))
	case 0:
		if q.Bit(0) == 1 {
			q.Add(q, big.NewInt(1))
		}
	}
	sign := ""
	if r.Sign() < 0 && q.Sign() > 0 {
		sign = "-"
	}
	whole, frac := new(big.Int).DivMod(q, big.NewInt(10000), new(big.Int))
	return fmt.Sprintf("%s%s.%04d", sign, whole.String(), frac.Int64())
}
