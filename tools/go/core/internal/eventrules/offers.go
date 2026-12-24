package eventrules

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

// Offers saves the rules' matches and reads them back.
type Offers struct {
	pool      *pgxpool.Pool
	rules     map[string]Rule
	made, nos metric.Int64Counter
}

// NewOffers is the offers of rules. It refuses a rule that is not complete and a name used
// twice. meter can be nil.
func NewOffers(pool *pgxpool.Pool, meter metric.MeterProvider, rules ...Rule) (*Offers, error) {
	s := &Offers{pool: pool, rules: map[string]Rule{}}
	for _, r := range rules {
		if err := r.check(); err != nil {
			return nil, err
		}
		if _, twice := s.rules[r.Name]; twice {
			return nil, fmt.Errorf("eventrules: two rules are named %s", r.Name)
		}
		s.rules[r.Name] = r
	}
	if meter != nil {
		meter := meter.Meter("github.com/eh-homelab/ScadBuddy/tools/go/core/internal/eventrules")
		s.made, _ = meter.Int64Counter("scadbuddy.event_rules.offers", metric.WithUnit("{offer}"),
			metric.WithDescription("Matches of an event rule saved as offers, by rule and kind"))
		s.nos, _ = meter.Int64Counter("scadbuddy.event_rules.dismissed", metric.WithUnit("{offer}"),
			metric.WithDescription("Offers of an event rule a person dismissed, by rule and kind"))
	}
	return s, nil
}

func count(ctx context.Context, c metric.Int64Counter, rule, kind string) {
	if c != nil {
		c.Add(ctx, 1, metric.WithAttributes(attribute.String("rule", rule), attribute.String("kind", kind)))
	}
}

// Look asks the rule for matches among events and saves the new ones, drops the rule's offers
// older than Keep, and publishes needs_you.changed when the shown offers are others than the
// last look showed. A match of a kind and subject that a person dismissed is not saved.
func (s *Offers) Look(ctx context.Context, name string, events []Event) (MatchResult, error) {
	rule, ok := s.rules[name]
	if !ok {
		return MatchResult{}, errNoRule(name)
	}
	var out MatchResult
	var kinds []string
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		out, kinds = MatchResult{}, nil
		if err := lock(ctx, tx, rule); err != nil {
			return err
		}
		matches, err := rule.Match(ctx, tx, events)
		if err != nil {
			return err
		}
		for _, m := range matches {
			data, err := json.Marshal(m.Data)
			if err != nil {
				return err
			}
			tag, err := tx.Exec(ctx, `INSERT INTO event_offers (rule, kind, subject, key, data, at)
				SELECT $1, $2, $3, $4, $5, $6 WHERE $6::timestamptz >= now() - $7::interval
				AND NOT EXISTS (SELECT 1 FROM event_offers
					WHERE rule = $1 AND kind = $2 AND subject = $3 AND dismissed_at IS NOT NULL)
				ON CONFLICT (rule, key) DO NOTHING`,
				rule.Name, m.Kind, m.Subject, m.Key, data, m.At, rule.Keep)
			if err != nil {
				return err
			}
			if tag.RowsAffected() > 0 {
				out.New++
				kinds = append(kinds, m.Kind)
			}
		}
		if out.Shown, out.Changed, err = show(ctx, tx, rule); err != nil {
			return err
		}
		// After show, which has to see that an offer it showed is too old now.
		_, err = tx.Exec(ctx, `DELETE FROM event_offers WHERE rule = $1 AND at < now() - $2::interval`, rule.Name, rule.Keep)
		return err
	})
	if err != nil {
		return MatchResult{}, err
	}
	for _, kind := range kinds {
		count(ctx, s.made, name, kind)
	}
	return out, nil
}

// List gives the rule's offers to show, in the rule's order, by the data as tx reads it.
func (s *Offers) List(ctx context.Context, tx pgx.Tx, name string) ([]Offer, error) {
	rule, ok := s.rules[name]
	if !ok {
		return nil, errNoRule(name)
	}
	offers, _, err := open(ctx, tx, rule)
	if err != nil || len(offers) == 0 {
		return nil, err
	}
	return rule.Holds(ctx, tx, offers)
}

// Dismiss is a person's no to the offer id: every offer of the rule with its kind and subject
// goes. It is false when the rule has no such offer. An offer dismissed before is dismissed
// still, so a second no is no error.
func (s *Offers) Dismiss(ctx context.Context, name, id, actor string) (bool, error) {
	rule, ok := s.rules[name]
	if !ok {
		return false, errNoRule(name)
	}
	var kind string
	first := false
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if err := lock(ctx, tx, rule); err != nil {
			return err
		}
		var subject string
		if err := tx.QueryRow(ctx, `SELECT kind, subject FROM event_offers WHERE rule = $1 AND id = $2`,
			rule.Name, id).Scan(&kind, &subject); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE event_offers SET dismissed_at = clock_timestamp(), dismissed_by = $4
			WHERE rule = $1 AND kind = $2 AND subject = $3 AND dismissed_at IS NULL`, rule.Name, kind, subject, actor)
		if err != nil {
			return err
		}
		first = tag.RowsAffected() > 0
		_, _, err = show(ctx, tx, rule)
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err == nil && first {
		count(ctx, s.nos, name, kind)
	}
	return err == nil, err
}

// lock lets one writer of the rule's offers run at a time, until tx ends.
func lock(ctx context.Context, tx pgx.Tx, rule Rule) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "event_offers:"+rule.Name)
	return err
}

// open reads the rule's offers that a person has not answered, and the ids of those the last
// look showed.
func open(ctx context.Context, tx pgx.Tx, rule Rule) (offers []Offer, shown []string, err error) {
	res, err := tx.Query(ctx, `SELECT id::text, kind, subject, key, data, at, shown, dismissed_at IS NULL AND at >= now() - $2::interval
		FROM event_offers WHERE rule = $1 AND (dismissed_at IS NULL OR shown) ORDER BY at, key`, rule.Name, rule.Keep)
	if err != nil {
		return nil, nil, err
	}
	defer res.Close()
	for res.Next() {
		var o Offer
		var was, stands bool
		if err := res.Scan(&o.ID, &o.Kind, &o.Subject, &o.Key, &o.Data, &o.At, &was, &stands); err != nil {
			return nil, nil, err
		}
		if was {
			shown = append(shown, o.ID)
		}
		if stands {
			offers = append(offers, o)
		}
	}
	return offers, shown, res.Err()
}

// show writes which of the rule's offers stand now, and publishes needs_you.changed in tx when
// they are others than before.
func show(ctx context.Context, tx pgx.Tx, rule Rule) (n int, changed bool, err error) {
	offers, before, err := open(ctx, tx, rule)
	if err != nil {
		return 0, false, err
	}
	if len(offers) > 0 {
		if offers, err = rule.Holds(ctx, tx, offers); err != nil {
			return 0, false, err
		}
	}
	now := make([]string, 0, len(offers))
	for _, o := range offers {
		now = append(now, o.ID)
	}
	slices.Sort(now)
	slices.Sort(before)
	if slices.Equal(now, before) {
		return len(now), false, nil
	}
	if _, err := tx.Exec(ctx, `UPDATE event_offers SET shown = (id::text = ANY($2))
		WHERE rule = $1 AND shown <> (id::text = ANY($2))`, rule.Name, now); err != nil {
		return 0, false, err
	}
	_, err = tx.Exec(ctx, `SELECT scadbuddy_needs_you_changed($1)`, rule.Source)
	return len(now), true, err
}
