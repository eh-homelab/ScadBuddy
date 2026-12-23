package labelprint

import (
	"bytes"
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// savedService is fakeService over a test database, with the given settings stored.
func savedService(t *testing.T, f *fakeCUPS, settings map[string]string) *Service {
	t.Helper()
	s := fakeService(f)
	s.Pool = testdb.New(t)
	for name, value := range settings {
		if _, err := s.Pool.Exec(context.Background(), `INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)
			ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, name, value); err != nil {
			t.Fatal(err)
		}
	}
	return s
}

func zebraQueues() []fakeQueue {
	return []fakeQueue{
		{Name: "Zebra", Info: "Zebra 2x1", MakeAndModel: ZebraZPL, Media: "oe_2x1-label_2x1in", State: 3, Reasons: []string{"none"}},
		{Name: "Other", MakeAndModel: "Generic PDF", Media: "na_letter_8.5x11in", State: 3, Reasons: []string{"none"}},
	}
}

const savedOptions = `{"media_type": "Direct", "darkness": 12, "print_rate": "4"}`

func TestPrintSavedSendsTheSavedOptionsToAZebraQueue(t *testing.T) {
	f := newFakeCUPS(t, zebraQueues())
	s := savedService(t, f, map[string]string{QueueSetting: `"Zebra"`, OptionsSetting: savedOptions})
	sent, err := s.PrintSaved(context.Background(), []byte(pdf), NewAttempt(SourcePhone, 1))
	if err != nil {
		t.Fatal(err)
	}
	if sent.Queue != "Zebra" || sent.QueueName != "Zebra 2x1" || sent.ID != 7 {
		t.Errorf("sent %+v", sent)
	}
	jobs := printJobs(f)
	if len(jobs) != 1 || jobs[0].Path != "/printers/Zebra" || !bytes.Equal(jobs[0].Msg.Data, []byte(pdf)) {
		t.Fatalf("jobs %+v", jobs)
	}
	msg := jobs[0].Msg
	for name, want := range map[string]string{"MediaType": "Direct", "Darkness": "12", "zePrintRate": "4"} {
		if got := msg.Strings(TagJob, name); !reflect.DeepEqual(got, []string{want}) {
			t.Errorf("%s %v", name, got)
		}
	}
}

func TestPrintSavedSendsNoOptionToAnotherQueue(t *testing.T) {
	f := newFakeCUPS(t, zebraQueues())
	s := savedService(t, f, map[string]string{QueueSetting: `"Other"`, OptionsSetting: savedOptions})
	sent, err := s.PrintSaved(context.Background(), []byte(pdf), NewAttempt(SourcePhone, 1))
	if err != nil || sent.QueueName != "Other" {
		t.Fatalf("%+v %v", sent, err)
	}
	msg := printJobs(f)[0].Msg
	for _, name := range []string{"MediaType", "Darkness", "zePrintRate"} {
		if got := msg.Strings(TagJob, name); got != nil {
			t.Errorf("%s %v", name, got)
		}
	}
}

func TestPrintSavedWithNoQueue(t *testing.T) {
	f := newFakeCUPS(t, zebraQueues())
	for _, settings := range []map[string]string{{}, {QueueSetting: `null`}, {QueueSetting: `""`}} {
		s := savedService(t, f, settings)
		if _, err := s.PrintSaved(context.Background(), []byte(pdf), NewAttempt(SourcePhone, 1)); !errors.Is(err, ErrNoQueue) {
			t.Fatalf("%v: %v", settings, err)
		}
	}
	if len(f.recorded()) != 0 {
		t.Fatalf("the fake got %d requests", len(f.recorded()))
	}
}

func TestPrintSavedQueueTheServerLacks(t *testing.T) {
	f := newFakeCUPS(t, zebraQueues())
	s := savedService(t, f, map[string]string{QueueSetting: `"Gone"`})
	if _, err := s.PrintSaved(context.Background(), []byte(pdf), NewAttempt(SourcePhone, 1)); !errors.Is(err, ErrQueueUnknown) {
		t.Fatal(err)
	}
	if len(printJobs(f)) != 0 {
		t.Fatal("printed")
	}
}

func TestPrintSavedRefusesStoredOptionsThatBreakTheRule(t *testing.T) {
	f := newFakeCUPS(t, zebraQueues())
	for _, bad := range []string{`{"darkness": 99}`, `{"media_type": "Glossy"}`, `[1]`} {
		s := savedService(t, f, map[string]string{QueueSetting: `"Zebra"`, OptionsSetting: bad})
		if _, err := s.PrintSaved(context.Background(), []byte(pdf), NewAttempt(SourcePhone, 1)); !errors.Is(err, errBadOptions) {
			t.Fatalf("%s: %v", bad, err)
		}
	}
	if len(printJobs(f)) != 0 {
		t.Fatal("printed")
	}
}
