package realtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

const (
	ownID   = "0f6a2b1c-0000-4000-8000-000000000001"
	otherID = "0f6a2b1c-0000-4000-8000-000000000002"
	token   = "Bearer sbdev_" + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
)

// tokens is one live device token.
type tokens struct{}

func (tokens) DeviceOf(_ context.Context, authorization string) (string, error) {
	if authorization != token {
		return "", errors.New("no")
	}
	return ownID, nil
}

func (tokens) Live(_ context.Context, authorization string) (string, bool, error) {
	return ownID, authorization == token, nil
}

func (tokens) CallVisible(context.Context, string, string) bool { return true }

func (tokens) TasksVisible(context.Context, string, string) (bool, error) { return true, nil }

func (tokens) TasksFollowed(context.Context, string) ([]string, error) { return nil, nil }

func (tokens) TaskGone(context.Context, string) (bool, error) { return false, nil }

// deviceServer is a socket with one live device token, under mode.
func deviceServer(t *testing.T, mode auth.Mode) *httptest.Server {
	t.Helper()
	pool := testdb.New(t)
	hub := bus.NewHub(pool, nil)
	t.Cleanup(hub.Close)
	gate := auth.NewGate(&auth.Resolver{Pool: pool}, mode, nil)
	sock, err := New(context.Background(), hub, pool, http.NotFoundHandler(), func(string) string { return "" }, gate)
	if err != nil {
		t.Fatal(err)
	}
	sock.Devices = tokens{}
	hub.Start(5 * time.Second)
	server := httptest.NewServer(sock)
	t.Cleanup(server.Close)
	return server
}

