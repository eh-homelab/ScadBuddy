package main

import (
	"testing"
)

// What a session's transcript says of it (#11881, internal/fleet/facts.go).

func (f *filesAPI) facts() []any {
	f.t.Helper()
	got := f.page("/touches", cookie(f.cookie))
	expect(f.t, got.status, 200)
	expect(f.t, got.body["pending_chunks"], float64(0))
	return []any{got.body["claude_session"], got.body["cost_usd"]}
}

func TestATranscriptSaysWhereItsSessionIsAndWhatItCost(t *testing.T) {
	f := newFilesAPI(t)
	of := func(kind, session, rest string) string {
		return `{"type":"` + kind + `","sessionId":"` + session + `",` + rest + "}\n"
	}
	upload := func(generation, offset int64, text string) int64 {
		t.Helper()
		expect(t, f.upload("transcript.jsonl", generation, offset, []byte(text), "").status, 200)
		return offset + int64(len(text))
	}
	at := upload(0, 0, `{"type":"user","message":{"role":"user","content":"the cost-state and the bridge-session"}}`+"\n")
	expect(t, f.facts(), []any{nil, nil})

	at = upload(0, at, of("bridge-session", f.session, `"bridgeSessionId":"cse_01Abc","other":"cse_03Other"`)+of("cost-state", f.session, `"totalCostUSD":1.25`))
	expect(t, f.facts(), []any{"session_01Abc", 1.25})

	// The last entry of each holds. One of another session, or with a value of another form, says nothing.
	at = upload(0, at, of("cost-state", f.session, `"totalCostUSD":2.5`)+of("cost-state", uuid(), `"totalCostUSD":9`)+
		of("cost-state", f.session, `"totalCostUSD":"9"`)+of("bridge-session", f.session, `"bridgeSessionId":"cse_../x"`)+
		of("bridge-session", uuid(), `"bridgeSessionId":"cse_02Other"`))
	expect(t, f.facts(), []any{"session_01Abc", 2.5})
	upload(0, at, `{"type":"last-prompt"}`+"\n")
	expect(t, f.facts(), []any{"session_01Abc", 2.5})

	// The chunks stored before the migration: a read reads them all, once and in order.
	f.sql(`DELETE FROM fleet_session_facts`)
	expect(t, f.facts(), []any{"session_01Abc", 2.5})
	expect(t, f.count(`SELECT count(*) FROM fleet_session_facts x JOIN fleet_session_files s USING (session_id)
		WHERE x.read_bytes = s.uploaded_bytes AND x.generation = s.generation`), 1)

	// A transcript written again is read again from its start.
	upload(1, 0, of("cost-state", f.session, `"totalCostUSD":0.5`))
	expect(t, f.facts(), []any{"session_01Abc", 0.5})
}
