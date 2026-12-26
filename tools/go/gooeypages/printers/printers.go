// Package printers is what the printers do, served by Gooey: the printer
// status page (printers.gooey) and the printers' notices (notice.go), both
// read from GET /api/v1/print/printers/now.
//
// It knows no browser. cmd/gooeypages runs it in one, as WebAssembly, and core
// runs its Notices for the phone (internal/devices notices.go); a server could
// run the same page (docs/superpowers/specs/2026-12-19-gooey-served-ui-design.md, §11).
package printers

import (
	"cmp"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/WonderForgeLabs/gooey"
	"github.com/WonderForgeLabs/gooey/serve"
)

// Surface is the page's surface id.
const Surface = "printers"

// Path is the route that the page reads.
const Path = "/api/v1/print/printers/now"

const (
	// Poll is how often the printers are read while the page can be seen, as
	// the Printers page does (frontend usePrintersNow.ts NOW_POLL_MS).
	Poll = 15 * time.Second
	// Least is the least time between two reads that news starts
	// (NOW_SIGNAL_MS there): a printer that prints has news every second.
	Least = 2 * time.Second
	// readFor is how long one read may take. A read that hangs would stop
	// the page's loop, and nothing would say that what it shows is old.
	readFor = 30 * time.Second
)

//go:embed printers.gooey
var markup []byte

// Host is what the page needs of the place it runs in.
type Host struct {
	// Get reads a path of ScadBuddy's API.
	Get func(ctx context.Context, path string) (status int, body []byte, err error)
	// News gets a value when a printer may have changed.
	News <-chan struct{}
	// Shown gets a value when the page can be seen again.
	Shown <-chan struct{}
	// Hidden says that nobody can see the page. It is then not read.
	Hidden func() bool
	// Open shows the printer's own page.
	Open func(id string)
	// Clock writes a time of day as the reader does.
	Clock func(time.Time) string
}

// look is what tells one page over the printers from another.
type look struct {
	id     string
	markup []byte
	first  map[string]any
	// values is what the page shows after a read at a time, which failed
	// with err if that is not nil.
	values func(p *Page, at time.Time, err error) map[string]any
}

// Page is one open page.
type Page struct {
	host  Host
	look  look
	again chan struct{}
	cards []card
	// good is when the last good read was, zero before the first.
	good time.Time
}

// New is the printer status page, which nothing has been read for yet.
func New(host Host) *Page {
	return &Page{host: host, again: make(chan struct{}, 1), look: look{
		id: Surface, markup: markup, first: first(), values: (*Page).status,
	}}
}

// Serve is the page's surface and what its commands do.
func (p *Page) Serve() (serve.Surface, serve.Config) {
	return serve.Surface{ID: p.look.id, Kind: serve.KindPage, Version: 1, Markup: p.look.markup, Values: p.look.first},
		serve.Config{OnCommand: p.command}
}

func (p *Page) command(_, name string, args []string) error {
	switch {
	case name == "refresh":
		signal(p.again)
	case name == "open" && len(args) == 1:
		p.host.Open(args[0])
	default:
		return fmt.Errorf("printers: no command %q with %d arguments", name, len(args))
	}
	return nil
}

// Run reads the printers and shows them, until ctx ends: at once, every
// Poll, when there is news, when the page can be seen again, and when the
// person asks.
func (p *Page) Run(ctx context.Context, set func(map[string]any) error) error {
	poll := time.NewTicker(Poll)
	defer poll.Stop()
	news := time.NewTimer(0)
	news.Stop()
	waits := false
	var last time.Time
	for {
		if !p.host.Hidden() {
			// This read answers the news that waits.
			waits = false
			news.Stop()
			last = time.Now()
			values := p.read(ctx)
			if ctx.Err() != nil {
				return nil
			}
			if err := set(values); err != nil {
				return err
			}
		}
	wait:
		for {
			select {
			case <-ctx.Done():
				return nil
			case <-p.host.News:
				if !waits {
					waits = true
					news.Reset(time.Until(last.Add(Least)))
				}
			case <-news.C:
				// Another read may have started since the news came.
				if left := time.Until(last.Add(Least)); left > 0 {
					news.Reset(left)
					continue
				}
				waits = false
				break wait
			case <-poll.C:
				break wait
			case <-p.host.Shown:
				break wait
			case <-p.again:
				break wait
			}
		}
	}
}

func signal(c chan struct{}) {
	select {
	case c <- struct{}{}:
	default: // one waits already, and one read answers both
	}
}

