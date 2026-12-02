package fleetchat

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type fakeChat struct {
	channels []ChannelSummary
	messages []Message
	more     bool
	err      error
	calls    []chatCall
}

type chatCall struct {
	channel string
	before  int64
	limit   int
}

func (f *fakeChat) AllChannels(context.Context) ([]ChannelSummary, error) {
	return f.channels, f.err
}

func (f *fakeChat) ChannelMessages(_ context.Context, channel string, before int64, limit int) ([]Message, bool, error) {
	f.calls = append(f.calls, chatCall{channel, before, limit})
	if channel == "nobody" {
		return nil, false, ErrUnknownChannel
	}
	return f.messages, f.more, f.err
}

// chatMux mounts the handlers as the fleet binary does.
func chatMux(svc *Service) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/api/channels", NewChannelsHandler(svc))
	mux.Handle("/api/channels/{channel}/messages", NewChannelMessagesHandler(svc))
	return mux
}

func chatGetJSON(t *testing.T, h http.Handler, method, target string) (int, map[string]any) {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, target, nil))
	var body map[string]any
	if rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s %s: %v: %s", method, target, err, rec.Body.String())
		}
	}
	return rec.Code, body
}

func TestTheChannelsHandlerListsEveryChannel(t *testing.T) {
	sent := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	seq := int64(7)
	store := newFakeStore()
	chat := &fakeChat{channels: []ChannelSummary{
		{Name: "eh-homelab/scadbuddy#1", Members: []string{"aaaaaaaa"}, LastSeq: &seq, LastSentAt: &sent},
		{Name: "quiet", Members: []string{}},
	}}
	h := chatMux(NewService(store, newFakeBus(), DefaultConfig()).WithChatReader(chat))

	code, body := chatGetJSON(t, h, "GET", "/api/channels")
	if code != 200 {
		t.Fatalf("%d %v", code, body)
	}
	list := body["channels"].([]any)
	first := list[0].(map[string]any)
	if first["name"] != "eh-homelab/scadbuddy#1" || first["last_seq"] != float64(7) || first["last_sent_at"] != "2026-12-01T12:00:00Z" {
		t.Fatalf("first channel: %v", first)
	}
	if quiet := list[1].(map[string]any); quiet["last_seq"] != nil || quiet["last_sent_at"] != nil {
		t.Fatalf("a channel with no message: %v", quiet)
	}
	if store.touches != 0 {
		t.Fatalf("a person's read touched %d agents", store.touches)
	}
	if code, _ := chatGetJSON(t, h, "GET", "/api/channels?limit=1"); code != 400 {
		t.Fatalf("a query parameter: %d", code)
	}
	if code, _ := chatGetJSON(t, h, "POST", "/api/channels"); code != 405 {
		t.Fatalf("POST: %d", code)
	}
	if code, _ := chatGetJSON(t, h, "HEAD", "/api/channels"); code != 200 {
		t.Fatalf("HEAD: %d", code)
	}

	chat.err = errors.New("core is down: secret detail")
	code, body = chatGetJSON(t, h, "GET", "/api/channels")
	if code != 502 || strings.Contains(body["detail"].(string), "secret") {
		t.Fatalf("a reader error: %d %v", code, body)
	}
}

func TestTheMessagesHandlerPagesAChannel(t *testing.T) {
	chat := &fakeChat{messages: []Message{{Seq: 9, From: "aaaaaaaa", Channel: "ops", Text: "<b>hi</b>"}}, more: true}
	h := chatMux(NewService(newFakeStore(), newFakeBus(), Config{PageSize: 50, MaxPageSize: 200}).WithChatReader(chat))

	code, body := chatGetJSON(t, h, "GET", "/api/channels/ops/messages")
	if code != 200 || body["more"] != true {
		t.Fatalf("%d %v", code, body)
	}
	if m := body["messages"].([]any)[0].(map[string]any); m["text"] != "<b>hi</b>" || m["from"] != "aaaaaaaa" {
		t.Fatalf("message: %v", m)
	}
	// A reference is "~" and its base64url.
	seg := ChannelSegment("eh-homelab/scadbuddy#12")
	if code, _ := chatGetJSON(t, h, "GET", "/api/channels/"+seg+"/messages?before=9&limit=20"); code != 200 {
		t.Fatalf("a reference: %d", code)
	}
	want := []chatCall{{"ops", 0, 50}, {"eh-homelab/scadbuddy#12", 9, 20}}
	if len(chat.calls) != 2 || chat.calls[0] != want[0] || chat.calls[1] != want[1] {
		t.Fatalf("calls %v, want %v", chat.calls, want)
	}

	for _, target := range []string{
		"/api/channels/ops/messages?before=0",
		"/api/channels/ops/messages?before=x",
		"/api/channels/ops/messages?limit=0",
		"/api/channels/ops/messages?limit=201",
		"/api/channels/ops/messages?limit=1&limit=2",
		"/api/channels/ops/messages?after=1",
		"/api/channels/Bad_Name/messages",
		"/api/channels/~not%20base64/messages",
	} {
		if code, _ := chatGetJSON(t, h, "GET", target); code != 400 {
			t.Errorf("%s: %d, want 400", target, code)
		}
	}
	if code, _ := chatGetJSON(t, h, "GET", "/api/channels/nobody/messages"); code != 404 {
		t.Fatalf("an unknown channel: %d", code)
	}
	if code, _ := chatGetJSON(t, h, "DELETE", "/api/channels/ops/messages"); code != 405 {
		t.Fatalf("DELETE: %d", code)
	}
}

func TestWithoutAChatReaderTheHandlersAre503(t *testing.T) {
	h := chatMux(NewService(newFakeStore(), newFakeBus(), DefaultConfig()))
	for _, target := range []string{"/api/channels", "/api/channels/ops/messages"} {
		if code, _ := chatGetJSON(t, h, "GET", target); code != 503 {
			t.Errorf("%s: %d, want 503", target, code)
		}
	}
}
