// Package eventrules matches events that happen within minutes of each other (#9516, #11553,
// design docs/superpowers/specs/2026-12-24-event-matching-design.md).
//
// A Rule names the event kinds it wants and a window. The subscriber (subscriber.go) is an
// ordinary durable subscriber of the event log: it reads events past its cursor and signals
// each rule's workflow with the ones that rule wants. The workflow (workflow.go) keeps the
// events of the window and has the activity MatchActivity ask the rule for matches. A match
// is saved as an offer (offers.go): a suggestion for a person, which changes nothing.
//
// The workflow holds no rule's logic, so a change to a rule never breaks a replay.
package eventrules

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

// Want is one event kind a rule takes.
type Want struct {
	// Kind is the event's kind (core/events.py).
	Kind string
	// Field and Values, when set, take only an event whose payload's Field is one of Values.
	Field  string
	Values []string
	// Take are the payload's fields the workflow gets. The rest stays in the log, so a
	// workflow's history holds ids, not contents.
	Take []string
}

// Event is one event as the workflow and the rule get it.
type Event struct {
	Seq    int64                      `json:"seq"`
	Kind   string                     `json:"kind"`
	At     time.Time                  `json:"at"`
	Fields map[string]json.RawMessage `json:"fields,omitempty"`
}

// Text is the field name as a string; "" when it is missing or no string.
func (e Event) Text(name string) string {
	var s string
	_ = json.Unmarshal(e.Fields[name], &s)
	return s
}

// Match is what a rule found: an offer to save.
type Match struct {
	// Kind and Subject say what is offered and for what: a person's no covers them both.
	Kind, Subject string
	// Key is the same for the same events, so a match that is found again is saved once.
	Key string
	// Data is what the rule reads back in Holds.
	Data any
	// At is when it happened.
	At time.Time
}

// Offer is a saved match.
type Offer struct {
	ID            string
	Kind, Subject string
	Key           string
	Data          json.RawMessage
	At            time.Time
}

// Rule is one case of events that belong together.
type Rule struct {
	// Name is the rule's name in the table event_offers and in its workflow's id.
	Name string
	// Window is how far apart the events of a match can be.
	Window time.Duration
	// Keep is how long an offer waits for a person.
	Keep time.Duration
	// Source is the needs_you.changed source published when the shown offers change.
	Source string
	Wants  []Want
	// Match gives the matches among events, which the workflow holds, oldest first. It can
	// find a match that it found before.
	Match func(ctx context.Context, tx pgx.Tx, events []Event) ([]Match, error)
	// Holds gives those of offers to show, in their order: what still stands by the data as
	// it is. offers are the rule's, not dismissed and younger than Keep.
	Holds func(ctx context.Context, tx pgx.Tx, offers []Offer) ([]Offer, error)
}

var ruleName = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)

func (r Rule) check() error {
	switch {
	case !ruleName.MatchString(r.Name):
		return fmt.Errorf("eventrules: %q is no rule name", r.Name)
	case r.Window <= 0 || r.Keep < r.Window:
		return fmt.Errorf("eventrules: the rule %s needs a window, and a keep that is not shorter", r.Name)
	case r.Source == "" || len(r.Wants) == 0 || r.Match == nil || r.Holds == nil:
		return fmt.Errorf("eventrules: the rule %s is not complete", r.Name)
	}
	return nil
}

// row is one event of the log.
type row struct {
	seq     int64
	kind    string
	at      time.Time
	payload map[string]json.RawMessage
}

// take is e as r gets it; false when r does not want it.
func (r Rule) take(e row) (Event, bool) {
	for _, w := range r.Wants {
		if w.Kind != e.kind {
			continue
		}
		if w.Field != "" {
			var value string
			if json.Unmarshal(e.payload[w.Field], &value) != nil || !slices.Contains(w.Values, value) {
				continue
			}
		}
		out := Event{Seq: e.seq, Kind: e.kind, At: e.at}
		for _, name := range w.Take {
			if v, ok := e.payload[name]; ok {
				if out.Fields == nil {
					out.Fields = map[string]json.RawMessage{}
				}
				out.Fields[name] = v
			}
		}
		return out, true
	}
	return Event{}, false
}

// kinds are the event kinds any of rules wants.
func kinds(rules []Rule) []string {
	out := []string{}
	for _, r := range rules {
		for _, w := range r.Wants {
			if !slices.Contains(out, w.Kind) {
				out = append(out, w.Kind)
			}
		}
	}
	return out
}
