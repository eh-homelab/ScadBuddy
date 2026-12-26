package eventrules

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/mock"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

var ctx = context.Background()

// bell is a rule that offers a "bell" for each door.opened event with a name; holds says which
// subjects stand.
func bell(name string, holds func(string) bool) Rule {
	return Rule{
		Name: name, Window: 10 * time.Minute, Keep: time.Hour, Source: "spool_offers",
		Wants: []Want{{Kind: "door.opened", Field: "door", Values: []string{"front", "back"}, Take: []string{"door"}}},
		Match: func(_ context.Context, _ pgx.Tx, events []Event) ([]Match, error) {
			out := []Match{}
			for _, e := range events {
				out = append(out, Match{Kind: "bell", Subject: e.Text("door"), Key: e.Text("door") + e.At.String(), Data: e.Text("door"), At: e.At})
			}
			return out, nil
		},
		Holds: func(_ context.Context, _ pgx.Tx, offers []Offer) ([]Offer, error) {
			return slices.DeleteFunc(slices.Clone(offers), func(o Offer) bool { return !holds(o.Subject) }), nil
		},
	}
}

func always(string) bool { return true }

type sent struct {
	rule   string
	events []Event
}

type fakeSignaler struct {
	sent []sent
	fail map[string]error
}

func (f *fakeSignaler) Signal(_ context.Context, r Rule, events []Event) error {
	if err := f.fail[r.Name]; err != nil {
		return err
	}
	f.sent = append(f.sent, sent{r.Name, events})
	return nil
}

func publish(t *testing.T, pool *pgxpool.Pool, kind, fields string) (seq int64) {
	t.Helper()
	if err := pool.QueryRow(ctx, `SELECT scadbuddy_publish_event($1, $2::jsonb)`, kind, fields).Scan(&seq); err != nil {
		t.Fatal(err)
	}
	return seq
}

func cursor(t *testing.T, pool *pgxpool.Pool) (seq int64) {
	t.Helper()
	if err := pool.QueryRow(ctx, `SELECT seq FROM event_subscribers WHERE name = $1`, Subscriber).Scan(&seq); err != nil {
		t.Fatal(err)
	}
	return seq
}

// seated is a pool whose subscriber stands at the end of the log.
func seated(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool := testdb.New(t)
	if _, err := pool.Exec(ctx, `UPDATE event_subscribers SET seq = (SELECT coalesce(max(seq), 0) FROM events) WHERE name = $1`, Subscriber); err != nil {
		t.Fatal(err)
	}
	return pool
}

func TestARuleGetsOnlyTheEventsItWants(t *testing.T) {
	pool := seated(t)
	first := publish(t, pool, "door.opened", `{"door": "front", "by": "somebody"}`)
	publish(t, pool, "door.opened", `{"door": "cellar"}`)
	last := publish(t, pool, "models.changed", `{}`)
	to := &fakeSignaler{}
	read, err := Apply(ctx, pool, to, []Rule{bell("one", always), bell("two", always)}, Options{})
	if err != nil || read != 3 {
		t.Fatalf("%d %v", read, err)
	}
	if len(to.sent) != 2 || to.sent[0].rule != "one" || to.sent[1].rule != "two" {
		t.Fatalf("%+v", to.sent)
	}
	got := to.sent[0].events
	if len(got) != 1 || got[0].Seq != first || got[0].Kind != "door.opened" || got[0].At.IsZero() {
		t.Fatalf("%+v", got)
	}
	// The payload's other fields stay in the log.
	if len(got[0].Fields) != 1 || got[0].Text("door") != "front" {
		t.Errorf("fields %v", got[0].Fields)
	}
	if at := cursor(t, pool); at != last {
		t.Errorf("the cursor is at %d, want %d", at, last)
	}
	if read, err := Apply(ctx, pool, to, []Rule{bell("one", always)}, Options{}); err != nil || read != 0 || len(to.sent) != 2 {
		t.Errorf("%d %v %d signals", read, err, len(to.sent))
	}
}

