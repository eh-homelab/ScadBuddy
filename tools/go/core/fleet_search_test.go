package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// Keyword search over the fleet's transcripts (#8632, internal/fleet/search.go).

func said(kind, at, text string) string {
	b, _ := json.Marshal(map[string]any{"type": kind, "uuid": uuid(), "timestamp": at,
		"message": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}}})
	return string(b) + "\n"
}

func (f *filesAPI) index() fleet.Indexed {
	f.t.Helper()
	got, err := (&fleet.SearchIndex{Pool: f.pool, Blobs: f.blobs}).Run(context.Background())
	if err != nil {
		f.t.Fatal(err)
	}
	return got
}

func (f *filesAPI) find(query string, with func(*http.Request)) answer {
	f.t.Helper()
	return f.do("GET", filesBase+"/transcripts/search?"+query, "", with)
}

// snippets are the found texts of q for alice.
func (f *filesAPI) snippets(q string) []string {
	f.t.Helper()
	got := f.find("q="+url.QueryEscape(q), cookie(f.cookie))
	expect(f.t, got.status, 200)
	out := []string{}
	for _, m := range got.body["matches"].([]any) {
		out = append(out, m.(map[string]any)["snippet"].(string))
	}
	return out
}

func TestASearchFindsWhatATranscriptSays(t *testing.T) {
	f := newFilesAPI(t)
	one := said("user", "2026-12-01T10:00:00Z", "why does fleetd answer 409 store_object_mismatch in files.go?") +
		said("assistant", "2026-12-01T10:01:00Z", "The store object is there, a mismatch of files, 100% sure.")
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(one), "").status, 200)
	expect(t, f.find("q=fleetd", cookie(f.cookie)).body["waiting_chunks"], 1.0)
	got := f.index()
	expect(t, got.Chunks, int64(1))
	expect(t, got.Texts, int64(2))
	expect(t, f.index().Chunks, int64(0))

	// A term matches as it was typed, in any letter case, from a word's start; the newest is first.
	expect(t, len(f.snippets("STORE_OBJECT_MIS")), 1)
	expect(t, len(f.snippets("files.go 409")), 1)
	expect(t, len(f.snippets("store mismatch")), 2)
	expect(t, len(f.snippets(`"store object"`)), 1)
	expect(t, len(f.snippets("100%")), 1)
	expect(t, len(f.snippets("absent")), 0)
	expect(t, len(f.snippets("object_mismatch")), 1)
	expect(t, len(f.snippets("files,go")), 0)
	for _, odd := range []string{"files'go", `files\go`, "a:*", "x & !y", `"unclosed files`} {
		expect(t, f.find("q="+url.QueryEscape(odd), cookie(f.cookie)).status, 200)
	}
	expect(t, strings.HasPrefix(f.snippets("files")[0], "The store object"), true)

	page := f.find("q=files&limit=1", cookie(f.cookie))
	m := page.body["matches"].([]any)[0].(map[string]any)
	expect(t, m["session_id"], f.session)
	expect(t, m["kind"], "assistant")
	expect(t, page.body["waiting_chunks"], 0.0)
	rest := f.find("q=files&limit=1&after="+page.body["next"].(string), cookie(f.cookie))
	expect(t, rest.body["matches"].([]any)[0].(map[string]any)["kind"], "person")
	expect(t, rest.body["next"], nil)
	expect(t, len(f.find("q=files&kind=person", cookie(f.cookie)).body["matches"].([]any)), 1)
	expect(t, len(f.find("q=files&since=2026-12-01T10:00:30Z", cookie(f.cookie)).body["matches"].([]any)), 1)
	// The cursor reads the line back.
	back := f.page("/events?limit=1&before="+m["cursor"].(string), cookie(f.cookie))
	expect(t, back.body["events"].([]any)[0].(map[string]any)["uuid"], m["uuid"])

	for _, bad := range []string{"q=", "q=%C3%A9", "q=x&kind=no", "q=x&after=no", "q=x&since=no", "q=" + strings.Repeat("x", 201)} {
		expect(t, f.find(bad, cookie(f.cookie)).status, 422)
	}
}

