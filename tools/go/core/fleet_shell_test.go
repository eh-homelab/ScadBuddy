package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// A machine's recorded shells (#11495, internal/fleet/shell.go and shell_record.go): a person opens
// one, its terminal starts it, fleetd's recorder takes it once and sends its recording, and the
// person reads, stops and deletes it.

const (
	castHead = `{"version":3,"term":{"cols":80,"rows":24}}` + "\n"
	secretly = "deploy --token hunter2-secret"
)

type shells struct {
	*logins
	files *filesAPI
}

func newShells(t *testing.T) *shells {
	t.Helper()
	f := newFilesAPIIn(t, "fleet,fleet-files,fleet-logins,credentials,approvals")
	l := &logins{api: f.api, token: f.fleetToken}
	l.cookie = l.person(alice)
	l.storePublicURL()
	l.settingOn(fleet.TmuxShellSetting)
	t.Cleanup(func() {
		l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE closed_at IS NULL`, 0)
		l.waitFor(`SELECT count(*) FROM fleet_terminal_controls`, 0)
	})
	return &shells{logins: l, files: f}
}

func (s *shells) person(method, path, cookie, body string) answer {
	s.t.Helper()
	return s.do(method, "/api/v1/fleet"+path, body, personCookie(cookie))
}

func (s *shells) openShell(pairs ...any) string {
	s.t.Helper()
	got := s.person("POST", "/machines/"+machineID+"/shells", s.cookie, object(pairs...))
	expect(s.t, got.status, 200)
	expect(s.t, []any{got.body["state"], got.body["mine"], got.body["machine_id"]}, []any{"opened", true, machineID})
	return got.body["id"].(string)
}

func (s *shells) start(id string) answer {
	s.t.Helper()
	return s.do("POST", rotatorBase+"/machines/"+machineID+"/shells/"+id+"/start", `{"cols":80,"rows":24}`, bearer(s.token))
}

func (s *shells) record(id string, pairs ...any) answer {
	s.t.Helper()
	return s.do("POST", rotatorBase+"/machines/"+machineID+"/shells/"+id+"/recording", object(pairs...), bearer(s.token))
}

// recording is the shell's recording as cookie reads it.
func (s *shells) recording(id, cookie, query string) (int, string, http.Header) {
	s.t.Helper()
	status, body, header, err := s.readRecording(id, cookie, query)
	if err != nil {
		s.t.Fatal(err)
	}
	return status, body, header
}

func (s *shells) readRecording(id, cookie, query string) (int, string, http.Header, error) {
	req, _ := http.NewRequest("GET", s.url+"/api/v1/fleet/shells/"+id+"/recording"+query, nil)
	personCookie(cookie)(req)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, "", nil, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	return res.StatusCode, string(body), res.Header, err
}

// events are the actions of the shell's events, oldest first.
func (s *shells) events(id string) string {
	s.t.Helper()
	return strings.Join(s.rows(`SELECT payload->>'action' FROM events WHERE kind = $1 AND payload->>'shell_id' = $2 ORDER BY seq`,
		fleet.ShellEvent, id), " ")
}

func (s *shells) objects(id string) int {
	s.files.bucket.mu.Lock()
	defer s.files.bucket.mu.Unlock()
	n := 0
	for name := range s.files.bucket.kept {
		if strings.Contains(name, "fleet/shells/"+id+"/") {
			n++
		}
	}
	return n
}

func TestAShellIsOpenedRecordedReadAndDeleted(t *testing.T) {
	s := newShells(t)
	id := s.openShell("command", secretly, "record_input", true)

	got := s.start(id)
	expect(t, got.status, 200)
	expect(t, got.body, map[string]any{"command": secretly, "record_input": true})
	expect(t, s.start(id).body["reason"], "shell-started")

	first, second := castHead, `[0.1,"o","hi\r\n"]`+"\n"
	expect(t, s.record(id, "offset", 0, "text", first).body, map[string]any{"bytes": float64(len(first)), "stop": false})
	// Sent again after a lost answer: stored once.
	expect(t, s.record(id, "offset", 0, "text", first).body["bytes"], float64(len(first)))
	expect(t, s.record(id, "offset", 0, "text", strings.Replace(first, "80", "81", 1)).body["reason"], "shell-offset")
	expect(t, s.record(id, "offset", 7, "text", second).body["reason"], "shell-offset")
	expect(t, s.record(id, "offset", len(first), "text", "no newline").status, 422)
	expect(t, s.record(id, "offset", len(first), "text", second, "missing", 12).body["bytes"], float64(len(first+second)))
	// Only a beat: nothing stored.
	expect(t, s.record(id, "offset", len(first+second), "text", "").body["bytes"], float64(len(first+second)))

	status, body, header := s.recording(id, s.cookie, "?download=1")
	expect(t, []any{status, body}, []any{200, first + second})
	expect(t, []any{header.Get("Content-Type"), header.Get("X-Content-Type-Options"), header.Get("Cache-Control")},
		[]any{"application/x-asciicast", "nosniff", "private, no-store"})
	expect(t, header.Get("Content-Disposition"), `attachment; filename="shell-`+id[:8]+`.cast"`)

	one := s.person("GET", "/shells/"+id, s.cookie, "")
	expect(t, []any{one.body["state"], one.body["bytes"], one.body["missing_bytes"], one.body["record_input"]},
		[]any{"running", float64(len(first + second)), 12.0, true})
	expect(t, s.person("DELETE", "/shells/"+id, s.cookie, "").body["reason"], "shell-running")

	last := `[0.2,"x","3"]` + "\n"
	expect(t, s.record(id, "offset", len(first+second), "text", last, "missing", 12,
		"end", map[string]any{"exit_code": 3, "reason": "exited"}).status, 200)
	// The end sent again is answered, and one more part is not taken.
	expect(t, s.record(id, "offset", len(first+second), "text", last, "missing", 12,
		"end", map[string]any{"exit_code": 3, "reason": "exited"}).status, 200)
	expect(t, s.record(id, "offset", len(first+second+last), "text", last).body["reason"], "shell-ended")
	one = s.person("GET", "/shells/"+id, s.cookie, "")
	expect(t, []any{one.body["state"], one.body["end_reason"], one.body["exit_code"]}, []any{"ended", "exited", 3.0})
	// The end merges the parts.
	expect(t, s.count(`SELECT count(*) FROM fleet_shell_chunks WHERE shell_id = $1`, id), 1)
	expect(t, s.objects(id), 1)
	_, body, _ = s.recording(id, s.cookie, "")
	expect(t, body, first+second+last)

	list := s.person("GET", "/shells?machine_id="+machineID, s.cookie, "")
	expect(t, []any{len(list.body["shells"].([]any)), list.body["more"]}, []any{1, false})

	expect(t, s.person("DELETE", "/shells/"+id, s.cookie, "").status, 200)
	expect(t, s.person("GET", "/shells/"+id, s.cookie, "").status, 404)
	expect(t, []any{s.objects(id), s.count(`SELECT count(*) FROM fleet_shells`), s.count(`SELECT count(*) FROM store_blobs WHERE kind = 'fleet_shell'`)},
		[]any{0, 0, 0})
	expect(t, s.events(id), "opened started ended deleted")
	// Neither the command nor the output reaches the audit or an event.
	expect(t, s.count(`SELECT count(*) FROM ai_audit WHERE detail LIKE '%hunter2%'`), 0)
	expect(t, s.count(`SELECT count(*) FROM events WHERE payload::text LIKE '%hunter2%'`), 0)
	for _, action := range []string{"fleet.shell-open", "fleet.shell-delete"} {
		expect(t, s.audits(action), 1)
	}
	expect(t, s.audits("fleet.shell-recording"), 2)
}

func TestAShellIsForItsPersonAlone(t *testing.T) {
	s := newShells(t)
	other := s.person0(bob)
	open := func(cookie, body string) any {
		return s.person("POST", "/machines/"+machineID+"/shells", cookie, body).body["reason"]
	}
	expect(t, open(other, `{}`), "tmux-not-allowed")
	expect(t, open(s.cookie, `{"dir":"/etc"}`), "unknown-dir")
	expect(t, s.do("POST", "/api/v1/fleet/machines/"+machineID+"/shells", `{}`, bearer(s.token)).status == 200, false)
	id := s.openShell()
	expect(t, s.person("GET", "/shells/"+id, other, "").body["reason"], "unknown-shell")
	expect(t, len(s.person("GET", "/shells", other, "").body["shells"].([]any)), 0)
	for _, act := range [][2]string{{"POST", "/stop"}, {"DELETE", ""}, {"GET", "/recording"}} {
		expect(t, s.person(act[0], "/shells/"+id+act[1], other, "").status, 404)
	}
	// With the setting that lets any person command a machine, bob opens one too: the machine's
	// person, alice, reads it, since her machine writes it; bob still reads only his own.
	s.settingOn(fleet.TmuxAnyPersonSetting)
	got := s.person("POST", "/machines/"+machineID+"/shells", other, `{"command":"id"}`)
	expect(t, got.status, 200)
	hers := s.person("GET", "/shells/"+got.body["id"].(string), s.cookie, "")
	expect(t, []any{hers.status, hers.body["mine"], hers.body["opened_by"]}, []any{200, false, bob})
	expect(t, len(s.person("GET", "/shells", other, "").body["shells"].([]any)), 1)
	expect(t, len(s.person("GET", "/shells", s.cookie, "").body["shells"].([]any)), 2)
	// Another machine's token gives no shell of this one.
	laptop, token := s.laptop()
	_ = laptop
	expect(t, s.do("POST", rotatorBase+"/machines/"+machineID+"/shells/"+id+"/start", `{"cols":80,"rows":24}`, bearer(token)).status == 200, false)
}

func (s *shells) person0(principal string) string { return s.logins.person(principal) }

func TestTheShellSettingGatesTheOpenAndTheStartNotTheRest(t *testing.T) {
	s := newShells(t)
	waiting, running := s.openShell(), s.openShell()
	expect(t, s.start(running).status, 200)
	expect(t, s.record(running, "offset", 0, "text", castHead).status, 200)
	s.sql(`UPDATE settings SET value = 'false' WHERE name = $1`, fleet.TmuxShellSetting)
	expect(t, s.person("POST", "/machines/"+machineID+"/shells", s.cookie, `{}`).body["reason"], "tmux-off")
	expect(t, s.start(waiting).body["reason"], "tmux-off")
	expect(t, s.person("GET", "/tmux", s.cookie, "").body["shell"], false)
	// The one that runs goes on recorded, and can be stopped.
	expect(t, s.record(running, "offset", len(castHead), "text", "[1,\"o\",\"a\"]\n").body["stop"], false)
	expect(t, s.person("POST", "/shells/"+running+"/stop", s.cookie, "").status, 200)
	expect(t, s.person("POST", "/shells/"+running+"/stop", s.cookie, "").status, 200)
	expect(t, s.audits("fleet.shell-stop"), 1)
	expect(t, s.record(running, "offset", len(castHead)+12, "text", "").body["stop"], true)
	// One that waits ends at once.
	got := s.person("POST", "/shells/"+waiting+"/stop", s.cookie, "")
	expect(t, []any{got.body["state"], got.body["end_reason"]}, []any{"ended", "stopped"})
}

func TestShellsAreBoundedAndExpire(t *testing.T) {
	s := newShells(t)
	id := s.openShell()
	s.sql(`UPDATE fleet_shells SET opened_at = now() - interval '11 minutes' WHERE id = $1`, id)
	expect(t, s.person("GET", "/shells/"+id, s.cookie, "").body["state"], "expired")
	expect(t, s.start(id).body["reason"], "shell-started")
	for range 20 {
		s.openShell()
	}
	expect(t, s.person("POST", "/machines/"+machineID+"/shells", s.cookie, `{}`).body["reason"], "too-many-shells")
	page := s.person("GET", "/shells?limit=5", s.cookie, "")
	expect(t, page.body["more"], true)
	seen := map[string]bool{}
	for range 5 {
		rows := page.body["shells"].([]any)
		for _, row := range rows {
			seen[row.(map[string]any)["id"].(string)] = true
		}
		page = s.person("GET", "/shells?limit=5&before="+rows[len(rows)-1].(map[string]any)["id"].(string), s.cookie, "")
	}
	expect(t, []any{len(seen), len(page.body["shells"].([]any))}, []any{21, 0})
	expect(t, s.person("DELETE", "/shells/"+id, s.cookie, "").status, 200)
}

// A long recording's small parts become one blob every minute or so, and read the same.
func TestAShellsSmallPartsAreMerged(t *testing.T) {
	s := newShells(t)
	id := s.openShell()
	expect(t, s.start(id).status, 200)
	whole := castHead
	expect(t, s.record(id, "offset", 0, "text", castHead).status, 200)
	var last string
	for i := range 70 {
		last = `[1,"o","` + strings.Repeat(string(rune('a'+i%26)), i) + `"]` + "\n"
		expect(t, s.record(id, "offset", len(whole), "text", last).status, 200)
		whole += last
		if i == 58 {
			// The 60th part merged them all: that part sent again is still known.
			expect(t, s.count(`SELECT count(*) FROM fleet_shell_chunks`), 1)
			expect(t, s.record(id, "offset", len(whole)-len(last), "text", last).body["bytes"], float64(len(whole)))
		}
	}
	expect(t, s.count(`SELECT count(*) FROM fleet_shell_chunks`), 12)
	expect(t, s.objects(id), 12)
	_, body, _ := s.recording(id, s.cookie, "")
	expect(t, body == whole, true)
}

// A part that a merge replaces while a page reads the recording is read from its merged blob.
func TestARecordingIsReadWholeWhileItsPartsMerge(t *testing.T) {
	s := newShells(t)
	id := s.openShell()
	expect(t, s.start(id).status, 200)
	line := func(i int) string { return fmt.Sprintf("[0.1, \"o\", \"line %04d\"]\n", i) }
	const lines = 130
	whole := ""
	for i := range lines {
		whole += line(i)
	}
	done := make(chan struct{})
	var reads atomic.Int64
	var reading sync.WaitGroup
	for range 4 {
		reading.Go(func() {
			for {
				select {
				case <-done:
					return
				default:
				}
				if status, body, _, err := s.readRecording(id, s.cookie, ""); err != nil || status != 200 || !strings.HasPrefix(whole, body) {
					t.Errorf("read %d, %v: %.200s", status, err, body)
					return
				}
				reads.Add(1)
			}
		})
	}
	at := 0
	for i := range lines {
		expect(t, s.record(id, "offset", at, "text", line(i)).status, 200)
		at += len(line(i))
	}
	close(done)
	reading.Wait()
	t.Logf("%d reads", reads.Load())
	_, body, _ := s.recording(id, s.cookie, "")
	expect(t, body == whole, true)
}

func (s *shells) terminal(cookie, id string) *websocket.Conn {
	s.t.Helper()
	conn, res, err := s.dialTerminal(cookie, ownOrigin, "/api/v1/fleet/shells/"+id+"/terminal?cols=80&rows=24")
	if err != nil {
		s.t.Fatalf("the shell's terminal did not open: %v %v", err, res)
	}
	return conn
}

func TestAShellsTerminalStartsItAndEndsWithIt(t *testing.T) {
	s := newShells(t)
	f := s.fleetd()
	id := s.openShell()

	b := s.terminal(s.cookie, id)
	expect(t, readState(t, b)["state"], "connecting")
	open := f.next()
	expect(t, []any{open["session_id"], open["shell"]}, []any{id, map[string]any{"start": true}})
	expect(t, s.start(id).status, 200)
	ended := f.echo(open)
	expect(t, readState(t, b)["state"], "open")
	expect(t, readBytes(t, b), fleetdHello)
	_ = b.Close(websocket.StatusNormalClosure, "")
	<-ended
	expect(t, f.next()["type"], "close")

	// Opened again, it shows the same shell and starts none.
	b = s.terminal(s.cookie, id)
	readState(t, b)
	open = f.next()
	expect(t, open["shell"], map[string]any{"start": false})
	stream, _, err := f.dialStream(open["terminal_id"].(string), open["secret"].(string))
	if err != nil {
		t.Fatal(err)
	}
	_ = stream.Close(4000, "pane-gone")
	closedWith(t, b, "shell-ended")
	expect(t, f.next()["type"], "close")

	// A fleetd from before shells knows no such session.
	b = s.terminal(s.cookie, id)
	readState(t, b)
	open = f.next()
	stream, _, err = f.dialStream(open["terminal_id"].(string), open["secret"].(string))
	if err != nil {
		t.Fatal(err)
	}
	_ = stream.Close(4000, "not-in-tmux")
	closedWith(t, b, "fleetd-too-old")

	closedWith(t, s.terminal(s.person0(bob), id), "unknown-shell")
	expect(t, s.record(id, "offset", 0, "text", castHead, "end", map[string]any{"exit_code": 0, "reason": "exited"}).status, 200)
	closedWith(t, s.terminal(s.cookie, id), "shell-ended")
	if conn, _, err := s.dialTerminal(s.cookie, "https://elsewhere.test", "/api/v1/fleet/shells/"+id+"/terminal?cols=80&rows=24"); err == nil {
		_ = conn.CloseNow()
		t.Error("another origin opened a shell's terminal")
	}
}

func TestAShellsTerminalClosesWhenTheSettingGoesOff(t *testing.T) {
	t.Cleanup(fleet.SetTerminalRecheck(20 * time.Millisecond))
	s := newShells(t)
	f := s.fleetd()
	id := s.openShell()
	b := s.terminal(s.cookie, id)
	readState(t, b)
	open := f.next()
	ended := f.echo(open)
	readState(t, b)
	readBytes(t, b)
	s.sql(`UPDATE settings SET value = 'false' WHERE name = $1`, fleet.TmuxShellSetting)
	s.endsWith(f, b, open, ended, "tmux-off")
	closedWith(t, s.terminal(s.cookie, id), "tmux-off")
}

func TestTheRetentionTakesShellsWithTheSessions(t *testing.T) {
	s := newShells(t)
	made := func(age string, end bool) string {
		id := s.openShell()
		expect(t, s.start(id).status, 200)
		expect(t, s.record(id, "offset", 0, "text", castHead).status, 200)
		if end {
			expect(t, s.record(id, "offset", len(castHead), "text", "", "end", map[string]any{"exit_code": 0, "reason": "exited"}).status, 200)
			s.sql(`UPDATE fleet_shells SET ended_at = now() - $2::interval, seen_at = now() - $2::interval WHERE id = $1`, id, age)
		} else {
			s.sql(`UPDATE fleet_shells SET seen_at = now() - $2::interval WHERE id = $1`, id, age)
		}
		return id
	}
	old, fresh, running, lost := made("40 days", true), made("1 day", true), made("1 minute", false), made("25 hours", false)
	half := made("1 day", true)
	s.sql(`UPDATE fleet_shells SET deleted_at = now() WHERE id = $1`, half)
	sweep := func() fleet.Swept {
		t.Helper()
		got, err := s.files.retention().Sweep(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	// With no limit, only the delete a person began is finished, and the lost shell is ended.
	got := sweep()
	expect(t, []any{got.Shells, got.LostShells, got.Sessions}, []any{int64(1), int64(1), int64(0)})
	expect(t, []any{s.objects(half), s.objects(old)}, []any{0, 1})
	expect(t, s.person("GET", "/shells/"+lost, s.cookie, "").body["end_reason"], "lost")
	// The lost shell's recorder comes back: it runs again.
	expect(t, s.record(lost, "offset", len(castHead), "text", "[1,\"o\",\"a\"]\n").status, 200)
	expect(t, s.person("GET", "/shells/"+lost, s.cookie, "").body["state"], "running")
	s.files.setting("fleet_uploads_max_age_days", 30)
	expect(t, sweep().Shells, int64(1))
	expect(t, []any{s.objects(old), s.objects(fresh)}, []any{0, 1})
	expect(t, s.events(old), "opened started ended deleted")
	// Over the size, the oldest that ended goes; a running one never does.
	s.files.setting("fleet_uploads_max_total_bytes", 1)
	expect(t, sweep().Shells, int64(1))
	expect(t, []any{s.objects(fresh), s.objects(running), s.objects(lost)}, []any{0, 1, 2})
}

func TestTheShellsGaugeNamesEachMachine(t *testing.T) {
	s := newShells(t)
	for _, seen := range []string{"0", "0", "1 hour"} {
		id := s.openShell()
		expect(t, s.start(id).status, 200)
		s.sql(`UPDATE fleet_shells SET seen_at = now() - $2::interval WHERE id = $1`, id, seen)
	}
	reader := sdkmetric.NewManualReader()
	if err := fleet.ObserveShells(sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader)), s.pool); err != nil {
		t.Fatal(err)
	}
	var rm metricdata.ResourceMetrics
	if err := reader.Collect(t.Context(), &rm); err != nil {
		t.Fatal(err)
	}
	got := map[string]int64{}
	for _, p := range rm.ScopeMetrics[0].Metrics[0].Data.(metricdata.Gauge[int64]).DataPoints {
		state, _ := p.Attributes.Value("state")
		got[state.AsString()] += p.Value
	}
	want, _ := json.Marshal(map[string]int64{"running": 2, "unreachable": 1})
	have, _ := json.Marshal(got)
	expect(t, string(have), string(want))
}