func TestABatchThatNoRuleWantsOnlyMovesTheCursor(t *testing.T) {
	pool := seated(t)
	last := publish(t, pool, "models.changed", `{}`)
	to := &fakeSignaler{}
	if read, err := Apply(ctx, pool, to, []Rule{bell("one", always)}, Options{}); err != nil || read != 1 || len(to.sent) != 0 {
		t.Fatalf("%d %v %+v", read, err, to.sent)
	}
	if at := cursor(t, pool); at != last {
		t.Errorf("the cursor is at %d, want %d", at, last)
	}
}

func TestAFailedSignalLeavesTheCursor(t *testing.T) {
	pool := seated(t)
	before := cursor(t, pool)
	publish(t, pool, "door.opened", `{"door": "front"}`)
	gone := errors.New("Temporal is out of reach")
	to := &fakeSignaler{fail: map[string]error{"two": gone}}
	rules := []Rule{bell("one", always), bell("two", always)}
	if _, err := Apply(ctx, pool, to, rules, Options{}); !errors.Is(err, gone) {
		t.Fatal(err)
	}
	if at := cursor(t, pool); at != before {
		t.Fatalf("the cursor moved to %d", at)
	}
	// The next apply sends the batch to both again.
	to.fail = nil
	if _, err := Apply(ctx, pool, to, rules, Options{}); err != nil || len(to.sent) != 3 {
		t.Fatalf("%v %+v", err, to.sent)
	}
}