// Only the sessions' person searches them, and a service that person granted.
func TestASearchIsForTheSessionsReaders(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", "needle")), "").status, 200)
	f.index()
	expect(t, len(f.snippets("needle")), 1)
	bobby := signIn(f.api, "user:https://idp#bobby")
	expect(t, len(f.find("q=needle", cookie(bobby)).body["matches"].([]any)), 0)
	expect(t, f.find("q=needle", bearer(f.fleetToken)).status, 403)

	// The assistant names who asks, and finds only the sessions of a person who let that one: not
	// another principal, whatever its tier, nor with the service's own grant.
	as := func(who string) answer { return f.find("q=needle&on_behalf_of="+url.QueryEscape(who), bearer(f.token)) }
	expect(t, f.do("PUT", filesBase+"/transcript-grants/agent", "", cookie(f.cookie)).status, 200)
	expect(t, f.find("q=needle", bearer(f.token)).status, 422)
	for _, shared := range []string{"browser", "anonymous:1", "anonymous"} {
		expect(t, as(shared).status, 422)
		expect(t, f.do("PUT", filesBase+"/search-readers", object("reader", shared), cookie(f.cookie)).status, 422)
	}
	expect(t, as("token:one").status, 403)
	expect(t, f.do("PUT", filesBase+"/search-readers", object("reader", "token:one"), bearer(f.token)).status, 403)
	expect(t, f.do("PUT", filesBase+"/search-readers", object("reader", "token:one"), cookie(f.cookie)).status, 200)
	expect(t, len(as("token:one").body["matches"].([]any)), 1)
	expect(t, as("token:two").status, 403)
	expect(t, f.do("PUT", filesBase+"/search-readers", object("reader", "token:two"),
		cookie(bobby)).status, 200)
	expect(t, len(as("token:two").body["matches"].([]any)), 0)
	expect(t, f.do("GET", filesBase+"/search-readers", "", cookie(f.cookie)).body["readers"], []any{"token:one"})
	expect(t, f.do("PUT", filesBase+"/search-readers", object("reader", "token:one", "allowed", false), cookie(f.cookie)).status, 200)
	expect(t, as("token:one").status, 403)
}

// A text with a NUL is not searchable: a NUL can hide a credential from the redaction.
func TestANulHidesNoCredential(t *testing.T) {
	token := "ghp_" + strings.Repeat("a", 36)
	for _, text := range []string{"key\x00" + token, token[:8] + "\x00" + token[8:], token + "\x00key"} {
		b, _ := json.Marshal(map[string]any{"type": "user", "message": map[string]any{"content": text}})
		expect(t, len(fleet.TextsOf(b)), 0)
	}
}

// A credential that a terminal sequence or an invisible character splits is not searchable, and the
// words beside it are.
func TestASplitCredentialIsNotSearchable(t *testing.T) {
	token := "ghp_" + strings.Repeat("aB3", 12)
	for _, split := range []string{"\x1b[0m", "\x1b[31;1m", "\u200b", "\x07", "\r"} {
		for _, at := range []int{0, 2, 12, 34, len(token)} {
			b, _ := json.Marshal(map[string]any{"type": "user", "message": map[string]any{
				"content": "before \x1b[32m" + token[:at] + split + token[at:] + "\x1b[0m after"}})
			got := fleet.TextsOf(b)
			expect(t, len(got), 1)
			if body := got[0].Body; strings.Contains(body, "aB3") || !strings.HasPrefix(body, "before ") || !strings.HasSuffix(body, " after") {
				t.Errorf("%q at %d reads %q", split, at, body)
			}
		}
	}
}

