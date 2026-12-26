package fleet

// What a session's own transcript says of it (#11881, migration 20261226T0130Z_fleet_session_facts):
// where it is on claude.ai, from a `bridge-session` entry, which Claude Code writes while Remote
// Control is on, and what it cost, from a `cost-state` entry, which it writes as its process ends
// (where those entries and their fields were read: tools/go/core/README.md, "The session page's reads").
// The last entry of each holds, so the chunks are read in order, each once: after its commit
// (afterCommit), and by the touches read for the chunks no commit read, such as those stored before
// the migration.

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"regexp"
	"sync/atomic"

	"github.com/jackc/pgx/v5"
)

// factsMigration adds fleet_session_facts. Until the API has applied it, no fact is read or answered.
const factsMigration = "20261226T0130Z_fleet_session_facts"

var (
	factsReady atomic.Bool
	// claudeSessionPattern is a session's id on claude.ai, as Claude Code writes it (`cse_…`) and as
	// the page's address has it (`session_…`): both have the same end.
	claudeSessionPattern = regexp.MustCompile(`^(?:cse|session)_([A-Za-z0-9]{1,64})$`)
)

func factsTableReady(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (bool, error) {
	return migrated(ctx, q, &factsReady, factsMigration)
}

// facts are what a transcript says of its session; null for what it does not say.
type facts struct {
	ClaudeSession *string  `json:"claude_session"`
	CostUSD       *float64 `json:"cost_usd"`
}

// take reads one transcript line of the session into s. An entry that names another session (one a
// fork copied) says nothing of this one.
func (s *facts) take(session string, line []byte) {
	bridge := bytes.Contains(line, []byte(`"bridge-session"`))
	if !bridge && !bytes.Contains(line, []byte(`"cost-state"`)) {
		return
	}
	var e map[string]any
	if json.Unmarshal(line, &e) != nil {
		return
	}
	if of, ok := e["sessionId"].(string); ok && of != session {
		return
	}
	switch e["type"] {
	case "bridge-session":
		text, _ := e["bridgeSessionId"].(string)
		if m := claudeSessionPattern.FindStringSubmatch(text); m != nil {
			id := "session_" + m[1]
			s.ClaudeSession = &id
		}
	case "cost-state":
		if cost, ok := e["totalCostUSD"].(float64); ok && cost >= 0 && !math.IsInf(cost, 0) {
			s.CostUSD = &cost
		}
	}
}

// readFacts reads at most limit chunks of the session's transcript that were not read yet, in
// order, and answers how many remain. Two at once read the same chunks, and one of them records them.
func (f *Files) readFacts(ctx context.Context, session string, limit int) (int64, error) {
	if ready, err := factsTableReady(ctx, f.Pool); err != nil || !ready {
		return 0, err
	}
	const unread = `FROM fleet_session_files f
		JOIN fleet_session_file_chunks c ON c.file_id = f.id AND c.generation = f.generation
		JOIN fleet_session_owners o ON o.session_id = f.session_id
		LEFT JOIN fleet_session_facts x ON x.session_id = f.session_id
		WHERE f.session_id = $1 AND f.path = 'transcript.jsonl'
			AND c.byte_offset >= CASE WHEN x.generation = f.generation THEN x.read_bytes ELSE 0 END`
	type chunk struct {
		Generation, Offset, Size int64
		Key                      string
		WasGeneration, WasRead   int64
	}
	todo, err := queryAll(ctx, f.Pool, pgx.RowToStructByPos[chunk], `SELECT f.generation, c.byte_offset, c.size, c.blob_key,
		COALESCE(x.generation, 0), COALESCE(x.read_bytes, 0) `+unread+` ORDER BY c.byte_offset LIMIT $2`, session, limit)
	if err != nil {
		return 0, err
	}
	if len(todo) > 0 {
		var got facts
		for _, c := range todo {
			body, _, err := f.Blobs.OpenKey(ctx, c.Key)
			if err != nil {
				return 0, storeFailed(ctx, err)
			}
			err = eachLine(body, func(line []byte) { got.take(session, line) })
			body.Close()
			if err != nil {
				return 0, storeFailed(ctx, err)
			}
		}
		last := todo[len(todo)-1]
		if _, err := f.Pool.Exec(ctx, `INSERT INTO fleet_session_facts AS x (session_id, generation, read_bytes, claude_session, cost_usd)
			SELECT session_id, $2, $3, $4, $5 FROM fleet_session_owners WHERE session_id = $1
			ON CONFLICT (session_id) DO UPDATE SET generation = excluded.generation, read_bytes = excluded.read_bytes,
				claude_session = COALESCE(excluded.claude_session, x.claude_session), cost_usd = COALESCE(excluded.cost_usd, x.cost_usd)
			WHERE x.generation = $6 AND x.read_bytes = $7`, session, last.Generation, last.Offset+last.Size,
			got.ClaudeSession, got.CostUSD, last.WasGeneration, last.WasRead); err != nil {
			return 0, err
		}
	}
	var left int64
	err = f.Pool.QueryRow(ctx, `SELECT count(*) `+unread, session).Scan(&left)
	return left, err
}

// factsOf is what is known of the session, both null before the migration and until a chunk said so.
func (f *Files) factsOf(ctx context.Context, session string) (facts, error) {
	var out facts
	if ready, err := factsTableReady(ctx, f.Pool); err != nil || !ready {
		return out, err
	}
	err := f.Pool.QueryRow(ctx, `SELECT max(claude_session), max(cost_usd) FROM fleet_session_facts
		WHERE session_id = $1`, session).Scan(&out.ClaudeSession, &out.CostUSD)
	return out, err
}