func TestOneReplicaAppliesAtATime(t *testing.T) {
	pool := seated(t)
	publish(t, pool, "door.opened", `{"door": "front"}`)
	other, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Release()
	if _, err := other.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended($1, 0))`, LockKey()); err != nil {
		t.Fatal(err)
	}
	to := &fakeSignaler{}
	if read, err := Apply(ctx, pool, to, []Rule{bell("one", always)}, Options{}); err != nil || read != 0 || len(to.sent) != 0 {
		t.Errorf("%d %v %+v", read, err, to.sent)
	}
	if _, err := other.Exec(ctx, `SELECT pg_advisory_unlock_all()`); err != nil {
		t.Fatal(err)
	}
}

func TestAMissingCursorIsAWaitForTheMigrations(t *testing.T) {
	pool := seated(t)
	if _, err := pool.Exec(ctx, `DELETE FROM event_subscribers WHERE name = $1`, Subscriber); err != nil {
		t.Fatal(err)
	}
	if _, err := Apply(ctx, pool, &fakeSignaler{}, []Rule{bell("one", always)}, Options{}); !unmigrated(err) {
		t.Errorf("%v", err)
	}
}

func TestTheBackoffDoublesToItsLimit(t *testing.T) {
	for failures, want := range map[int]time.Duration{1: 2 * time.Second, 3: 8 * time.Second, 50: MaxBackoff} {
		if got := backoff(2*time.Second, failures); got != want {
			t.Errorf("after %d failures %v, want %v", failures, got, want)
		}
	}
}

// The workflow.

func door(seq int64, name string, at time.Time) Event {
	raw, _ := json.Marshal(name)
	return Event{Seq: seq, Kind: "door.opened", At: at, Fields: map[string]json.RawMessage{"door": raw}}
}

func seqs(events []Event) []int64 {
	out := []int64{}
	for _, e := range events {
		out = append(out, e.Seq)
	}
	return out
}

// window runs the workflow with in, sending each batch of signals after its delay, and gives
// the seqs of each look, and how long the workflow ran.
func window(t *testing.T, in WindowInput, fail func([]Event) error, signals map[time.Duration][]Event) (looks [][]int64, ran time.Duration) {
	t.Helper()
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	begun := env.Now()
	env.RegisterWorkflowWithOptions(Window, workflow.RegisterOptions{Name: WindowWorkflow})
	env.RegisterActivityWithOptions(func(context.Context, MatchInput) (MatchResult, error) { return MatchResult{}, nil },
		activity.RegisterOptions{Name: MatchActivity})
	env.OnActivity(MatchActivity, mock.Anything, mock.Anything).Return(func(_ context.Context, got MatchInput) (MatchResult, error) {
		if fail != nil {
			if err := fail(got.Events); err != nil {
				return MatchResult{}, err
			}
		}
		if got.Rule != "bell" {
			t.Errorf("a look for the rule %q", got.Rule)
		}
		looks = append(looks, seqs(got.Events))
		return MatchResult{}, nil
	})
	for after, events := range signals {
		env.RegisterDelayedCallback(func() { env.SignalWorkflow(EventsSignal, events) }, after)
	}
	env.ExecuteWorkflow(WindowWorkflow, in)
	if !env.IsWorkflowCompleted() {
		t.Fatal("the workflow did not end")
	}
	if err := env.GetWorkflowError(); err != nil {
		t.Fatal(err)
	}
	return looks, env.Now().Sub(begun)
}

func wantLooks(t *testing.T, got [][]int64, want ...[]int64) {
	t.Helper()
	if !slices.EqualFunc(got, want, slices.Equal) {
		t.Errorf("looks %v, want %v", got, want)
	}
}

var noon = time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)

func TestTheWindowHoldsTheLastMinutesAndThenEnds(t *testing.T) {
	looks, ran := window(t, WindowInput{Rule: "bell", Window: 10 * time.Minute}, nil, map[time.Duration][]Event{
		0:                {door(1, "front", noon)},
		4 * time.Minute:  {door(2, "back", noon.Add(4*time.Minute))},
		12 * time.Minute: {door(3, "front", noon.Add(12*time.Minute))},
		// 2 is within the window of 3, not of 4.
		21 * time.Minute: {door(4, "back", noon.Add(21*time.Minute))},
	})
	// A look sees what the one before held, so 1 is still there for 3 and goes after it.
	wantLooks(t, looks, []int64{1}, []int64{1, 2}, []int64{1, 2, 3}, []int64{2, 3, 4})
	if ran != 31*time.Minute {
		t.Errorf("it ran %v, want a window after the last event", ran)
	}
}

func TestAnEventSentTwiceIsLookedAtOnce(t *testing.T) {
	looks, _ := window(t, WindowInput{Rule: "bell", Window: 10 * time.Minute}, nil, map[time.Duration][]Event{
		0:               {door(1, "front", noon), door(2, "back", noon)},
		time.Minute:     {door(1, "front", noon), door(2, "back", noon)},
		2 * time.Minute: {door(2, "back", noon), door(3, "front", noon.Add(2*time.Minute))},
	})
	wantLooks(t, looks, []int64{1, 2}, []int64{1, 2, 3})
}

func TestEventsOfAnOutageAreMatchedBeforeTheyAreForgotten(t *testing.T) {
	looks, _ := window(t, WindowInput{Rule: "bell", Window: 10 * time.Minute}, nil, map[time.Duration][]Event{
		0:           {door(1, "front", noon.Add(-5*time.Hour)), door(2, "back", noon.Add(-5*time.Hour)), door(3, "front", noon)},
		time.Minute: {door(4, "back", noon.Add(time.Minute))},
	})
	wantLooks(t, looks, []int64{1, 2, 3}, []int64{3, 4})
}

func TestALookThatFailsForAWindowDoesNotStopTheNext(t *testing.T) {
	again := false
	looks, _ := window(t, WindowInput{Rule: "bell", Window: 10 * time.Minute}, func(events []Event) error {
		if len(events) == 1 {
			return errors.New("the database is out of reach")
		}
		again = true
		return nil
	}, map[time.Duration][]Event{
		0: {door(1, "front", noon)},
		// After the first look was given up, and before the window ends.
		11 * time.Minute: {door(2, "back", noon.Add(5*time.Minute))},
	})
	wantLooks(t, looks, []int64{1, 2})
	if !again {
		t.Error("no look followed")
	}
}

func TestALookThatFailedIsMadeOnceMoreBeforeTheEnd(t *testing.T) {
	for name, stays := range map[string]bool{"it works again": false, "it still fails": true} {
		t.Run(name, func(t *testing.T) {
			tries, ended := 0, false
			env := new(testsuite.WorkflowTestSuite).NewTestWorkflowEnvironment()
			env.SetTestTimeout(time.Minute)
			start := env.Now()
			env.RegisterWorkflowWithOptions(Window, workflow.RegisterOptions{Name: WindowWorkflow})
			env.RegisterActivityWithOptions(func(_ context.Context, in MatchInput) (MatchResult, error) {
				tries++
				// The first look is given up after a window; the last one begins a window later.
				if !stays && env.Now().Sub(start) >= 15*time.Minute {
					ended = slices.Equal(seqs(in.Events), []int64{1})
					return MatchResult{}, nil
				}
				return MatchResult{}, errors.New("the database is out of reach")
			}, activity.RegisterOptions{Name: MatchActivity})
			env.RegisterDelayedCallback(func() { env.SignalWorkflow(EventsSignal, []Event{door(1, "front", noon)}) }, 0)
			env.ExecuteWorkflow(WindowWorkflow, WindowInput{Rule: "bell", Window: 10 * time.Minute})
			if !env.IsWorkflowCompleted() || env.GetWorkflowError() != nil {
				t.Fatalf("it ended with %v", env.GetWorkflowError())
			}
			if ended == stays {
				t.Errorf("after %d tries the last look had the event: %v", tries, ended)
			}
			if ran := env.Now().Sub(start); ran > 31*time.Minute {
				t.Errorf("it ran %v, want one more look at most", ran)
			}
		})
	}
}

func TestARunHandsItsNextOneWhatItHolds(t *testing.T) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	env.RegisterWorkflowWithOptions(Window, workflow.RegisterOptions{Name: WindowWorkflow})
	env.RegisterActivityWithOptions(func(context.Context, MatchInput) (MatchResult, error) { return MatchResult{}, nil },
		activity.RegisterOptions{Name: MatchActivity})
	env.SetContinueAsNewSuggested(true)
	env.RegisterDelayedCallback(func() { env.SignalWorkflow(EventsSignal, []Event{door(8, "back", noon)}) }, 0)
	env.ExecuteWorkflow(WindowWorkflow, WindowInput{Rule: "bell", Window: 10 * time.Minute,
		Held: []Event{door(7, "front", noon.Add(-time.Minute))}, Last: 7})
	var next *workflow.ContinueAsNewError
	if !errors.As(env.GetWorkflowError(), &next) {
		t.Fatalf("%v", env.GetWorkflowError())
	}
	var in WindowInput
	if err := json.Unmarshal(next.Input.Payloads[0].Data, &in); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(seqs(in.Held), []int64{7, 8}) || in.Last != 8 || in.Rule != "bell" || in.Window != 10*time.Minute {
		t.Errorf("%+v", in)
	}
}

// The offers.

func newOffers(t *testing.T, pool *pgxpool.Pool, rules ...Rule) *Offers {
	t.Helper()
	s, err := NewOffers(pool, nil, rules...)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func look(t *testing.T, s *Offers, events ...Event) MatchResult {
	t.Helper()
	got, err := s.Look(ctx, "bell", events)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func list(t *testing.T, s *Offers) []Offer {
	t.Helper()
	var out []Offer
	if err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) (err error) {
		out, err = s.List(ctx, tx, "bell")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

// notices is how many needs_you.changed of the rule's source the log holds.
func notices(t *testing.T, pool *pgxpool.Pool) (n int) {
	t.Helper()
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM events WHERE kind = 'needs_you.changed' AND payload->>'source' = 'spool_offers'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestAMatchIsSavedOnceAndAnnounced(t *testing.T) {
	pool := testdb.New(t)
	s := newOffers(t, pool, bell("bell", always))
	front := door(1, "front", time.Now().UTC())
	if got := look(t, s, front); got != (MatchResult{New: 1, Shown: 1, Changed: true}) {
		t.Fatalf("%+v", got)
	}
	if got := look(t, s, front); got != (MatchResult{Shown: 1}) {
		t.Fatalf("the second look %+v", got)
	}
	if n := notices(t, pool); n != 1 {
		t.Errorf("%d notices", n)
	}
	if got := list(t, s); len(got) != 1 || got[0].Subject != "front" || string(got[0].Data) != `"front"` {
		t.Errorf("%+v", got)
	}
}

func TestAnOfferThatNoLongerHoldsGoesAndCanComeBack(t *testing.T) {
	pool := testdb.New(t)
	stands := true
	s := newOffers(t, pool, bell("bell", func(string) bool { return stands }))
	look(t, s, door(1, "front", time.Now().UTC()))
	stands = false
	if got := look(t, s); got != (MatchResult{Changed: true}) || len(list(t, s)) != 0 {
		t.Fatalf("%+v", got)
	}
	stands = true
	if got := look(t, s); got != (MatchResult{Shown: 1, Changed: true}) || len(list(t, s)) != 1 {
		t.Fatalf("%+v", got)
	}
	if n := notices(t, pool); n != 3 {
		t.Errorf("%d notices", n)
	}
}

func TestANoCoversEveryOfferOfTheSubject(t *testing.T) {
	pool := testdb.New(t)
	s := newOffers(t, pool, bell("bell", always))
	now := time.Now().UTC()
	look(t, s, door(1, "front", now), door(2, "front", now.Add(time.Second)), door(3, "back", now))
	var id string
	for _, o := range list(t, s) {
		if o.Subject == "front" {
			id = o.ID
		}
	}
	for range 2 {
		if found, err := s.Dismiss(ctx, "bell", id, "local"); err != nil || !found {
			t.Fatalf("%v %v", found, err)
		}
	}
	// Neither a match found again nor a new one of the subject comes back.
	look(t, s, door(1, "front", now), door(4, "front", now.Add(time.Minute)))
	if got := list(t, s); len(got) != 1 || got[0].Subject != "back" {
		t.Errorf("%+v", got)
	}
	var by string
	if err := pool.QueryRow(ctx, `SELECT dismissed_by FROM event_offers WHERE id = $1`, id).Scan(&by); err != nil || by != "local" {
		t.Errorf("%q %v", by, err)
	}
	if n := notices(t, pool); n != 2 {
		t.Errorf("%d notices", n)
	}
	if found, err := s.Dismiss(ctx, "bell", "5d0c8f1e-0000-4000-8000-000000000001", "local"); found || err != nil {
		t.Errorf("%v %v", found, err)
	}
}

func TestAnOldOfferIsDroppedAndAnnounced(t *testing.T) {
	pool := testdb.New(t)
	s := newOffers(t, pool, bell("bell", always))
	look(t, s, door(1, "front", time.Now().UTC()))
	if _, err := pool.Exec(ctx, `UPDATE event_offers SET at = now() - interval '2 hours'`); err != nil {
		t.Fatal(err)
	}
	if got := list(t, s); len(got) != 0 {
		t.Errorf("%+v", got)
	}
	// A match as old as that is not saved either.
	if got := look(t, s, door(2, "back", time.Now().Add(-2*time.Hour).UTC())); got != (MatchResult{Changed: true}) {
		t.Errorf("%+v", got)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM event_offers`).Scan(&n); err != nil || n != 0 {
		t.Errorf("%d rows, %v", n, err)
	}
}

