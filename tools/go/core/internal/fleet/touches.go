package fleet

// The touches index (#9414, migration 20261201T1602Z_fleet_session_touches): per session, the
// paths its tool calls named (fleet_session_touches) and the `owner/repo#N` it named
// (fleet_session_refs), counted once per transcript chunk (fleet_session_indexed_chunks, by
// blob key). A transcript chunk's commit counts it after the commit, off the request
// (afterCommit). The touches read counts what no commit counted (CatchUp): the chunks stored
// before the index, and any whose count failed. A transcript rewritten as a new generation is
// counted again from its first chunk.

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// catchUpChunks is the most uncounted chunks one touches read counts.
	catchUpChunks = 4
	// indexTimeout bounds a commit's count and its event, off the request.
	indexTimeout = 2 * time.Minute
)

type touchKey struct{ path, tool string }

type tally struct {
	count       int64
	first, last time.Time
}

func (t *tally) add(at time.Time) {
	t.count++
	if t.first.IsZero() || at.Before(t.first) {
		t.first = at
	}
	if at.After(t.last) {
		t.last = at
	}
}

// indexChunk counts one transcript chunk of the session, stored at key, whose transcript is
// source: once, whoever reaches it first.
func (f *Files) indexChunk(ctx context.Context, session, source, key string) error {
	body, _, err := f.Blobs.OpenKey(ctx, key)
	if err != nil {
		return err
	}
	touches := map[touchKey]*tally{}
	refs := map[Ref]*tally{}
	now := time.Now().UTC()
	when := func(t time.Time) time.Time {
		if t.IsZero() {
			return now
		}
		return t
	}
	err = eachLine(body, func(line []byte) {
		// A line that names no tool call and no reference is skipped before it is parsed.
		if !bytes.Contains(line, []byte(`"tool_use"`)) && !bytes.Contains(line, []byte("#")) &&
			!bytes.Contains(line, []byte("/pull/")) && !bytes.Contains(line, []byte("/issues/")) {
			return
		}
		p := ParseLine(line, "")
		for _, t := range p.Touches {
			// Postgres text holds no NUL: such a path is left out, so the chunk still counts.
			if strings.ContainsRune(t.Path, 0) || strings.ContainsRune(t.Tool, 0) {
				continue
			}
			k := touchKey{t.Path, t.Tool}
			if touches[k] == nil {
				touches[k] = &tally{}
			}
			touches[k].add(when(t.At))
		}
		for _, r := range p.Refs {
			k := Ref{Repo: r.Repo, Number: r.Number}
			if refs[k] == nil {
				refs[k] = &tally{}
			}
			refs[k].add(when(r.At))
		}
	})
	body.Close()
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `INSERT INTO fleet_session_indexed_chunks (blob_key, session_id) VALUES ($1, $2)
			ON CONFLICT DO NOTHING`, key, session)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		if len(touches) > 0 {
			var paths, tools []string
			var counts []int64
			var firsts, lasts []time.Time
			for k, t := range touches {
				paths, tools, counts = append(paths, k.path), append(tools, k.tool), append(counts, t.count)
				firsts, lasts = append(firsts, t.first), append(lasts, t.last)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO fleet_session_touches AS t
					(session_id, path, tool, count, first_at, last_at, sources)
				SELECT $1, u.path, u.tool, u.count, u.first_at, u.last_at, ARRAY[$7::text]
				FROM unnest($2::text[], $3::text[], $4::bigint[], $5::timestamptz[], $6::timestamptz[])
					AS u(path, tool, count, first_at, last_at)
				ON CONFLICT (session_id, path, tool) DO UPDATE SET
					count = t.count + EXCLUDED.count,
					first_at = LEAST(t.first_at, EXCLUDED.first_at),
					last_at = GREATEST(t.last_at, EXCLUDED.last_at),
					sources = CASE WHEN $7 = ANY(t.sources) THEN t.sources ELSE t.sources || $7::text END`,
				session, paths, tools, counts, firsts, lasts, source); err != nil {
				return err
			}
		}
		if len(refs) > 0 {
			var repos []string
			var numbers, counts []int64
			var firsts, lasts []time.Time
			for k, t := range refs {
				repos, numbers, counts = append(repos, k.Repo), append(numbers, k.Number), append(counts, t.count)
				firsts, lasts = append(firsts, t.first), append(lasts, t.last)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO fleet_session_refs AS r
					(session_id, repo, number, count, first_at, last_at)
				SELECT $1, u.repo, u.number, u.count, u.first_at, u.last_at
				FROM unnest($2::text[], $3::bigint[], $4::bigint[], $5::timestamptz[], $6::timestamptz[])
					AS u(repo, number, count, first_at, last_at)
				ON CONFLICT (session_id, repo, number) DO UPDATE SET
					count = r.count + EXCLUDED.count,
					first_at = LEAST(r.first_at, EXCLUDED.first_at),
					last_at = GREATEST(r.last_at, EXCLUDED.last_at)`,
				session, repos, numbers, counts, firsts, lasts); err != nil {
				return err
			}
		}
		return nil
	})
}

