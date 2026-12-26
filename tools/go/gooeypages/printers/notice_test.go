package printers

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/WonderForgeLabs/gooey/serve"
)

const busy = `{"printers": [
  {"id": "p1", "name": "Left", "activity": "printing", "job_name": "Bracket", "progress": 32.4, "layer": 9, "total_layers": 90, "remaining_minutes": 81},
  {"id": "p2", "name": "Right", "activity": "paused", "job_name": "Nova", "progress": 50, "hms": [{"code": "0C008042", "description": "Spaghetti detected.", "severity_label": "serious"}]},
  {"id": "p3", "name": "Back", "activity": "idle", "awaiting_plate_clear": null},
  {"id": "p4", "name": "Front", "activity": "finished", "job_name": "Knob", "awaiting_plate_clear": true},
  {"id": "p5", "name": "Shelf", "activity": "finished", "job_name": "Hook"},
  {"id": "p6", "name": "Attic", "activity": "unknown", "error": "Bambuddy did not answer."}
]}`

func clock(time.Time) string { return "10:00" }

func TestTheNoticesOfThePhone(t *testing.T) {
	notices, unread, err := Notices(200, []byte(busy), clock)
	if err != nil {
		t.Fatal(err)
	}
	// What a phone shows of a printer that could not be read stays.
	if len(unread) != 1 || unread[0] != "print-notice:p6" {
		t.Errorf("unread is %q", unread)
	}
	type said struct {
		printer, title, body string
		progress             string
		attention            bool
	}
	var got []said
	for _, n := range notices {
		b, err := n.Snapshot()
		if err != nil {
			t.Fatalf("%s: %v", n.Printer, err)
		}
		type node struct {
			ID, Name string
			Value    struct{ IntValue string }
			Children []node
		}
		var shot struct {
			Surface struct{ ID, Kind string }
			Node    node
		}
		if err := json.Unmarshal(b, &shot); err != nil {
			t.Fatal(err)
		}
		if shot.Surface.ID != "print-notice:"+n.Printer || shot.Surface.Kind != "notification" {
			t.Errorf("the surface is %+v", shot.Surface)
		}
		one := said{printer: n.Printer, attention: n.Attention}
		var walk func(node)
		walk = func(at node) {
			switch {
			case strings.HasSuffix(at.ID, "n:Title"):
				one.title = at.Name
			case strings.HasSuffix(at.ID, "n:Body"):
				one.body = at.Name
			case strings.HasSuffix(at.ID, "n:Progress"):
				one.progress = at.Value.IntValue
			}
			for _, c := range at.Children {
				walk(c)
			}
		}
		walk(shot.Node)
		got = append(got, one)
	}
	want := []said{
		{"p2", "Right: Paused", "Spaghetti detected. HMS 0C008042 (serious)", "50", true},
		{"p4", "Front: Finished", "Clear the plate of Front before the next print.\nKnob", "", true},
		{"p1", "Left: Printing", "Layer 9/90 · 1h 21m left", "32", false},
		{"p5", "Shelf: Finished", "Hook", "", false},
	}
	if len(got) != len(want) {
		t.Fatalf("the notices are %+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("notice %d is %+v, want %+v", i, got[i], want[i])
		}
	}
	if _, _, err := Notices(503, []byte(`{"detail": "The API is starting."}`), clock); err == nil || err.Error() != "The API is starting." {
		t.Errorf("a failed read gave %v", err)
	}
	if none, _, err := Notices(200, []byte(`{"printers": []}`), clock); err != nil || none == nil || len(none) > 0 {
		t.Errorf("no printers gave %v, %v", none, err)
	}
}

func TestWhatIsNews(t *testing.T) {
	news := func(printer string) string {
		t.Helper()
		notices, _, err := Notices(200, []byte(`{"printers": [{"id": "p1", "name": "Left", `+printer+`}]}`), clock)
		if err != nil || len(notices) != 1 {
			t.Fatalf("%s: %v, %v", printer, notices, err)
		}
		return notices[0].News
	}
	seen := map[string]string{}
	for _, c := range []string{
		`"activity": "printing", "job_name": "Bracket", "progress": 10`,
		`"activity": "printing", "job_name": "Nova", "progress": 10`,
		`"activity": "printing", "job_name": "Bracket", "progress": 10, "hms": [{"code": "0C008042"}]`,
		`"activity": "paused", "job_name": "Bracket", "progress": 10`,
		`"activity": "finished", "job_name": "Bracket"`,
		`"activity": "finished", "job_name": "Bracket", "awaiting_plate_clear": true`,
	} {
		if was, there := seen[news(c)]; there {
			t.Errorf("%s is no news after %s", c, was)
		}
		seen[news(c)] = c
	}
	if news(`"activity": "printing", "job_name": "Bracket", "progress": 10, "layer": 1, "total_layers": 9`) !=
		news(`"activity": "printing", "job_name": "Bracket", "progress": 55, "layer": 5, "total_layers": 9, "remaining_minutes": 3`) {
		t.Error("how far a print is counts as news")
	}
	if news(`"activity": "printing", "job_name": "Bracket", "progress": 10`) != news(`"activity": "printing", "job_name": "Bracket"`) {
		t.Error("a print whose progress is not known for a moment counts as news")
	}
}

func TestTheListOfNotices(t *testing.T) {
	h := &host{status: 200, body: busy}
	h.page()
	p := NewNotices(hostOf(h))
	s, show := open(t, p)
	tree, _ := s.Snapshot()
	if len(tree.Children) > 1 { // the empty list
		t.Errorf("before the first read it shows %d things", len(tree.Children))
	}
	text := show(p.read(t.Context()))
	holds(t, text, "Printers", "Left: Printing", "Bracket", "Right: Paused", "Spaghetti detected.", "Open Right")
	lacks(t, text, "Back", "Attic")
	if strings.Index(text, "Right: Paused") > strings.Index(text, "Left: Printing") {
		t.Error("what needs a person is not first")
	}
	tree, _ = s.Snapshot()
	if _, err := s.Apply(serve.Act{SurfaceID: NoticesSurface, NodeID: find(tree, "Open Right"), Invoke: "Click"}); err != nil || h.opened != "p2" {
		t.Errorf("it opened %q, %v", h.opened, err)
	}

	h.status, h.body = 503, `{"detail": "The API is starting."}`
	holds(t, show(p.read(t.Context())), "The API is starting.", "Left: Printing", "Last seen at ")
	h.status, h.body = 200, strings.NewReplacer("paused", "idle", "printing", "idle", "finished", "idle", "true", "false", `"hms"`, `"old"`).Replace(busy)
	lacks(t, show(p.read(t.Context())), "Printers", "Left")
}