// read reads the printers once, and gives what the page shows after it.
func (p *Page) read(ctx context.Context) map[string]any {
	ctx, cancel := context.WithTimeout(ctx, readFor)
	defer cancel()
	now, err := p.now(ctx)
	at := time.Now()
	if err != nil {
		for i := range p.cards {
			p.cards[i].stale = cmp.Or(p.cards[i].stale, err.Error())
		}
	} else {
		p.cards, p.good = merge(p.cards, now, at), at
	}
	return p.look.values(p, at, err)
}

// status is what the printer status page shows.
func (p *Page) status(at time.Time, err error) map[string]any {
	rows := make([]map[string]any, len(p.cards))
	for i, c := range p.cards {
		rows[i] = c.row(p.host.Clock)
	}
	summary, state := summarize(p.cards)
	v := map[string]any{"Summary": summary, "SummaryState": state, "Printers": rows, "Trouble": "", "HasTrouble": false}
	if err != nil {
		v["Trouble"], v["HasTrouble"] = err.Error(), true
		if len(p.cards) == 0 {
			v["Summary"], v["SummaryState"] = "Nothing to show yet.", gooey.StyleMuted
		}
		if !p.good.IsZero() {
			v["Read"] = "Last read at " + p.host.Clock(p.good)
		}
		return v
	}
	v["Read"] = "Read at " + p.host.Clock(at)
	return v
}

func first() map[string]any {
	return map[string]any{
		"Summary": "Reading the printers…", "SummaryState": gooey.StyleMuted,
		"Trouble": "", "HasTrouble": false,
		"Printers": []map[string]any{}, "Read": "",
	}
}

// printer is what the page uses of the API's PrinterNow
// (backend/scadbuddy/bambuddy/printers_now.py).
type printer struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Activity    string   `json:"activity"`
	Job         string   `json:"job_name"`
	Progress    *float64 `json:"progress"`
	Layer       *int     `json:"layer"`
	Layers      *int     `json:"total_layers"`
	MinutesLeft *int     `json:"remaining_minutes"`
	HMS         []hms    `json:"hms"`
	// ClearPlate is null when ScadBuddy could not tell.
	ClearPlate optional `json:"awaiting_plate_clear"`
	Error      string   `json:"error"`
}

type hms struct {
	Code        string `json:"code"`
	Description string `json:"description"`
	Listed      bool   `json:"listed"`
	Table       bool   `json:"table"`
	Severity    string `json:"severity_label"`
	Module      string `json:"module"`
}

// optional keeps apart the three things a flag can be: true, false or
// absent, and null.
type optional struct{ is, unknown bool }

func (o *optional) UnmarshalJSON(b []byte) error {
	if string(b) == "null" {
		*o = optional{unknown: true}
		return nil
	}
	return json.Unmarshal(b, &o.is)
}

var errRead = errors.New("The printers could not be read.") //nolint:staticcheck // a person reads it

func (p *Page) now(ctx context.Context) ([]printer, error) {
	return parse(p.host.Get(ctx, Path))
}

func parse(status int, body []byte, err error) ([]printer, error) {
	if err != nil {
		return nil, errRead
	}
	if status == 0 || status == 401 {
		return nil, errors.New("You are signed out. Reload the page to sign in again.") //nolint:staticcheck // a person reads it
	}
	if status != 200 {
		var problem struct {
			Detail any `json:"detail"`
		}
		if json.Unmarshal(body, &problem) == nil {
			if detail, ok := problem.Detail.(string); ok && detail != "" {
				return nil, errors.New(detail)
			}
		}
		return nil, errRead
	}
	var answer struct {
		Printers []printer `json:"printers"`
	}
	if json.Unmarshal(body, &answer) != nil {
		return nil, errRead
	}
	return answer.Printers, nil
}

// card is a printer as shown: its last good read, and why that is not the
// newest one.
type card struct {
	printer
	seen  time.Time
	stale string
}

const unlisted = "Bambuddy did not list this printer in the last read."

// merge is the cards after a read, by the rule of the web's own page
// (frontend nowCards.ts mergeCards, #3632): a printer whose status could not
// be read, or that the read left out, keeps its last good card, marked old.
func merge(before []card, read []printer, at time.Time) []card {
	last := make(map[string]card, len(before))
	for _, c := range before {
		last[c.ID] = c
	}
	cards := make([]card, 0, len(read))
	for _, p := range read {
		was, had := last[p.ID]
		delete(last, p.ID)
		if p.Error != "" && had && was.Error == "" {
			was.stale = p.Error
			cards = append(cards, was)
			continue
		}
		cards = append(cards, card{printer: p, seen: at})
	}
	for _, c := range before {
		if _, left := last[c.ID]; left {
			c.stale = cmp.Or(c.stale, unlisted)
			cards = append(cards, c)
		}
	}
	return cards
}