// Of the texts an older version of the index made, only a chunk with one that can hold a split credential
// is read again: the rest of its file stays searchable, and is not written again.
func TestTheSearchIndexRenewsOnlyWhatCanHoldASplitCredential(t *testing.T) {
	f := newFilesAPI(t)
	token := "ghp_" + strings.Repeat("aB3", 12)
	offset := int64(0)
	for _, text := range []string{"first words", "key " + token[:9] + "\x1b[0m" + token[9:] + " beside", "\x1b[32mgreen\x1b[0m words",
		"long " + strings.Repeat("filler ", 5000), "half " + token + "\x1b[0mrest apart", "last words"} {
		body := []byte(said("user", "2026-12-01T10:00:00Z", text))
		expect(t, f.upload("transcript.jsonl", 0, offset, body, "").status, 200)
		offset += int64(len(body))
	}
	expect(t, f.index().Chunks, int64(6))
	// As version 0 left them.
	const split = "key ghp_aB3aB\x1b[0m3aB3aB3aB3aB3aB3aB3aB3aB3aB3 beside"
	f.sql(`UPDATE fleet_transcript_texts SET body = $1 WHERE body LIKE 'key %'`, split)
	f.sql(`UPDATE fleet_transcript_texts SET body = E'\x1b[32m' || body WHERE body LIKE 'green%'`)
	// Version 0 redacted the part before the escape alone.
	f.sql(`UPDATE fleet_transcript_texts SET body = E'half [redacted]\x1b[0mrest apart' WHERE body LIKE 'half %'`)
	f.sql(`UPDATE fleet_transcript_text_chunks SET version = 0`)
	left := func() string {
		return f.text(`SELECT string_agg(id::text, ' ' ORDER BY id) FROM fleet_transcript_texts
			WHERE body IN ('first words', E'\x1b[32mgreen words', 'last words')`)
	}
	before := left()
	expect(t, len(strings.Fields(before)), 3)

	slot := "renew_" + strings.ReplaceAll(f.session, "-", "_")
	f.sql(`SELECT pg_create_physical_replication_slot($1, true)`, slot)
	drop := sync.OnceFunc(func() { f.sql(`SELECT pg_drop_replication_slot($1)`, slot) })
	t.Cleanup(drop)
	f.sql(`SELECT pg_logical_emit_message(false, 'test', 'some WAL')`)
	_, err := (&fleet.SearchIndex{Pool: f.pool, Blobs: f.blobs, KeptWAL: 1}).Run(context.Background())
	expect(t, err, nil)
	expect(t, f.count(`SELECT count(*) FROM fleet_transcript_text_chunks WHERE version = 0`), 6)
	// A text that waits for renew shows none of it.
	expect(t, f.snippets("beside"), []string{fleet.Redacted})
	expect(t, f.snippets("green"), []string{"\x1b[32mgreen words"})
	drop()

	expect(t, f.index(), fleet.Indexed{Chunks: 3, Texts: 3})
	expect(t, left(), before)
	expect(t, f.snippets("beside"), []string{"key " + fleet.Redacted + " beside"})
	expect(t, f.count(`SELECT count(*) FROM fleet_transcript_texts`), 6)
	expect(t, f.count(`SELECT count(*) FROM fleet_transcript_text_chunks WHERE version = 0`), 0)
	expect(t, f.index(), fleet.Indexed{})
}

// The fixture transcript holds sample credentials: none is searchable.
func TestTheSearchIndexKeepsNoCredential(t *testing.T) {
	raw, err := os.ReadFile(fixtureTranscript)
	if err != nil {
		t.Fatal(err)
	}
	var all strings.Builder
	for _, line := range strings.SplitAfter(string(raw), "\n") {
		for _, x := range fleet.TextsOf([]byte(line)) {
			all.WriteString(x.Body)
		}
	}
	if strings.Contains(all.String(), "sk-ant-") || strings.Contains(all.String(), "hunter2") {
		t.Fatalf("a credential is searchable: %s", all.String())
	}
	expect(t, strings.Contains(all.String(), "[redacted]"), true)
}

