package sbfleet

import (
	"context"
	"errors"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// AllChannels reads core's GET …/crud/fleet/channels.
func TestChatReaderChannels(t *testing.T) {
	r, f := newRegistry(t, 200, `{"channels":[{"name":"ops","members":["0a1b2c3d"],"last_seq":4,
		"last_sent_at":"2026-12-01T12:00:00Z"},{"name":"quiet","members":[],"last_seq":null,"last_sent_at":null}]}`)
	list, err := ChatReader(r).AllChannels(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got := f.last(t); got.Method != "GET" || got.Path != base+"/channels" || got.Auth != "Bearer tok" {
		t.Fatalf("core saw %+v", got)
	}
	if len(list) != 2 || list[0].LastSeq == nil || *list[0].LastSeq != 4 || list[0].LastSentAt == nil ||
		list[1].LastSeq != nil || list[1].LastSentAt != nil {
		t.Fatalf("read %+v", list)
	}
}

// ChannelMessages puts a reference in the path as "~" and its base64url, and sends before only
// when it is set.
func TestChatReaderMessages(t *testing.T) {
	r, f := newRegistry(t, 200, `{"messages":[{"seq":9,"from":"github","channel":"eh-homelab/scadbuddy#12",
		"text":"run failed","sent_at":"2026-12-01T12:00:00Z"}],"more":true}`)
	msgs, more, err := ChatReader(r).ChannelMessages(context.Background(), "eh-homelab/scadbuddy#12", 0, 50)
	if err != nil {
		t.Fatal(err)
	}
	got := f.last(t)
	if got.Path != base+"/channels/"+fleetchat.ChannelSegment("eh-homelab/scadbuddy#12")+"/messages" || got.Query != "limit=50" {
		t.Fatalf("core saw %+v", got)
	}
	if !more || len(msgs) != 1 || msgs[0].From != "github" || msgs[0].Seq != 9 {
		t.Fatalf("read %+v %v", msgs, more)
	}
	if _, _, err := ChatReader(r).ChannelMessages(context.Background(), "ops", 9, 20); err != nil {
		t.Fatal(err)
	}
	if got := f.last(t); got.Path != base+"/channels/ops/messages" || got.Query != "before=9&limit=20" {
		t.Fatalf("core saw %+v", got)
	}
}

func TestChatReaderUnknownChannel(t *testing.T) {
	r, _ := newRegistry(t, 404, problem(404, "unknown-channel"))
	if _, _, err := ChatReader(r).ChannelMessages(context.Background(), "ops", 0, 50); !errors.Is(err, fleetchat.ErrUnknownChannel) {
		t.Fatalf("got %v", err)
	}
}
