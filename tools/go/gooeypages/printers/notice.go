package printers

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/WonderForgeLabs/gooey/serve"
	"github.com/WonderForgeLabs/gooey/serve/browser"
)

// A notice is what one printer has to say to a person who does not look at
// it: a print that runs, one that stopped or finished, an error, a plate to
// clear. The list in the web's bell (NoticesSurface) and the phone's
// notifications (Notices) use the same rules and words. The bell keeps the last
// card of a printer whose read failed; Notices has no earlier read, and names it.

// NoticesSurface is the surface id of the list of notices.
const NoticesSurface = "print-notices"

var (
	//go:embed notice.gooey
	noticeMarkup []byte
	//go:embed notices.gooey
	noticesMarkup []byte
)

// Notice is a printer's notice as a surface of its own, a notification.
type Notice struct {
	// Printer is the printer's registry id, which the surface's command open
	// has as its argument.
	Printer string
	// Attention says that somebody has to look: the notice may make a sound.
	Attention bool
	// News is the same for as long as the notice says the same thing. How far
	// a print is does not count, so a client that alerts for new News, and
	// leaves a dismissed notice alone until then, nags nobody.
	News    string
	Surface serve.Surface
}

// Snapshot is the notice as a client draws it: a gooey.serve.v1.Snapshot in
// the proto JSON mapping. Its button is the client's to answer: a click
// opens the printer's page.
func (n Notice) Snapshot() (json.RawMessage, error) {
	s, err := serve.Open(n.Surface, serve.Hello{Client: "notice", RoleSetVersion: serve.RoleSetVersion},
		serve.Config{OnCommand: func(string, string, []string) error { return nil }})
	if err != nil {
		return nil, err
	}
	defer s.Close()
	tree, revision := s.Snapshot()
	return browser.EncodeSnapshot(n.Surface, tree, revision, nil)
}

// Notices reads an answer of Path, and gives each printer's notice: those
// that need a person first, then in the printers' order. A printer with
// nothing to say has none. unread is the surface ids of the printers whose
// state could not be read: what a client shows of them may still be so.
func Notices(status int, body []byte, clock func(time.Time) string) (notices []Notice, unread []string, err error) {
	read, err := parse(status, body, nil)
	if err != nil {
		return nil, nil, err
	}
	cards := merge(nil, read, time.Now())
	unread = []string{}
	for _, c := range cards {
		if c.Error != "" && !c.noticed() {
			unread = append(unread, noticeID(c.ID))
		}
	}
	notices = []Notice{}
	for _, c := range noticed(cards) {
		notices = append(notices, Notice{
			Printer: c.ID, Attention: c.attention(), News: c.news(clock),
			Surface: serve.Surface{
				ID: noticeID(c.ID), Kind: serve.KindNotification, Version: 1,
				Markup: noticeMarkup, Values: c.notice(clock),
			},
		})
	}
	return notices, unread, nil
}

func noticeID(printer string) string { return "print-notice:" + printer }

// attention says that the print does not go on, or the next one does not
// start, before somebody looks. A plate that ScadBuddy could not tell about
// (ClearPlate.unknown) makes no sound, because often it is one failed read. It is
// said only on a printer that prints or finished (noticed).
func (c card) attention() bool {
	return c.Activity == "paused" || c.Activity == "failed" || len(c.HMS) > 0 || c.ClearPlate.is
}

func (c card) news(clock func(time.Time) string) string {
	row, h := c.row(clock), sha256.New()
	// The card's own job: row has it in one of two places, by whether a bar shows.
	fmt.Fprintf(h, "%q", c.Job)
	for _, name := range []string{"Name", "Activity", "Errors", "Plate"} {
		fmt.Fprintf(h, "%q", row[name])
	}
	return hex.EncodeToString(h.Sum(nil)[:8])
}

// noticed says that the card has something to say.
func (c card) noticed() bool {
	return c.attention() || c.Activity == "printing" || c.Activity == "finished"
}

// noticed is the cards that have something to say, those that need a person
// first.
func noticed(cards []card) []card {
	var look, rest []card
	for _, c := range cards {
		switch {
		case c.attention():
			look = append(look, c)
		case c.noticed():
			rest = append(rest, c)
		}
	}
	return slices.Concat(look, rest)
}

func (c card) notice(clock func(time.Time) string) map[string]any {
	row := c.row(clock)
	body := []string{}
	for _, name := range []string{"Errors", "Plate", "Job", "Detail", "Stale"} {
		if text := row[name].(string); text != "" {
			body = append(body, text)
		}
	}
	return map[string]any{
		"ID": c.ID, "Title": c.Name + ": " + row["Activity"].(string), "State": row["State"],
		"Body": strings.Join(body, "\n"), "HasBody": len(body) > 0,
		"Doing": row["Doing"], "Progress": row["Progress"], "HasProgress": row["HasProgress"],
		"OpenLabel": row["OpenLabel"],
	}
}

// NewNotices is the list of notices, which nothing has been read for yet.
func NewNotices(host Host) *Page {
	p := New(host)
	p.look = look{id: NoticesSurface, markup: noticesMarkup, first: map[string]any{
		"Notices": []map[string]any{}, "HasAny": false, "Trouble": "", "HasTrouble": false,
	}, values: func(p *Page, _ time.Time, err error) map[string]any {
		rows := []map[string]any{}
		for _, c := range noticed(p.cards) {
			rows = append(rows, c.notice(p.host.Clock))
		}
		v := map[string]any{"Notices": rows, "Trouble": "", "HasTrouble": err != nil, "HasAny": err != nil || len(rows) > 0}
		if err != nil {
			v["Trouble"] = err.Error()
		}
		return v
	}}
	return p
}
