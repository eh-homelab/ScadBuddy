package main

import (
	"net/url"
	"strings"
	"testing"
)

// Fleet chat as the Fleet page and a session's page read it (#11663, #11664, internal/fleet/person_chat.go).

// chatAPI is a filesAPI whose session, named "label-print", has joined the fleet.
func chatAPI(t *testing.T) (*filesAPI, func(path string) answer) {
	t.Helper()
	f := newFilesAPI(t)
	expect(t, f.rotator("PUT", onMachine+f.session, sessionBody("name", "label-print")).status, 200)
	f.token = f.credential("fleet", "crud.fleet")
	f.fleet("POST", "/agents/"+f.session+"/touch", "", 200)
	return f, func(path string) answer {
		t.Helper()
		return f.do("GET", filesBase+path, "", cookie(f.cookie))
	}
}

func texts(got answer) string {
	var out []string
	for _, m := range got.body["messages"].([]any) {
		out = append(out, m.(map[string]any)["text"].(string))
	}
	return strings.Join(out, ", ")
}

func TestAPersonReadsTheChannelsWithNames(t *testing.T) {
	f, get := chatAPI(t)
	ended, unknown := uuid(), f.agent()
	expect(t, f.rotator("PUT", onMachine+ended, sessionBody("pid", 7, "name", "dns-cleanup")).status, 200)
	expect(t, f.rotator("PUT", onMachine+ended, endedBody).status, 200)
	f.fleet("POST", "/agents/"+ended+"/touch", "", 200)
	for _, id := range []string{f.session, ended, unknown} {
		f.fleet("PUT", "/channels/ops/members/"+id, "", 200)
	}
	f.fleet("PUT", "/channels/quiet/members/"+unknown, "", 200)
	f.send(f.session, "ops", "CI is red")
	f.send(ended, "ops", strings.Repeat("long ", 60))

	list := get("/chat/channels").body["channels"].([]any)
	expect(t, len(list), 2)
	ops, quiet := list[0].(map[string]any), list[1].(map[string]any)
	expect(t, ops["name"], "ops")
	expect(t, ops["members"], 3.0)
	expect(t, ops["running"], 1.0)
	expect(t, ops["posts"], nil)
	last := ops["last"].(map[string]any)
	expect(t, len(last["text"].(string)), 160)
	// The name of a session that ended is still there.
	from := last["from"].(map[string]any)
	expect(t, from["name"], "dns-cleanup")
	expect(t, from["handle"], handle(ended))
	expect(t, from["session_id"], ended)
	expect(t, quiet["last"], nil)

	members := get("/chat/members?channel=ops").body["members"].([]any)
	expect(t, len(members), 3)
	expect(t, members[0].(map[string]any)["name"], "label-print")
	expect(t, members[0].(map[string]any)["running"], true)
	expect(t, members[1].(map[string]any)["running"], false)

	expect(t, texts(get("/chat/messages?channel=ops&q=RED+ci")), "CI is red")
	expect(t, texts(get("/chat/messages?channel=ops&from="+f.session)), "CI is red")
	page := get("/chat/messages?channel=ops&limit=1")
	expect(t, page.body["more"], true)
	newest := page.body["messages"].([]any)[0].(map[string]any)
	expect(t, newest["to"], nil)
	expect(t, newest["channel"], "ops")

	expect(t, get("/chat/messages?channel=nowhere").status, 404)
	for _, bad := range []string{"", "?channel=Bad!", "?channel=ops&limit=0", "?channel=ops&before=0", "?channel=ops&from=x", "?channel=ops&q=%ff"} {
		expect(t, get("/chat/messages"+bad).status, 422)
	}
	expect(t, f.do("GET", filesBase+"/chat/channels", "", bearer(f.fleetToken)).status, 403)
}

func TestAPersonReadsWhatConcernsASession(t *testing.T) {
	f, get := chatAPI(t)
	ann, bob := f.agent(), f.agent()
	ref := "eh-homelab/scadbuddy#1"
	for _, id := range []string{f.session, ann, bob} {
		f.fleet("PUT", "/channels/ops/members/"+id, "", 200)
	}
	f.fleet("PUT", "/channels/other/members/"+ann, "", 200)
	f.fleet("PUT", "/channels/~"+segment(ref)+"/members/"+f.session, "", 200)
	f.send(ann, "ops", "nothing to do with it")
	f.send(f.session, "ops", "mine")
	f.send(ann, "other", "ask "+handle(f.session)+" about it")
	f.send(ann, "other", "not x"+handle(f.session))
	f.send(ann, handle(f.session), "to me")
	f.send(f.session, handle(bob), "from me")
	f.send(ann, handle(bob), "about "+handle(f.session)+", between us")
	f.send(f.session, ref, "on the issue")

	at := "/sessions/" + f.session
	expect(t, texts(get(at+"/chat")), "on the issue, from me, to me, ask "+handle(f.session)+" about it, mine")
	expect(t, texts(get(at+"/chat?direct=true")), "from me, to me")
	expect(t, texts(get(at+"/chat?q=issue")), "on the issue")
	dm := get(at + "/chat?direct=true").body["messages"].([]any)[0].(map[string]any)
	expect(t, dm["channel"], nil)
	expect(t, dm["to"].(map[string]any)["handle"], handle(bob))
	expect(t, dm["from"].(map[string]any)["name"], "label-print")

	chats := get(at + "/chats")
	expect(t, chats.body["direct"], 2.0)
	list := chats.body["channels"].([]any)
	expect(t, len(list), 2)
	expect(t, list[0].(map[string]any)["name"], ref)
	expect(t, list[1].(map[string]any)["name"], "ops")
	expect(t, list[1].(map[string]any)["posts"], 1.0)

	// Only its own person reads them, and no one reads a session that no machine reported.
	bobs := signIn(f.api, "user:https://idp.example#bob")
	for _, path := range []string{"/chat", "/chats"} {
		expect(t, f.do("GET", filesBase+at+path, "", cookie(bobs)).status, 404)
		expect(t, get("/sessions/"+ann+path).status, 404)
	}
	expect(t, get("/chat/messages?channel="+url.QueryEscape(ref)).status, 200)
}