// activities are the words of the web's own page (nowCards.ts ACTIVITY), each
// with the token that says how the printer is doing.
var activities = map[string]struct{ label, state string }{
	"printing": {"Printing", gooey.StyleAccent},
	"paused":   {"Paused", gooey.StyleWarn},
	"idle":     {"Idle", gooey.StyleMuted},
	"finished": {"Finished", gooey.StyleSuccess},
	"failed":   {"Failed", gooey.StyleFault},
	"offline":  {"Offline", gooey.StyleMuted},
}

func (c card) working() bool { return c.Activity == "printing" || c.Activity == "paused" }

func (c card) needsLook() bool {
	return c.Activity == "paused" || c.Activity == "failed" || len(c.HMS) > 0 ||
		c.ClearPlate.is || c.ClearPlate.unknown || c.Error != "" || c.stale != ""
}

func (c card) row(clock func(time.Time) string) map[string]any {
	activity, ok := activities[c.Activity]
	if !ok {
		activity.label, activity.state = "Unknown", gooey.StyleMuted
	}
	// The job is the progress bar's name, or a line of its own where no bar shows.
	job, doing := c.Job, ""
	progress, detail := 0, []string{}
	if c.working() {
		if c.Progress != nil {
			progress = int(math.Round(max(0, min(100, *c.Progress))))
			job, doing = "", cmp.Or(job, "Progress")
		}
		if c.Layer != nil && c.Layers != nil && *c.Layers > 0 {
			detail = append(detail, fmt.Sprintf("Layer %d/%d", *c.Layer, *c.Layers))
		}
		if c.MinutesLeft != nil && *c.MinutesLeft > 0 {
			detail = append(detail, duration(*c.MinutesLeft)+" left")
		}
	}
	errs := make([]string, 0, len(c.HMS)+1)
	if c.Error != "" {
		errs = append(errs, c.Error)
	}
	for _, e := range c.HMS {
		errs = append(errs, e.String())
	}
	plate := ""
	switch {
	case c.ClearPlate.is:
		plate = "Clear the plate of " + c.Name + " before the next print."
	case c.ClearPlate.unknown:
		plate = "ScadBuddy could not tell whether the plate of " + c.Name + " is clear. Check it before the next print."
	}
	stale := ""
	if c.stale != "" {
		stale = "Last seen at " + clock(c.seen) + " · " + c.stale
	}
	row := map[string]any{
		"ID": c.ID, "Name": c.Name, "Activity": activity.label, "State": activity.state,
		"Progress": progress, "HasProgress": doing != "", "Doing": doing,
		"OpenLabel": "Open " + c.Name,
	}
	for name, text := range map[string]string{
		"Job": job, "Detail": strings.Join(detail, " · "), "Errors": strings.Join(errs, "\n"),
		"Plate": plate, "Stale": stale,
	} {
		row[name], row["Has"+name] = text, text != ""
	}
	return row
}

// String is the error as the web's own page writes it (HmsErrors.tsx).
func (e hms) String() string {
	text := e.Description
	switch {
	case text != "":
	case e.Listed:
		text = "Bambu gives no text for this code"
	case e.Table:
		text = "Unknown code"
	default:
		text = "No Bambu text for this printer"
	}
	text += " HMS " + e.Code
	kind := e.Module
	if kind != "" && e.Severity != "" {
		kind += ", "
	}
	if kind += e.Severity; kind != "" {
		text += " (" + kind + ")"
	}
	return text
}

// duration writes minutes as the web's own page does (format.ts formatDuration).
func duration(minutes int) string {
	if minutes < 60 {
		return fmt.Sprintf("%dm", minutes)
	}
	return fmt.Sprintf("%dh %dm", minutes/60, minutes%60)
}

// summarize is the page's first line: how many printers want a look, or that
// none does.
func summarize(cards []card) (text, state string) {
	look, printing := 0, 0
	for _, c := range cards {
		if c.needsLook() {
			look++
		}
		if c.Activity == "printing" {
			printing++
		}
	}
	switch {
	case len(cards) == 0:
		return "ScadBuddy knows no printer yet.", gooey.StyleMuted
	case look == 1:
		return "One printer needs a look.", gooey.StyleWarn
	case look > 1:
		return fmt.Sprintf("%d printers need a look.", look), gooey.StyleWarn
	case printing == 0:
		return "Nothing is printing, and nothing needs you.", gooey.StyleSuccess
	case printing == 1:
		return "One printer is printing, and nothing needs you.", gooey.StyleSuccess
	default:
		return fmt.Sprintf("%d printers are printing, and nothing needs you.", printing), gooey.StyleSuccess
	}
}