// dialAt opens a handshake on path, with authorization when it is not empty.
func dialAt(t *testing.T, server *httptest.Server, path, authorization string) (net.Conn, *bufio.Reader, int) {
	t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(server.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	req := "GET " + path + " HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n" +
		"Sec-WebSocket-Key: " + base64.StdEncoding.EncodeToString([]byte("0123456789abcdef")) + "\r\n"
	if authorization != "" {
		req += "Authorization: " + authorization + "\r\n"
	}
	_, _ = conn.Write([]byte(req + "\r\n"))
	read := bufio.NewReader(conn)
	res, err := http.ReadResponse(read, nil)
	if err != nil {
		t.Fatal(err)
	}
	return conn, read, res.StatusCode
}

// The device path opens for a live device token only, in every mode: no credential, a
// person's access token or a bad device token is a 401 before the handshake, even in off and
// observe, where the person's path serves a signed-out socket. The person's path never takes
// a device token.
func TestDevicePathOnlyTakesADeviceToken(t *testing.T) {
	for _, mode := range []auth.Mode{auth.Off, auth.Observe, auth.Enforce} {
		server := deviceServer(t, mode)
		for _, authorization := range []string{"", "Bearer sbpat_" + strings.Repeat("A", 43),
			"Bearer sbdev_" + strings.Repeat("B", 43), "Basic " + strings.TrimPrefix(token, "Bearer ")} {
			if _, _, status := dialAt(t, server, DevicePath, authorization); status != 401 {
				t.Errorf("%s: %q on the device path: %d", mode, authorization, status)
			}
		}
		if _, _, status := dialAt(t, server, DevicePath, token); status != 101 {
			t.Errorf("%s: a live device token on the device path: %d", mode, status)
		}
		if _, _, status := dialAt(t, server, Path, token); status != 401 {
			t.Errorf("%s: a device token on the person's path: %d", mode, status)
		}
	}
}

// Without the devices area the device path is refused (403) to every handshake, a live
// device token and no credential too, in every mode.
func TestDevicePathRefusedWithoutTheArea(t *testing.T) {
	for _, mode := range []auth.Mode{auth.Off, auth.Observe, auth.Enforce} {
		server := deviceServer(t, mode)
		server.Config.Handler.(*Socket).Devices = nil
		for _, authorization := range []string{"", token, "Bearer sbpat_" + strings.Repeat("A", 43)} {
			if _, _, status := dialAt(t, server, DevicePath, authorization); status != http.StatusForbidden {
				t.Errorf("%s: %q on the device path without the area: %d", mode, authorization, status)
			}
		}
	}
}

// Only an upgrade is the socket: a plain GET of the device path, even with a live device
// token, goes on to the next handler, so a public route for the path opens nothing more.
func TestDevicePathPlainGetGoesOn(t *testing.T) {
	server := deviceServer(t, auth.Observe)
	req, err := http.NewRequest("GET", server.URL+DevicePath, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("a plain GET of the device path: %d, want the next handler's 404", res.StatusCode)
	}
}

// A device token follows its own topic (and the task topics, while TasksVisible holds):
// another device's, or any other realtime topic, is refused.
func TestRealtimeDeviceOwnTopicOnly(t *testing.T) {
	server := deviceServer(t, auth.Observe)
	conn, read, status := dialAt(t, server, DevicePath, token)
	if status != 101 {
		t.Fatalf("a live device token: %d", status)
	}
	send := func(text string) {
		frame := []byte{0x81, 0x80 | byte(len(text)), 0, 0, 0, 0}
		_, _ = conn.Write(append(frame, text...))
	}
	next := func() string {
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		var head [2]byte
		if _, err := io.ReadFull(read, head[:]); err != nil {
			t.Fatal(err)
		}
		payload := make([]byte, int(head[1]&0x7f))
		_, _ = io.ReadFull(read, payload)
		return string(payload)
	}
	for _, topic := range []string{"device:" + otherID, "filament:x", "models", "device:call:" + ownID} {
		send(`{"type":"subscribe","topics":["` + topic + `"]}`)
		if got := next(); !strings.Contains(got, `"type":"error"`) {
			t.Errorf("%s: %s", topic, got)
		}
	}
	send(`{"type":"subscribe","topics":["device:` + ownID + `"]}`)
	if got := next(); !strings.HasPrefix(got, `{"type":"subscribed","topics":["device:`+ownID+`"]`) {
		t.Fatalf("own topic: %s", got)
	}
}

// taskTokens is a device's task reads, set by a test: visible is each task's answer ("" the
// setting and the switch), failing the reads that fail ("gone:<id>" a TaskGone read), gone the
// tasks with no row, followed the list read.
type taskTokens struct {
	tokens
	visible, failing, gone map[string]bool
	followed               []string
	// onVisible, when set, runs at each TasksVisible read.
	onVisible func()
	// deadlines is each TasksVisible read's context deadline, in order.
	deadlines []time.Time
}

var errRead = errors.New("the database did not answer")

func (f *taskTokens) TasksVisible(ctx context.Context, _ string, task string) (bool, error) {
	if f.onVisible != nil {
		f.onVisible()
	}
	if d, ok := ctx.Deadline(); ok {
		f.deadlines = append(f.deadlines, d)
	}
	if f.failing[task] {
		return false, errRead
	}
	return f.visible[task], nil
}

func (f *taskTokens) TaskGone(_ context.Context, task string) (bool, error) {
	if f.failing["gone:"+task] {
		return false, errRead
	}
	return f.gone[task], nil
}

func (f *taskTokens) TasksFollowed(context.Context, string) ([]string, error) {
	return f.followed, nil
}

// deviceSession is a device socket's state with f as its devices area, on a connection whose
// frames are read and dropped.
func deviceSession(t *testing.T, f *taskTokens) *session {
	t.Helper()
	server, client := net.Pipe()
	t.Cleanup(func() { server.Close(); client.Close() })
	go func() { _, _ = io.Copy(io.Discard, client) }()
	c := &conn{net: server, rw: bufio.NewReadWriter(bufio.NewReader(server), bufio.NewWriter(server)),
		pong: make(chan struct{}, 1)}
	return &session{s: &Socket{Hub: bus.NewHub(nil, nil), Devices: f}, c: c, who: caller{device: ownID},
		topics: map[string]bool{}, knownTasks: map[string]bool{}}
}

// taskChanged is a task.changed event for id in state.
func taskChanged(t *testing.T, id, state string) *bus.Event {
	t.Helper()
	e, err := bus.Decode(`{"kind":"task.changed","task_id":"` + id + `","run_id":"r1","state":"` + state + `"}`)
	if err != nil {
		t.Fatal(err)
	}
	return e
}

const (
	taskA = "1b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c41"
	taskB = "2b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c42"
	taskC = "3b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c43"
	taskD = "4b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c44"
)

// A task:<id> is known only once its subscribe is followed: a frame refused for another topic,
// or a topic past MaxTopics, leaves the task unknown.
func TestATaskTopicIsKnownOnlyOnceFollowed(t *testing.T) {
	ctx := context.Background()
	x := deviceSession(t, &taskTokens{visible: map[string]bool{"": true, taskA: true}})
	if err := x.frame(ctx, message{text: `{"type":"subscribe","topics":["task:` + taskA + `","models"]}`}); err != nil {
		t.Fatal(err)
	}
	if x.knownTasks[taskA] || x.topics["task:"+taskA] {
		t.Fatal("a refused subscribe made its task known")
	}
	for i := range MaxTopics {
		x.topics[fmt.Sprintf("device:x%d", i)] = true
	}
	if err := x.frame(ctx, message{text: `{"type":"subscribe","topics":["task:` + taskA + `"]}`}); err != nil {
		t.Fatal(err)
	}
	if x.knownTasks[taskA] {
		t.Fatal("a task topic past MaxTopics is known")
	}
	clear(x.topics)
	if err := x.frame(ctx, message{text: `{"type":"subscribe","topics":["task:` + taskA + `"]}`}); err != nil {
		t.Fatal(err)
	}
	if !x.knownTasks[taskA] {
		t.Fatal("a followed task topic is not known")
	}
}

// A failed read refuses a task's frame but keeps a known task known; only a refusal the reads
// gave drops it. An unknown task with a failed read is refused, and stays unknown.
func TestAFailedReadKeepsAKnownTask(t *testing.T) {
	ctx := context.Background()
	f := &taskTokens{visible: map[string]bool{"": true}, failing: map[string]bool{taskA: true, taskB: true},
		gone: map[string]bool{}}
	x := deviceSession(t, f)
	x.knownTasks[taskA] = true
	if x.taskFrameAllowed(ctx, taskChanged(t, taskA, "open")) {
		t.Fatal("a failed read sent a known task's frame whose row is there")
	}
	if !x.knownTasks[taskA] {
		t.Fatal("a failed read dropped a known task")
	}
	if x.taskFrameAllowed(ctx, taskChanged(t, taskB, "open")) || x.knownTasks[taskB] {
		t.Fatal("a failed read sent an unknown task's frame")
	}
	f.failing = map[string]bool{"gone:" + taskA: true}
	if x.taskFrameAllowed(ctx, taskChanged(t, taskA, "open")) || !x.knownTasks[taskA] {
		t.Fatal("a failed read of whether the row is gone dropped a known task")
	}
	// The row is gone: the known task's last frame passes, though its own read failed.
	f.failing = map[string]bool{taskA: true}
	f.gone[taskA] = true
	if !x.taskFrameAllowed(ctx, taskChanged(t, taskA, "cancelled")) {
		t.Fatal("a known task whose row is gone was refused")
	}
	x.knownTasks[taskA] = true
	f.failing, f.gone = nil, map[string]bool{}
	if x.taskFrameAllowed(ctx, taskChanged(t, taskA, "open")) || x.knownTasks[taskA] {
		t.Fatal("a refusal the reads gave kept the task known")
	}
}

// Past MaxKnownTasks a task is not known, and the socket logs one warning.
func TestTheKnownTasksCapLogsOnce(t *testing.T) {
	var out bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&out, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	x := deviceSession(t, &taskTokens{})
	ctx := context.Background()
	for i := range MaxKnownTasks + 2 {
		x.knowTask(ctx, fmt.Sprintf("t%d", i))
	}
	if len(x.knownTasks) != MaxKnownTasks {
		t.Fatalf("%d tasks known", len(x.knownTasks))
	}
	if n := strings.Count(out.String(), "a device socket knows the most tasks it keeps"); n != 1 {
		t.Fatalf("%d warnings: %s", n, out.String())
	}
}

// A resync's list read replaces the known tasks, but each task:<id> the socket follows that the
// device may still read stays known, though the list read does not show it.
func TestAResyncKeepsTheFollowedTaskTopics(t *testing.T) {
	// taskA's topic is followed and the device may read it; taskD's topic is followed, but the
	// device may no longer read it, so the resync does not make it known again.
	x := deviceSession(t, &taskTokens{followed: []string{taskC}, visible: map[string]bool{taskA: true}})
	x.topics["tasks"], x.topics["task:"+taskA], x.topics["task:"+taskD] = true, true, true
	x.knownTasks[taskA], x.knownTasks[taskB], x.knownTasks[taskD] = true, true, true
	x.learnTasks(context.Background(), true)
	if !x.knownTasks[taskA] || x.knownTasks[taskB] || !x.knownTasks[taskC] || x.knownTasks[taskD] || len(x.knownTasks) != 2 {
		t.Fatalf("known after a resync: %v", x.knownTasks)
	}
}

// A task:<id> subscribe the read goroutine accepts while a resync reads its topics stays known.
func TestATaskTopicFollowedDuringAResyncStaysKnown(t *testing.T) {
	f := &taskTokens{visible: map[string]bool{taskA: true}}
	x := deviceSession(t, f)
	x.topics["tasks"], x.topics["task:"+taskA] = true, true
	f.onVisible = func() {
		// As frame does for an accepted task:<id>: the topic, then the known task.
		x.mu.Lock()
		x.topics["task:"+taskD] = true
		x.knowTask(context.Background(), taskD)
		x.mu.Unlock()
	}
	x.learnTasks(context.Background(), true)
	if !x.knownTasks[taskA] || !x.knownTasks[taskD] {
		t.Fatalf("known after a resync: %v", x.knownTasks)
	}
}

// Each task read a resync makes has a timeout of its own (#8905): one read that runs long does
// not use up the time of the reads after it, which would count as failed reads.
func TestEachResyncTaskReadHasItsOwnTimeout(t *testing.T) {
	f := &taskTokens{visible: map[string]bool{taskA: true, taskD: true}}
	f.onVisible = func() { time.Sleep(5 * time.Millisecond) }
	x := deviceSession(t, f)
	x.topics["tasks"], x.topics["task:"+taskA], x.topics["task:"+taskD] = true, true, true
	x.learnTasks(context.Background(), true)
	if len(f.deadlines) != 2 || !f.deadlines[1].After(f.deadlines[0]) {
		t.Fatalf("deadlines %v, want a later one for the second read", f.deadlines)
	}
}

// A resync that leaves the set with room clears knownFull, so a set that fills up again warns
// again.
func TestAResyncLetsAFullSetWarnAgain(t *testing.T) {
	x := deviceSession(t, &taskTokens{})
	x.topics["tasks"] = true
	x.knownFull = true
	x.learnTasks(context.Background(), true)
	if x.knownFull {
		t.Fatal("knownFull still set after a resync")
	}
}

// A resync of a set that stays full keeps knownFull, so it logs no second warning (#8924).
func TestAResyncOfAFullSetWarnsNoMore(t *testing.T) {
	var out bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&out, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	var ids []string
	for i := range MaxKnownTasks + 2 {
		ids = append(ids, fmt.Sprintf("t%d", i))
	}
	x := deviceSession(t, &taskTokens{followed: ids})
	x.topics["tasks"] = true
	ctx := context.Background()
	x.learnTasks(ctx, false)
	x.learnTasks(ctx, true)
	x.learnTasks(ctx, true)
	if !x.knownFull || len(x.knownTasks) != MaxKnownTasks {
		t.Fatalf("knownFull %v, %d tasks known", x.knownFull, len(x.knownTasks))
	}
	if n := strings.Count(out.String(), "a device socket knows the most tasks it keeps"); n != 1 {
		t.Fatalf("%d warnings: %s", n, out.String())
	}
}

// A full set that has room after a resync, then fills up again, warns a second time (#8937).
func TestAFullSetWithRoomAfterAResyncWarnsAgainWhenFull(t *testing.T) {
	var out bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&out, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	var ids []string
	for i := range MaxKnownTasks + 2 {
		ids = append(ids, fmt.Sprintf("t%d", i))
	}
	f := &taskTokens{followed: ids}
	x := deviceSession(t, f)
	x.topics["tasks"] = true
	ctx := context.Background()
	x.learnTasks(ctx, false)
	// The list shrinks: the resync leaves the set with room.
	f.followed = ids[:3]
	x.learnTasks(ctx, true)
	if x.knownFull || len(x.knownTasks) != 3 {
		t.Fatalf("knownFull %v, %d tasks known", x.knownFull, len(x.knownTasks))
	}
	// It grows again: the set fills up and warns once more.
	f.followed = ids
	x.learnTasks(ctx, true)
	if n := strings.Count(out.String(), "a device socket knows the most tasks it keeps"); n != 2 {
		t.Fatalf("%d warnings: %s", n, out.String())
	}
}