func TestARuleThatIsNotCompleteIsRefused(t *testing.T) {
	short := bell("bell", always)
	short.Keep = time.Minute
	for name, rules := range map[string][]Rule{
		"a name":     {bell("Bell!", always)},
		"a keep":     {short},
		"two of one": {bell("bell", always), bell("bell", always)},
		"no match":   {{Name: "bell", Window: 1, Keep: 1, Source: "x", Wants: []Want{{Kind: "a"}}}},
	} {
		if _, err := NewOffers(nil, nil, rules...); err == nil {
			t.Errorf("%s was taken", name)
		}
	}
	s := newOffers(t, nil, bell("bell", always))
	if _, err := s.Look(ctx, "other", nil); err == nil {
		t.Error("an unknown rule looked")
	}
}

// A look that fails part way saves none of its matches and announces nothing, so its retry finds
// them new; what was offered before stays.
func TestALookThatFailsSavesNothing(t *testing.T) {
	pool := testdb.New(t)
	broken := errors.New("the rule could not read")
	var match, holds error
	rule := bell("bell", always)
	wants, stands := rule.Match, rule.Holds
	rule.Match = func(ctx context.Context, tx pgx.Tx, events []Event) ([]Match, error) {
		if match != nil {
			return nil, match
		}
		return wants(ctx, tx, events)
	}
	rule.Holds = func(ctx context.Context, tx pgx.Tx, offers []Offer) ([]Offer, error) {
		if holds != nil {
			return nil, holds
		}
		return stands(ctx, tx, offers)
	}
	s := newOffers(t, pool, rule)
	now := time.Now().UTC()
	look(t, s, door(1, "front", now), door(2, "back", now.Add(time.Second)))
	id := list(t, s)[0].ID

	match = broken
	if got, err := s.Look(ctx, "bell", []Event{door(3, "side", now)}); !errors.Is(err, broken) || got != (MatchResult{}) {
		t.Fatalf("%+v %v", got, err)
	}
	match, holds = nil, broken
	if got, err := s.Look(ctx, "bell", []Event{door(3, "side", now)}); !errors.Is(err, broken) || got != (MatchResult{}) {
		t.Fatalf("%+v %v", got, err)
	}
	// Nor is a no half taken: the person is told that it failed, and the offer stands.
	if found, err := s.Dismiss(ctx, "bell", id, "local"); found || !errors.Is(err, broken) {
		t.Fatalf("%v %v", found, err)
	}
	holds = nil
	if got := list(t, s); len(got) != 2 || got[0].ID != id {
		t.Fatalf("%+v", got)
	}
	if n := notices(t, pool); n != 1 {
		t.Errorf("%d notices", n)
	}
	if got := look(t, s, door(3, "side", now)); got != (MatchResult{New: 1, Shown: 3, Changed: true}) {
		t.Errorf("the look made again: %+v", got)
	}
}

