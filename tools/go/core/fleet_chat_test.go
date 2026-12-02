package main

import (
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
	"time"
)

// The person-level reads of fleet chat (#9465, internal/fleet/chat.go): every channel, and a
// channel's messages paged back by seq, as the Fleet page shows them.

func TestEveryChannelNamesItsMembersAndNewestMessage(t *testing.T) {
	a := newFleet(t)
	ann, bob := a.agent(), a.agent()
	a.fleet("PUT", "/channels/quiet/members/"+ann, "", 200)
	a.fleet("PUT", "/channels/ops/members/"+ann, "", 200)
	a.fleet("PUT", "/channels/ops/members/"+bob, "", 200)
	a.fleet("PUT", "/channels/~"+segment("eh-homelab/scadbuddy#1")+"/members/"+bob, "", 200)
	a.send(ann, "ops", "first")
	ref := a.send(bob, "eh-homelab/scadbuddy#1", "on the issue")
	last := a.send(ann, "ops", "second")
	expect(t, a.send(ann, handle(bob), "a dm").status, 200)

	got := a.fleet("GET", "/channels", "", 200).body["channels"].([]any)
	var names []string
	for _, c := range got {
		names = append(names, c.(map[string]any)["name"].(string))
	}
	// The newest message first; a channel with none last.
	expect(t, names, []string{"ops", "eh-homelab/scadbuddy#1", "quiet"})
	ops := got[0].(map[string]any)
	expect(t, ops["last_seq"], last.body["seq"])
	if _, err := time.Parse(time.RFC3339Nano, ops["last_sent_at"].(string)); err != nil {
		t.Fatal(err)
	}
	expect(t, len(ops["members"].([]any)), 2)
	expect(t, got[1].(map[string]any)["last_seq"], ref.body["seq"])
	quiet := got[2].(map[string]any)
	expect(t, quiet["last_seq"], nil)
	expect(t, quiet["last_sent_at"], nil)
	expect(t, quiet["members"], []any{handle(ann)})

	// No read moves a cursor or touches an agent.
	expect(t, a.count(`SELECT count(*) FROM fleet_agents WHERE cursor <> 0`), 0)
}

func TestAChannelsMessagesPageBackNewestFirst(t *testing.T) {
	a := newFleet(t)
	ann, bob := a.agent(), a.agent()
	a.fleet("PUT", "/channels/ops/members/"+ann, "", 200)
	a.fleet("PUT", "/channels/ops/members/"+bob, "", 200)
	var want []float64
	for i := range 5 {
		from := ann
		if i%2 == 1 {
			from = bob
		}
		want = append([]float64{a.send(from, "ops", fmt.Sprintf("m%d", i)).body["seq"].(float64)}, want...)
	}
	// Another channel's post and a DM are not this channel's.
	a.fleet("PUT", "/channels/other/members/"+ann, "", 200)
	a.send(ann, "other", "elsewhere")
	a.send(ann, handle(bob), "a dm")

	page := func(query string) ([]map[string]any, bool) {
		t.Helper()
		out := a.fleet("GET", "/channels/ops/messages"+query, "", 200)
		var msgs []map[string]any
		for _, m := range out.body["messages"].([]any) {
			msgs = append(msgs, m.(map[string]any))
		}
		return msgs, out.body["more"].(bool)
	}
	all, more := page("")
	expect(t, more, false)
	expect(t, seqs(all), want)
	expect(t, all[0]["from"], handle(ann))
	expect(t, all[0]["text"], "m4")
	expect(t, all[0]["channel"], "ops")
	expect(t, all[1]["from"], handle(bob))

	first, more := page("?limit=2")
	expect(t, more, true)
	expect(t, seqs(first), want[:2])
	next, more := page(fmt.Sprintf("?limit=2&before=%d", int64(want[1])))
	expect(t, more, true)
	expect(t, seqs(next), want[2:4])
	end, more := page(fmt.Sprintf("?limit=2&before=%d", int64(want[3])))
	expect(t, more, false)
	expect(t, seqs(end), want[4:])
	none, more := page(fmt.Sprintf("?before=%d", int64(want[4])))
	expect(t, more, false)
	expect(t, len(none), 0)

	for _, q := range []string{"?before=0", "?before=-1", "?before=x", "?before=99999999999999999999", "?limit=-1"} {
		a.fleet("GET", "/channels/ops/messages"+q, "", 422)
	}
	expect(t, a.fleet("GET", "/channels/nobody/messages", "", 404).body["reason"], "unknown-channel")
	a.fleet("GET", "/channels/Bad_Name/messages", "", 422)
	expect(t, a.count(`SELECT count(*) FROM fleet_agents WHERE cursor <> 0`), 0)
}

func TestAChannelReadNamesAVirtualSenderAndTakesAReference(t *testing.T) {
	a := newFleet(t)
	ann := a.agent()
	ch := "eh-homelab/scadbuddy/runs/7"
	a.fleet("PUT", "/channels/~"+segment(ch)+"/members/"+ann, "", 200)
	a.sql(`INSERT INTO fleet_messages (from_sender, channel, text) VALUES ('github', $1, 'run failed')`, ch)
	got := a.fleet("GET", "/channels/~"+segment(ch)+"/messages", "", 200).body["messages"].([]any)
	expect(t, len(got), 1)
	expect(t, got[0].(map[string]any)["from"], "github")
}

func TestAChannelPageHoldsAtMostFourMiBOfText(t *testing.T) {
	a := newFleet(t)
	ann := a.agent()
	a.fleet("PUT", "/channels/ops/members/"+ann, "", 200)
	big := strings.Repeat("x", 3<<20)
	a.send(ann, "ops", big)
	a.send(ann, "ops", big)
	out := a.fleet("GET", "/channels/ops/messages", "", 200)
	expect(t, len(out.body["messages"].([]any)), 1)
	expect(t, out.body["more"], true)
}

// segment is a channel's "~" path segment (fleetchat.ChannelSegment).
func segment(channel string) string { return base64.RawURLEncoding.EncodeToString([]byte(channel)) }