// CatchUp counts at most limit of the session's transcript chunks (of each transcript's
// current generation) that no count reached, in order, and answers how many remain. It is the
// backfill of chunks stored before the index: the touches read runs it.
func (f *Files) CatchUp(ctx context.Context, session string, limit int) (int64, error) {
	const uncounted = `FROM fleet_session_files f
		JOIN fleet_session_file_chunks c ON c.file_id = f.id AND c.generation = f.generation
		WHERE f.session_id = $1 AND f.kind = 'transcript'
			AND EXISTS (SELECT 1 FROM fleet_session_owners o WHERE o.session_id = f.session_id)
			AND NOT EXISTS (SELECT 1 FROM fleet_session_indexed_chunks i WHERE i.blob_key = c.blob_key)`
	rows, err := f.Pool.Query(ctx, `SELECT f.path, c.blob_key `+uncounted+` ORDER BY f.id, c.byte_offset LIMIT $2`,
		session, limit)
	if err != nil {
		return 0, err
	}
	type chunk struct{ path, key string }
	todo, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (chunk, error) {
		var c chunk
		return c, row.Scan(&c.path, &c.key)
	})
	if err != nil {
		return 0, err
	}
	for _, c := range todo {
		if err := f.indexChunk(ctx, session, c.path, c.key); err != nil {
			return 0, storeFailed(ctx, err)
		}
	}
	var left int64
	err = f.Pool.QueryRow(ctx, `SELECT count(*) `+uncounted, session).Scan(&left)
	return left, err
}

// afterCommit counts a new transcript chunk (key "" for a whole file, which has none) and
// tells the session's page, off the request: the commit has answered, and a failed count is
// left to CatchUp.
func (f *Files) afterCommit(ctx context.Context, session, path, key string, generation, uploaded int64) {
	go func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), indexTimeout)
		defer cancel()
		if key != "" {
			if err := f.indexChunk(ctx, session, path, key); err != nil {
				slog.WarnContext(ctx, "counting a fleet transcript chunk's touches failed; a touches read counts it",
					"err", err)
			}
			if path == "transcript.jsonl" {
				if _, err := f.readFacts(ctx, session, catchUpChunks); err != nil {
					slog.WarnContext(ctx, "reading a fleet transcript chunk's facts failed; a touches read reads it", "err", err)
				}
			}
		}
		f.announce(ctx, session, path, generation, uploaded)
	}()
}

// eachLine calls each for every whole line of r.
func eachLine(r io.Reader, each func(line []byte)) error {
	reader := bufio.NewReaderSize(r, lineBuffer)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 && line[len(line)-1] == '\n' {
			each(line)
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
	}
}