// A long result keeps its end, where an error is.
func TestALongResultIsFoundByItsEnd(t *testing.T) {
	b, _ := json.Marshal(map[string]any{"type": "user", "message": map[string]any{"content": []any{
		map[string]any{"type": "tool_result", "content": "start " + strings.Repeat("é ", 20000) + "exit code 7"}}}})
	got := fleet.TextsOf(b)
	expect(t, len(got), 1)
	expect(t, strings.HasPrefix(got[0].Body, "start ") && strings.HasSuffix(got[0].Body, "exit code 7"), true)
	expect(t, len(got[0].Body) < 9<<10, true)
}

// A rewritten transcript's old texts, and those of a deleted session, are found no more at once,
// and the next run deletes them. A chunk the store lost waits, and holds no other one back.
func TestTheSearchIndexFollowsTheTranscripts(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", "older words")), "").status, 200)
	f.index()
	expect(t, f.upload("transcript.jsonl", 1, 0, []byte(said("user", "2026-12-01T10:00:00Z", "newer words")), "").status, 200)
	expect(t, len(f.snippets("older")), 0)
	expect(t, f.index().Chunks, int64(1))
	expect(t, len(f.snippets("newer")), 1)
	expect(t, f.count(`SELECT count(*) FROM fleet_transcript_texts`), 1)

	expect(t, f.upload(subagentPath, 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", "lost")), "").status, 200)
	f.sql(`UPDATE store_blobs SET backend_id = backend_id || '-lost' WHERE key LIKE '%subagents%'`)
	counts := func() []any {
		got := f.find("q=newer", cookie(f.cookie)).body
		return []any{got["waiting_chunks"], got["failed_chunks"]}
	}
	expect(t, counts(), []any{1.0, 0.0})
	expect(t, f.index().Failed, int64(1))
	expect(t, f.index().Failed, int64(0))
	expect(t, counts(), []any{0.0, 1.0})

	f.sql(`DELETE FROM fleet_session_files`)
	expect(t, len(f.snippets("newer")), 0)
	f.index()
	expect(t, f.count(`SELECT count(*) FROM fleet_transcript_texts`), 0)
	expect(t, f.count(`SELECT count(*) FROM fleet_transcript_text_chunks`), 0)
}

// A text with no word is left out, and a chunk Postgres refuses waits alone.
func TestOneBadChunkHoldsNoOtherBack(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", "日本 …")+
		said("user", "2026-12-01T10:00:00Z", "a good line")), "").status, 200)
	expect(t, f.upload(subagentPath, 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", "refused")), "").status, 200)
	f.sql(`ALTER TABLE fleet_transcript_texts ADD CHECK (body <> 'refused')`)
	got := f.index()
	expect(t, got.Chunks, int64(1))
	expect(t, got.Texts, int64(1))
	expect(t, got.Failed, int64(1))
	expect(t, len(f.snippets("good line")), 1)
}

// attrLines is logLines that keeps each record's attributes after its message.
type attrLines struct{ *logLines }

func (l attrLines) Handle(ctx context.Context, r slog.Record) error {
	line := r.Message
	r.Attrs(func(a slog.Attr) bool {
		line += " " + a.String()
		return true
	})
	r.Message = line
	return l.logLines.Handle(ctx, r)
}

// While a standby's slot keeps too much WAL, a run stops after its first batch, and logs once which slot it is,
// so an operator can drop one that nothing reads any more (#11908).
func TestTheSearchIndexWaitsForAStandbyThatIsBehind(t *testing.T) {
	f := newFilesAPI(t)
	offset := int64(0)
	say := func(times int) {
		for range times {
			body := []byte(said("user", "2026-12-01T10:00:00Z", "a line"))
			expect(t, f.upload("transcript.jsonl", 0, offset, body, "").status, 200)
			offset += int64(len(body))
		}
	}
	// One chunk waits for renew, and the others for the index.
	say(1)
	expect(t, f.index().Chunks, int64(1))
	f.sql(`UPDATE fleet_transcript_text_chunks SET version = 0`)
	say(40)
	slot := "behind_" + strings.ReplaceAll(f.session, "-", "_")
	f.sql(`SELECT pg_create_physical_replication_slot($1, true)`, slot)
	t.Cleanup(func() { f.sql(`SELECT pg_drop_replication_slot($1)`, slot) })
	f.sql(`SELECT pg_logical_emit_message(false, 'test', 'some WAL')`)

	logs := &logLines{}
	old := slog.Default()
	t.Cleanup(func() { slog.SetDefault(old) })
	slog.SetDefault(slog.New(attrLines{logs}))
	got, err := (&fleet.SearchIndex{Pool: f.pool, Blobs: f.blobs, KeptWAL: 1}).Run(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got, fleet.Indexed{Chunks: 32, Texts: 32, More: true})
	expect(t, strings.Count(strings.Join(logs.snapshot(), "\n"), "slot="+slot+" active=false kept_bytes="), 1)
	expect(t, f.index(), fleet.Indexed{Chunks: 8, Texts: 8})
}

// twoOld uploads two old transcripts of the session, which has ended.
func (f *filesAPI) twoOld() {
	f.t.Helper()
	f.setting(fleet.AgeSetting, 30)
	for path, text := range map[string]string{subagentPath: "subagent words", "transcript.jsonl": "main words"} {
		expect(f.t, f.upload(path, 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", text)), "").status, 200)
	}
	f.sql(`UPDATE fleet_session_hosts SET live = false, last_seen = now() - interval '40 days'`)
	f.sql(`UPDATE store_blobs SET created_at = now() - interval '40 days'`)
	f.sql(`UPDATE fleet_session_files SET updated_at = now() - interval '40 days'`)
}

// stoppedSweep deletes one blob of the session, which then turns live.
func (f *filesAPI) stoppedSweep() {
	f.t.Helper()
	hooked := &hookedBlobs{Blobs: f.blobs, before: func(n int) {
		if n == 0 {
			f.sql(`UPDATE fleet_session_hosts SET live = true`)
		}
	}}
	got, err := (&fleet.Retention{Pool: f.pool, Blobs: hooked}).Sweep(context.Background())
	if err != nil {
		f.t.Fatal(err)
	}
	expect(f.t, got.Blobs, int64(1))
}

// A sweep that stops at a session that turns live has deleted some of its blobs: the search finds
// what they said no more, and the next run indexes what is left. The deleted chunk neither waits nor
// fails.
func TestTheSearchForgetsWhatASweepThatStoppedDeleted(t *testing.T) {
	f := newFilesAPI(t)
	f.twoOld()
	f.index()
	expect(t, len(f.snippets("words")), 2)
	f.stoppedSweep()
	expect(t, len(f.snippets("words")), 0)
	expect(t, f.index().Failed, int64(0))
	got := f.find("q=words", cookie(f.cookie)).body
	expect(t, []any{len(got["matches"].([]any)), got["waiting_chunks"], got["failed_chunks"]}, []any{1, 0.0, 0.0})
}

// A run that read a chunk before a sweep deleted its blob keeps none of its texts.
func TestAnIndexRunKeepsNothingASweepDeletedMeanwhile(t *testing.T) {
	f := newFilesAPI(t)
	f.twoOld()
	var reads atomic.Int64
	index := &fleet.SearchIndex{Pool: f.pool, Blobs: f.blobs, Heartbeat: func(context.Context, ...any) {
		if reads.Add(1) == 2 {
			f.stoppedSweep()
		}
	}}
	if _, err := index.Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	expect(t, len(f.snippets("words")), 1)
}

// Texts of a blob that is gone, however they came to stay, go with the next run.
func TestTheNextRunDropsTheTextsOfADeletedBlob(t *testing.T) {
	f := newFilesAPI(t)
	f.twoOld()
	f.index()
	f.sql(`DELETE FROM store_blobs WHERE key LIKE '%subagents%'`)
	expect(t, len(f.snippets("words")), 2)
	f.index()
	expect(t, f.snippets("words"), []string{"main words"})
	expect(t, f.count(`SELECT count(*) FROM fleet_transcript_texts`), 1)
}

// A word that many texts hold is answered the newest first, page by page.
func TestASearchForACommonWordIsTheNewestFirst(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", "first")), "").status, 200)
	f.index()
	f.sql(`INSERT INTO fleet_transcript_texts (file_id, generation, line_end, at, kind, body, words)
		SELECT t.file_id, t.generation, n, t.at + n * interval '1 second', 'person', 'common ' || n, array_to_tsvector(ARRAY['common'])
		FROM fleet_transcript_texts t, generate_series(1, 5001) n`)
	got := f.find("q=common&limit=2", cookie(f.cookie)).body
	page := func() (out []any) {
		for _, m := range got["matches"].([]any) {
			out = append(out, m.(map[string]any)["snippet"])
		}
		return out
	}
	expect(t, page(), []any{"common 5001", "common 5000"})
	got = f.find("q=common&limit=2&after="+url.QueryEscape(got["next"].(string)), cookie(f.cookie)).body
	expect(t, page(), []any{"common 4999", "common 4998"})
}

// A search that Postgres stops at its time limit says that it was too broad.
func TestASearchPastItsTimeIsTooBroad(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, len(f.snippets("words")), 0)
	ctx := context.Background()
	tx, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `LOCK TABLE fleet_transcript_texts IN ACCESS EXCLUSIVE MODE`); err != nil {
		t.Fatal(err)
	}
	done := make(chan answer, 1)
	go func() { done <- f.find("q=words", cookie(f.cookie)) }()
	// The time limit's own cancel has the same code as this one.
	for stopped := false; !stopped; time.Sleep(5 * time.Millisecond) {
		if err := f.pool.QueryRow(ctx, `SELECT coalesce(bool_or(pg_cancel_backend(pid)), false) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%fleet_transcript_texts%'`).
			Scan(&stopped); err != nil {
			t.Fatal(err)
		}
	}
	got := <-done
	expect(t, []any{got.status, got.body["reason"]}, []any{422, "search-too-broad"})
}

// The index heartbeats at each chunk it read, so a slow store outlives no heartbeat timeout.
func TestTheSearchIndexHeartbeatsEachChunk(t *testing.T) {
	f := newFilesAPI(t)
	for _, path := range []string{subagentPath, "transcript.jsonl"} {
		expect(t, f.upload(path, 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", "words")), "").status, 200)
	}
	var beats atomic.Int64
	index := &fleet.SearchIndex{Pool: f.pool, Blobs: f.blobs, Heartbeat: func(context.Context, ...any) { beats.Add(1) }}
	if _, err := index.Run(context.Background()); err != nil {
		t.Fatal(err)
	}
	expect(t, beats.Load(), int64(2))
}

// A statement that takes long, here one that waits for a lock, stops no heartbeat.
func TestTheSearchIndexHeartbeatsWhileItWrites(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", "words")), "").status, 200)
	ctx := context.Background()
	tx, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `LOCK TABLE fleet_transcript_texts IN SHARE MODE`); err != nil {
		t.Fatal(err)
	}
	beats := make(chan struct{})
	index := &fleet.SearchIndex{Pool: f.pool, Blobs: f.blobs, BeatEvery: time.Millisecond,
		Heartbeat: func(context.Context, ...any) {
			select {
			case beats <- struct{}{}:
			default:
			}
		}}
	done := make(chan error, 1)
	go func() {
		_, err := index.Run(ctx)
		done <- err
	}()
	for waits := false; !waits; time.Sleep(5 * time.Millisecond) {
		if err := f.pool.QueryRow(ctx, `SELECT count(*) > 0 FROM pg_stat_activity WHERE datname = current_database()
			AND wait_event_type = 'Lock' AND query LIKE '%fleet_transcript_texts%'`).Scan(&waits); err != nil {
			t.Fatal(err)
		}
	}
	for range 3 {
		select {
		case <-beats:
		case <-time.After(10 * time.Second):
			t.Fatal("no heartbeat while the run waits in Postgres")
		}
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	expect(t, len(f.snippets("words")), 1)
}