// signalsUntil is a Signaler that fails its first calls and ends the test's Run after done more.
type signalsUntil struct {
	fails int
	seqs  []int64
	done  context.CancelFunc
}

func (s *signalsUntil) Signal(_ context.Context, _ Rule, events []Event) error {
	if s.fails > 0 {
		s.fails--
		return errors.New("Temporal is out of reach")
	}
	for _, e := range events {
		s.seqs = append(s.seqs, e.Seq)
	}
	if len(s.seqs) >= 3 {
		s.done()
	}
	return nil
}

// Run outlives Temporal's failures and a full batch: each event reaches its rule once, in order.
func TestARunGoesOnAfterFailuresAndThroughFullBatches(t *testing.T) {
	pool := seated(t)
	var want []int64
	for _, name := range []string{"front", "back", "front"} {
		want = append(want, publish(t, pool, "door.opened", `{"door": "`+name+`"}`))
	}
	running, stop := context.WithTimeout(ctx, 30*time.Second)
	defer stop()
	to := &signalsUntil{fails: 2, done: stop}
	Run(running, pool, to, []Rule{bell("one", always)}, Options{Poll: time.Millisecond, Batch: 1})
	if errors.Is(running.Err(), context.DeadlineExceeded) || !slices.Equal(to.seqs, want) {
		t.Fatalf("sent %v, want %v (%v)", to.seqs, want, running.Err())
	}
}

// A cursor that another writer moved while an apply signalled is never moved back or past
// events the apply did not read.
func TestACursorThatMovedMeanwhileIsLeft(t *testing.T) {
	pool := seated(t)
	publish(t, pool, "door.opened", `{"door": "front"}`)
	last := publish(t, pool, "models.changed", `{}`)
	to := signalFunc(func() {
		if _, err := pool.Exec(ctx, `UPDATE event_subscribers SET seq = $2 WHERE name = $1`, Subscriber, last+100); err != nil {
			t.Error(err)
		}
	})
	if read, err := Apply(ctx, pool, to, []Rule{bell("one", always)}, Options{}); err == nil || read != 0 {
		t.Fatalf("%d %v", read, err)
	}
	if at := cursor(t, pool); at != last+100 {
		t.Errorf("the cursor is at %d", at)
	}
}

type signalFunc func()

func (f signalFunc) Signal(context.Context, Rule, []Event) error { f(); return nil }
