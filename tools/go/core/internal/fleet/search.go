package fleet

// Keyword search over the fleet's transcripts (#8632). SearchIndex reads each stored transcript
// chunk once and keeps its texts (TextsOf), redacted, in fleet_transcript_texts, with their
// distinct words in a tsvector a GIN index covers. A search takes the candidates by their words
// and keeps those whose text holds each term as it was typed, so `files.go` or
// `store_object_mismatch` finds that text and not its words apart.
//
// The index is derived: with the rows of both tables deleted it is built again from the chunks.
// It is one Temporal activity (SearchIndexActivity) in the workflow SearchIndexWorkflow, which a
// Temporal Schedule core keeps (EnsureSearchIndexSchedule) starts every SearchIndexEvery. The
// newest chunks go first, so a new line is found before an old backlog is done.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/credshape"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/temporalx"
)

const (
	// SearchIndexActivity is the indexing's activity.
	SearchIndexActivity = "fleet.index_transcripts"
	// SearchIndexWorkflow is the workflow that the Schedule starts.
	SearchIndexWorkflow = "FleetTranscriptIndex"
	// SearchIndexEvery is the Schedule's interval.
	SearchIndexEvery = time.Minute
	// searchIndexBudget is how long one run indexes before it stops with what it did.
	searchIndexBudget = 8 * time.Minute
	// searchIndexTimeout bounds a run: 2 attempts of 10 minutes and their backoff are under it.
	searchIndexTimeout = 25 * time.Minute
	// searchIndexBeat is well under the activity's HeartbeatTimeout.
	searchIndexBeat = 30 * time.Second
	// searchIndexBatch is how many chunks one transaction records, and searchIndexReads how many
	// of them are read from the store at once.
	searchIndexBatch = 32
	searchIndexReads = 4
	// searchKeptWAL is the most WAL a replication slot may keep while a run works through the backlog.
	// Postgres keeps it on the data volume until the standby has it, so a backlog the standby cannot
	// follow fills that volume (#11894).
	searchKeptWAL = 512 << 20
	// searchRetryAfter is how long a chunk that could not be read waits.
	searchRetryAfter = time.Hour

	// resultTextMax and inputTextMax cap a tool's result and a call's input in the index: a cut
	// text keeps its start and its end, where an error is.
	resultTextMax = 8 << 10
	inputTextMax  = 8 << 10
	// wordMax is the most characters of a word the index keeps; a longer one is found by its start.
	wordMax = 64

	searchTableMigration = "20261225T2055Z_fleet_transcript_text_version"
	// searchTextVersion is how TextsOf reads a chunk. 1 finds a credential that a character that does not
	// show splits (#11811); renew looks for one in the texts of version 0. A new value needs a migration that
	// makes a partial index like fleet_transcript_text_chunks_renew_idx for the versions below it, or renew
	// reads the whole table.
	searchTextVersion = 1
	// renewBudget is how long one run renews, and renewBatch how many chunks one transaction looks through:
	// the redaction reads about half a megabyte a second (measured 2026-12-26 on a text of 1.8 kB).
	renewBudget = 30 * time.Second
	renewBatch  = 16
	// cutMark stands where ends cut a text.
	cutMark        = "\n[…]\n"
	queryMax       = 200
	termsMax       = 10
	matchesDefault = 20
	matchesMax     = 100
	// snippetMax is about how many bytes of a text a match answers.
	snippetMax = 400
	// commonWords is how many texts may hold a search's words before it reads them by time.
	commonWords = 5000
	// searchTimeout bounds a search in Postgres.
	searchTimeout = "10s"
)

var searchReady atomic.Bool

// searchTableReady is SweptTableReady for searchTableMigration.
func searchTableReady(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (bool, error) {
	return migrated(ctx, q, &searchReady, searchTableMigration)
}

// Text is one searchable text of a transcript line, redacted and cut.
type Text struct {
	Kind, Tool, UUID, Body string
	At                     time.Time
}

// TextsOf reads the searchable texts of one transcript line: those of ParseLine's events, with
// a tool call's whole input and a tool result's end beside its start.
func TextsOf(raw []byte) []Text {
	var l line
	if json.Unmarshal(raw, &l) != nil || l.Type == "user" && l.IsMeta {
		return nil
	}
	_, at := lineTime(l.Timestamp)
	var out []Text
	add := func(kind, tool, body string, max int) {
		// A text with a NUL is left out: Postgres refuses the NUL, and such text is often a process's
		// environment. Terminal sequences and characters that do not show are taken out: a credential
		// can stand around one, so RedactBroken gets the places.
		if strings.Contains(body, "\x00") {
			return
		}
		body = credshape.RedactBroken(plain(strings.ToValidUTF8(body, "\uFFFD")))
		if body = ends(body, max); strings.TrimSpace(body) != "" {
			out = append(out, Text{Kind: kind, Tool: strings.ReplaceAll(tool, "\x00", ""), UUID: strings.ReplaceAll(l.UUID, "\x00", ""), Body: body, At: at})
		}
	}
	if l.Type == "attachment" && l.Attachment.Type == "queued_command" {
		add("person", "", l.Attachment.Prompt, messageMax)
	}
	if l.Type != "user" && l.Type != "assistant" {
		return out
	}
	said := "person"
	if l.Type == "assistant" {
		said = "assistant"
	}
	var text string
	if json.Unmarshal(l.Message.Content, &text) == nil {
		add(said, "", text, messageMax)
		return out
	}
	var blocks []block
	if json.Unmarshal(l.Message.Content, &blocks) != nil {
		return out
	}
	for _, b := range blocks {
		switch b.Type {
		case "text":
			add(said, "", b.Text, messageMax)
		case "tool_use":
			var input any
			_ = json.Unmarshal(b.Input, &input)
			add("tool_call", b.Name, strings.Join(append([]string{b.Name}, leaves(input, "")...), "\n"), inputTextMax)
		case "tool_result":
			add("tool_result", "", resultText(b.Content), resultTextMax)
		}
	}
	return out
}

// leaves are the values of a call's input as `name: value`, by name, so that Redact sees a
// secret's name beside it.
func leaves(v any, name string) []string {
	var out []string
	switch v := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			out = append(out, leaves(v[k], k)...)
		}
	case []any:
		for _, item := range v {
			out = append(out, leaves(item, name)...)
		}
	case string:
		out = append(out, name+": "+v)
	}
	return out
}

// ends is text, or its start and its end when it is longer than max bytes.
func ends(text string, max int) string {
	if len(text) <= max {
		return text
	}
	head, tail := max/2, len(text)-max/2
	for head > 0 && !utf8.RuneStart(text[head]) {
		head--
	}
	for tail < len(text) && !utf8.RuneStart(text[tail]) {
		tail++
	}
	return text[:head] + cutMark + text[tail:]
}

var wordPattern = regexp.MustCompile(`[a-z0-9]+`)

// wordsOf are the distinct words of text: its lower-case runs of ASCII letters and digits, each
// at most wordMax long, and each two of them that one character other than a space joins
// (pairOf: `files.go`, `store_object`).
func wordsOf(text string) []string {
	text = strings.ToLower(text)
	at := wordPattern.FindAllStringIndex(text, -1)
	words := make([]string, 0, 2*len(at))
	for i, w := range at {
		words = append(words, text[w[0]:min(w[1], w[0]+wordMax)])
		if i > 0 {
			if pair := pairOf(text, at[i-1], w); pair != "" {
				words = append(words, pair)
			}
		}
	}
	slices.Sort(words)
	return slices.Compact(words)
}

// pairOf is the two words at a and b of text with the ASCII character that joins them, or "" when
// more than one character, or a space, is between them, or one of them is longer than wordMax.
func pairOf(text string, a, b []int) string {
	if b[0]-a[1] != 1 || text[a[1]] <= ' ' || text[a[1]] > '~' || a[1]-a[0] > wordMax || b[1]-b[0] > wordMax {
		return ""
	}
	return text[a[0]:b[1]]
}

// SearchIndex keeps the search's tables.
type SearchIndex struct {
	Pool  *pgxpool.Pool
	Blobs *blobstore.Blobs
	// Budget is how long one run indexes; 0 is searchIndexBudget.
	Budget time.Duration
	// Heartbeat is called after each chunk is read, and every BeatEvery while a run writes or deletes;
	// nil records none.
	Heartbeat func(context.Context, ...any)
	// BeatEvery is the time between those calls; 0 is searchIndexBeat.
	BeatEvery time.Duration
	// KeptWAL is the most bytes of WAL a replication slot may keep for a run to go on after its first
	// batch; 0 is searchKeptWAL.
	KeptWAL int64
}

// Indexed is what one run did. More says that chunks wait for the next run.
type Indexed struct {
	Chunks int64 `json:"chunks"`
	Texts  int64 `json:"texts"`
	Failed int64 `json:"failed"`
	More   bool  `json:"more"`
}

// blobThere is the condition that chunk c's blob is still stored: the retention can delete some of a
// session's blobs and keep its files' rows (deleteSession).
const blobThere = `EXISTS (SELECT 1 FROM store_blobs b WHERE b.key = c.blob_key)`

// chunkWaits is the condition that chunk c of the current generation of file f waits for the index.
const chunkWaits = blobThere + ` AND NOT EXISTS (SELECT 1 FROM fleet_transcript_text_chunks i WHERE i.file_id = c.file_id
		AND i.generation = c.generation AND i.byte_offset = c.byte_offset
		AND (i.indexed_at IS NOT NULL OR i.retry_at > now()))`

type waitingChunk struct {
	file, generation, offset int64
	key                      string
	created                  time.Time
	texts                    []indexedText
	err                      error
}

type indexedText struct {
	Text
	end int64
}

// Run drops the texts of files and generations that are gone, and of files with an indexed chunk whose
// blob is gone, renews what an older searchTextVersion read, then indexes the chunks that wait, the newest first, until none is left, the budget
// ends, or a standby is behind (standbyBehind) after the first batch: a new line is still found then.
func (s *SearchIndex) Run(ctx context.Context) (Indexed, error) {
	var out Indexed
	ready, err := searchTableReady(ctx, s.Pool)
	if err != nil || !ready {
		return out, err
	}
	defer s.beating(ctx)()
	if _, err := s.Pool.Exec(ctx, `WITH gone AS (DELETE FROM fleet_transcript_text_chunks i
			WHERE NOT EXISTS (SELECT 1 FROM fleet_session_files f WHERE f.id = i.file_id AND f.generation = i.generation)
			RETURNING file_id, generation)
		DELETE FROM fleet_transcript_texts t USING (SELECT DISTINCT file_id, generation FROM gone) g
		WHERE t.file_id = g.file_id AND t.generation = g.generation`); err != nil {
		return out, err
	}
	// Texts do not name their chunk, so the file's all go, and its chunks that are left are indexed
	// again. This also takes back what a run wrote while a sweep deleted the blob it had read.
	if _, err := s.Pool.Exec(ctx, `WITH lost AS (SELECT DISTINCT c.file_id, c.generation
			FROM fleet_transcript_text_chunks i JOIN fleet_session_file_chunks c
				ON c.file_id = i.file_id AND c.generation = i.generation AND c.byte_offset = i.byte_offset
			WHERE NOT `+blobThere+`),
		read AS (DELETE FROM fleet_transcript_text_chunks i USING lost
			WHERE i.file_id = lost.file_id AND i.generation = lost.generation)
		DELETE FROM fleet_transcript_texts t USING lost
		WHERE t.file_id = lost.file_id AND t.generation = lost.generation`); err != nil {
		return out, err
	}
	// The slot that held back the renewal or the backlog, logged once for the run.
	behind, err := s.renew(ctx)
	defer func() {
		if behind != nil {
			slog.WarnContext(ctx, "a replication slot keeps much WAL: the backlog of the fleet's transcript index waits",
				"slot", behind.name, "active", behind.active, "kept_bytes", behind.kept)
		}
	}()
	if err != nil {
		return out, err
	}
	budget := s.Budget
	if budget == 0 {
		budget = searchIndexBudget
	}
	for end := time.Now().Add(budget); ; {
		todo, err := s.waiting(ctx)
		if err != nil || len(todo) == 0 {
			return out, err
		}
		if !time.Now().Before(end) {
			out.More = true
			return out, nil
		}
		if out.Chunks+out.Failed > 0 {
			slot, err := s.standbyBehind(ctx)
			if err != nil {
				return out, err
			}
			if slot != nil {
				behind, out.More = slot, true
				return out, nil
			}
		}
		turns := make(chan struct{}, searchIndexReads)
		var reads sync.WaitGroup
		for i := range todo {
			reads.Add(1)
			go func() {
				defer reads.Done()
				turns <- struct{}{}
				defer func() { <-turns }()
				todo[i].err = s.read(ctx, &todo[i])
				if s.Heartbeat != nil {
					s.Heartbeat(ctx, out.Chunks)
				}
			}()
		}
		reads.Wait()
		if err := ctx.Err(); err != nil {
			return out, err
		}
		texts, failed, err := s.record(ctx, todo)
		var pg *pgconn.PgError
		if errors.As(err, &pg) && (strings.HasPrefix(pg.Code, "22") || strings.HasPrefix(pg.Code, "23") || strings.HasPrefix(pg.Code, "54")) {
			// Postgres refuses the data of one of them: each alone, so that one holds no other back.
			texts, failed, err = s.recordEach(ctx, todo)
		}
		if err != nil {
			return out, err
		}
		out.Chunks, out.Texts, out.Failed = out.Chunks+int64(len(todo))-failed, out.Texts+texts, out.Failed+failed
		if failed == int64(len(todo)) {
			// The store is most likely away: the next run goes on.
			out.More = true
			return out, nil
		}
	}
}

// renew looks through the chunks that an older searchTextVersion read, for renewBudget or until a standby is
// behind, whose slot it answers. A chunk with a text that can hold a credential that version missed
// (maySplit) loses its texts and waits for the index again; the others stay as they are.
func (s *SearchIndex) renew(ctx context.Context) (*keptSlot, error) {
	for end := time.Now().Add(renewBudget); time.Now().Before(end); {
		var file, generation int64
		var offsets []int64
		// The version is in the text: a plan for any version cannot use fleet_transcript_text_chunks_renew_idx.
		err := s.Pool.QueryRow(ctx, fmt.Sprintf(`WITH one AS (SELECT file_id, generation FROM fleet_transcript_text_chunks
				WHERE version < %[1]d AND indexed_at IS NOT NULL LIMIT 1)
			SELECT file_id, generation, array_agg(byte_offset ORDER BY byte_offset) FROM (
				SELECT i.file_id, i.generation, i.byte_offset FROM fleet_transcript_text_chunks i JOIN one USING (file_id, generation)
				WHERE i.version < %[1]d AND i.indexed_at IS NOT NULL ORDER BY i.byte_offset LIMIT $1) i
			GROUP BY file_id, generation`, searchTextVersion), renewBatch).Scan(&file, &generation, &offsets)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if behind, err := s.standbyBehind(ctx); err != nil || behind != nil {
			return behind, err
		}
		if err := s.renewChunks(ctx, file, generation, offsets); err != nil {
			return nil, err
		}
	}
	return nil, nil
}

// renewChunks is renew of chunks of one file, whose offsets ascend. A text's line_end is after its chunk's
// offset and at most the next one's.
func (s *SearchIndex) renewChunks(ctx context.Context, file, generation int64, offsets []int64) error {
	return pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		ends, err := queryAll(ctx, tx, pgx.RowTo[int64], `SELECT COALESCE((SELECT min(c.byte_offset) FROM fleet_session_file_chunks c
				WHERE c.file_id = $1 AND c.generation = $2 AND c.byte_offset > o), 9223372036854775807)
			FROM unnest($3::bigint[]) WITH ORDINALITY u (o, n) ORDER BY n`, file, generation, offsets)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT line_end, body FROM fleet_transcript_texts
			WHERE file_id = $1 AND generation = $2 AND line_end > $3 AND line_end <= $4`, file, generation, offsets[0], ends[len(ends)-1])
		if err != nil {
			return err
		}
		again := map[int]bool{}
		var at int64
		var body string
		if _, err := pgx.ForEachRow(rows, []any{&at, &body}, func() error {
			// The last chunk that starts before the line's end.
			i, _ := slices.BinarySearch(offsets, at)
			if i--; at <= ends[i] && !again[i] && maySplit(body) {
				again[i] = true
			}
			return nil
		}); err != nil {
			return err
		}
		for i := range again {
			if _, err := tx.Exec(ctx, `WITH chunk AS (DELETE FROM fleet_transcript_text_chunks
					WHERE file_id = $1 AND generation = $2 AND byte_offset = $3)
				DELETE FROM fleet_transcript_texts WHERE file_id = $1 AND generation = $2 AND line_end > $3 AND line_end <= $4`,
				file, generation, offsets[i], ends[i]); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE fleet_transcript_text_chunks SET version = $4
			WHERE file_id = $1 AND generation = $2 AND byte_offset = ANY($3)`, file, generation, offsets, searchTextVersion)
		return err
	})
}

// maySplit is whether a text of version 0, which kept the characters that do not show, holds a credential
// that one splits, or can hold a part of one: beside Redacted, which can stand for the part before such a
// character alone, or beside the cut, which can have taken that character away.
func maySplit(body string) bool {
	if strings.Contains(body, credshape.Redacted) || strings.Contains(body, cutMark) {
		return true
	}
	text, breaks := plain(body)
	return len(breaks) > 0 && credshape.RedactBroken(text, breaks) != text
}

// keptSlot is a replication slot with how many bytes of WAL it keeps.
type keptSlot struct {
	name   string
	active bool
	kept   int64
}

// standbyBehind is the replication slot that keeps the most WAL of those that keep more than KeptWAL, or nil.
// A slot with no consumer counts too: a standby that is away has one, and its WAL fills the volume alike.
// When no standby comes back for it, Run's log names the slot to drop.
func (s *SearchIndex) standbyBehind(ctx context.Context) (*keptSlot, error) {
	most := s.KeptWAL
	if most == 0 {
		most = searchKeptWAL
	}
	var slot keptSlot
	err := s.Pool.QueryRow(ctx, `SELECT slot_name, active, kept FROM pg_replication_slots,
			LATERAL (SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint AS kept) k
		WHERE kept > $1 ORDER BY kept DESC LIMIT 1`, most).Scan(&slot.name, &slot.active, &slot.kept)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &slot, nil
}

// beating calls Heartbeat every BeatEvery until the function it answers is called: one statement on a
// large backlog can outlast the heartbeat timeout. The activity's StartToCloseTimeout ends a run that
// hangs.
func (s *SearchIndex) beating(ctx context.Context) (stop func()) {
	if s.Heartbeat == nil {
		return func() {}
	}
	every := s.BeatEvery
	if every == 0 {
		every = searchIndexBeat
	}
	done, ended := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(ended)
		tick := time.NewTicker(every)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-tick.C:
				s.Heartbeat(ctx)
			}
		}
	}()
	return func() {
		close(done)
		<-ended
	}
}

// forgetTexts deletes a session's texts and the record of what is indexed, so the next run indexes
// again what is still there.
func forgetTexts(ctx context.Context, pool *pgxpool.Pool, session string) error {
	ready, err := searchTableReady(ctx, pool)
	if err != nil || !ready {
		return err
	}
	_, err = pool.Exec(ctx, `WITH files AS (SELECT id FROM fleet_session_files WHERE session_id = $1::uuid),
		read AS (DELETE FROM fleet_transcript_text_chunks WHERE file_id IN (SELECT id FROM files))
		DELETE FROM fleet_transcript_texts WHERE file_id IN (SELECT id FROM files)`, session)
	return err
}

func (s *SearchIndex) waiting(ctx context.Context) ([]waitingChunk, error) {
	rows, err := s.Pool.Query(ctx, `SELECT c.file_id, c.generation, c.byte_offset, c.blob_key, c.created_at
		FROM fleet_session_file_chunks c
		JOIN fleet_session_files f ON f.id = c.file_id AND f.generation = c.generation
		WHERE f.kind = 'transcript' AND `+chunkWaits+`
		ORDER BY c.created_at DESC, c.file_id, c.byte_offset LIMIT $1`, searchIndexBatch)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (waitingChunk, error) {
		var c waitingChunk
		return c, row.Scan(&c.file, &c.generation, &c.offset, &c.key, &c.created)
	})
}

func (s *SearchIndex) read(ctx context.Context, c *waitingChunk) error {
	body, _, err := s.Blobs.OpenKey(ctx, c.key)
	if err != nil {
		return err
	}
	defer body.Close()
	end := c.offset
	return eachLine(body, func(line []byte) {
		end += int64(len(line))
		for _, t := range TextsOf(line) {
			if len(wordsOf(t.Body)) == 0 {
				continue // no word finds it
			}
			if t.At.IsZero() {
				t.At = c.created
			}
			c.texts = append(c.texts, indexedText{t, end})
		}
	})
}

// record writes the chunks' texts and marks them indexed, in one transaction. A chunk another run
// indexed meanwhile, or whose blob a sweep deleted since it was read, adds nothing. It answers how many texts it wrote and how many chunks failed.
func (s *SearchIndex) record(ctx context.Context, chunks []waitingChunk) (int64, int64, error) {
	var texts, failed int64
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		texts, failed = 0, 0
		for _, c := range chunks {
			if c.err != nil {
				failed++
				slog.WarnContext(ctx, "a fleet transcript chunk could not be indexed for search; it is tried again later",
					"error", c.err.Error())
				if _, err := tx.Exec(ctx, `INSERT INTO fleet_transcript_text_chunks (file_id, generation, byte_offset, retry_at, version)
					VALUES ($1, $2, $3, now() + $4::interval, $5) ON CONFLICT (file_id, generation, byte_offset)
					DO UPDATE SET retry_at = EXCLUDED.retry_at, version = EXCLUDED.version WHERE fleet_transcript_text_chunks.indexed_at IS NULL`,
					c.file, c.generation, c.offset, searchRetryAfter.String(), searchTextVersion); err != nil {
					return err
				}
				continue
			}
			tag, err := tx.Exec(ctx, `INSERT INTO fleet_transcript_text_chunks AS i (file_id, generation, byte_offset, indexed_at, version)
				SELECT c.file_id, c.generation, c.byte_offset, now(), $4 FROM fleet_session_file_chunks c
				WHERE c.file_id = $1 AND c.generation = $2 AND c.byte_offset = $3 AND `+blobThere+`
				ON CONFLICT (file_id, generation, byte_offset)
				DO UPDATE SET indexed_at = now(), retry_at = NULL, version = EXCLUDED.version WHERE i.indexed_at IS NULL`,
				c.file, c.generation, c.offset, searchTextVersion)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 || len(c.texts) == 0 {
				continue
			}
			batch := &pgx.Batch{}
			for _, t := range c.texts {
				batch.Queue(`INSERT INTO fleet_transcript_texts (file_id, generation, line_end, uuid, at, kind, tool, body, words)
					VALUES ($1, $2, $3, NULLIF($4, ''), $5, $6, NULLIF($7, ''), $8, array_to_tsvector($9::text[]))`,
					c.file, c.generation, t.end, t.UUID, t.At, t.Kind, t.Tool, t.Body, wordsOf(t.Body))
			}
			if err := tx.SendBatch(ctx, batch).Close(); err != nil {
				return err
			}
			texts += int64(len(c.texts))
		}
		return nil
	})
	return texts, failed, err
}

// recordEach is record of each chunk alone; one Postgres refuses is recorded as failed.
func (s *SearchIndex) recordEach(ctx context.Context, chunks []waitingChunk) (texts, failed int64, err error) {
	for _, c := range chunks {
		n, bad, err := s.record(ctx, []waitingChunk{c})
		var pg *pgconn.PgError
		if errors.As(err, &pg) {
			c.err = err
			n, bad, err = s.record(ctx, []waitingChunk{c})
		}
		if err != nil {
			return texts, failed, err
		}
		texts, failed = texts+n, failed+bad
	}
	return texts, failed, nil
}

// Activity is Run as the Temporal activity SearchIndexActivity.
func (s *SearchIndex) Activity(ctx context.Context) (Indexed, error) {
	run := *s
	run.Heartbeat = func(ctx context.Context, details ...any) { activity.RecordHeartbeat(ctx, details...) }
	got, err := run.Run(ctx)
	if got.Chunks > 0 || got.Failed > 0 {
		slog.InfoContext(ctx, "fleet transcript chunks indexed for search", "chunks", got.Chunks, "texts", got.Texts,
			"failed", got.Failed, "more", got.More)
	}
	return got, err
}

// SearchIndexRun is the workflow SearchIndexWorkflow: the indexing's one activity.
func SearchIndexRun(ctx workflow.Context) (Indexed, error) {
	ctx = workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: 10 * time.Minute,
		HeartbeatTimeout:    3 * time.Minute,
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:    30 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    2 * time.Minute,
			MaximumAttempts:    2,
		},
	})
	var got Indexed
	err := workflow.ExecuteActivity(ctx, SearchIndexActivity).Get(ctx, &got)
	return got, err
}

// SearchIndexScheduleID is the Schedule's id for queue: one per queue, so a test's queue never
// moves another's.
func SearchIndexScheduleID(queue string) string { return "scadbuddy-fleet-transcript-index-" + queue }

// EnsureSearchIndexSchedule makes the Schedule, or brings an existing one to this build's spec
// and action. An operator's pause stays.
func EnsureSearchIndexSchedule(ctx context.Context, c client.Client, queue string) error {
	id := SearchIndexScheduleID(queue)
	return temporalx.EnsureSchedule(ctx, c, id,
		client.ScheduleSpec{Intervals: []client.ScheduleIntervalSpec{{Every: SearchIndexEvery}}},
		&client.ScheduleWorkflowAction{ID: id, Workflow: SearchIndexWorkflow, TaskQueue: queue,
			WorkflowExecutionTimeout: searchIndexTimeout},
		client.SchedulePolicies{Overlap: enumspb.SCHEDULE_OVERLAP_POLICY_SKIP, CatchupWindow: SearchIndexEvery})
}

// KeepSearchIndexSchedule calls EnsureSearchIndexSchedule until it succeeds or ctx ends, each try
// bounded by wait and wait apart.
func KeepSearchIndexSchedule(ctx context.Context, c client.Client, queue string, wait time.Duration) {
	temporalx.KeepSchedule(ctx, "fleet transcript index", SearchIndexScheduleID(queue), wait, func(ctx context.Context) error {
		return EnsureSearchIndexSchedule(ctx, c, queue)
	})
}

// RegisterSearchIndex registers the workflow and its activity on w.
func RegisterSearchIndex(w WorkerRegistry, s *SearchIndex) {
	w.RegisterWorkflowWithOptions(SearchIndexRun, workflow.RegisterOptions{Name: SearchIndexWorkflow})
	w.RegisterActivityWithOptions(s.Activity, activity.RegisterOptions{Name: SearchIndexActivity})
}

// match is one text a search found.
type match struct {
	SessionID string  `json:"session_id"`
	Name      *string `json:"name"`
	Hostname  *string `json:"hostname"`
	Cwd       *string `json:"cwd"`
	Path      string  `json:"path"`
	UUID      *string `json:"uuid"`
	// Cursor is the position after the line, for the events route's `before`.
	Cursor  string    `json:"cursor"`
	At      crud.Time `json:"at"`
	Kind    string    `json:"kind"`
	Tool    *string   `json:"tool"`
	Snippet string    `json:"snippet"`
}

var (
	// oneWord is a term that is one whole word of the index (wordMax).
	oneWord       = regexp.MustCompile(`^[A-Za-z0-9]{1,64}$`)
	termPattern   = regexp.MustCompile(`"([^"]*)"|(\S+)`)
	afterPattern  = regexp.MustCompile(`^([0-9]{1,17})\.([0-9]{1,18})$`)
	searchedKinds = []string{"person", "assistant", "tool_call", "tool_result"}
)

// termsOf are the search's terms: its words, and its "quoted phrases" whole.
func termsOf(q string) []string {
	var out []string
	for _, m := range termPattern.FindAllStringSubmatch(q, -1) {
		if t := strings.TrimSpace(m[1] + m[2]); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func badQuery(name, msg string) error {
	return httpx.Invalid(httpx.Issue{Loc: []string{"query", name}, Msg: msg})
}

// wordsQuery is the terms' words, and their joined pairs, as a tsquery that every match fulfils.
// A term's last word is taken as a start, and so is one the index cut.
func wordsQuery(terms []string) string {
	var out []string
	lexeme := func(w string, start bool) {
		q := "'" + strings.NewReplacer(`'`, `''`, `\`, `\\`).Replace(w) + "'"
		if start {
			q += ":*"
		}
		out = append(out, q)
	}
	for _, t := range terms {
		t = strings.ToLower(t)
		at := wordPattern.FindAllStringIndex(t, -1)
		for i, w := range at {
			last, long := i == len(at)-1, w[1]-w[0] >= wordMax
			lexeme(t[w[0]:min(w[1], w[0]+wordMax)], last || long)
			// A last word near wordMax may go on past it in the text, where no pair is kept.
			if i > 0 && !(last && w[1]-w[0] > wordMax/2) {
				if pair := pairOf(t, at[i-1], w); pair != "" {
					lexeme(pair, last)
				}
			}
		}
	}
	return strings.Join(out, " & ")
}

var likeEscape = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// search is GET /api/v1/fleet/transcripts/search: the texts that hold every term of `q`, in any
// letter case, the newest first, of the sessions the caller may search (searchable). `session_id`,
// `machine_id`, `kind`, `since` and `until` narrow it; `after` is an answer's `next`.
// `waiting_chunks` is how many chunks of those sessions the index has yet to read, and
// `failed_chunks` how many it could not read or keep; it tries those again.
func (f *Files) search(r *http.Request) (any, error) {
	ctx := r.Context()
	principals, err := f.searchable(r)
	if err != nil {
		return nil, err
	}
	q := r.URL.Query()
	text := strings.TrimSpace(q.Get("q"))
	terms := termsOf(text)
	switch {
	case len(terms) == 0:
		return nil, badQuery("q", "Input should hold a word to search for")
	case len(text) > queryMax || !utf8.ValidString(text) || strings.ContainsRune(text, 0):
		return nil, badQuery("q", fmt.Sprintf("Input should be text of at most %d bytes", queryMax))
	case len(terms) > termsMax:
		return nil, badQuery("q", fmt.Sprintf("Input should hold at most %d terms", termsMax))
	}
	words := wordsQuery(terms)
	if words == "" {
		return nil, badQuery("q", "Input should hold a letter a-z or a digit")
	}
	limit, err := intParam(r, "limit", matchesDefault, 1, matchesMax)
	if err != nil {
		return nil, err
	}
	patterns := []string{}
	for _, t := range terms {
		// The words alone decide a term that is one word: the body need not be read for it.
		if !oneWord.MatchString(t) {
			patterns = append(patterns, "%"+likeEscape.Replace(t)+"%")
		}
	}
	args := []any{principals, words, patterns}
	where := readable + ` AND t.words @@ $2::tsquery AND t.body ILIKE ALL($3::text[])`
	add := func(cond string, v ...any) {
		at := make([]any, len(v))
		for i := range v {
			args = append(args, v[i])
			at[i] = len(args)
		}
		where += fmt.Sprintf(" AND "+cond, at...)
	}
	params := crud.Params{"session_id": q.Get("session_id"), "machine_id": q.Get("machine_id")}
	if params["session_id"] != "" {
		session, err := params.UUID("session_id")
		if err != nil {
			return nil, err
		}
		add("f.session_id = $%d::uuid", session)
	}
	if params["machine_id"] != "" {
		machine, err := params.Match("machine_id", machinePattern)
		if err != nil {
			return nil, err
		}
		add("f.machine_id = $%d", machine)
	}
	if kind := q.Get("kind"); kind != "" {
		if !slices.Contains(searchedKinds, kind) {
			return nil, badQuery("kind", "Input should be one of "+strings.Join(searchedKinds, ", "))
		}
		add("t.kind = $%d", kind)
	}
	for name, cond := range map[string]string{"since": "t.at >= $%d", "until": "t.at < $%d"} {
		if v := q.Get(name); v != "" {
			at, ok := crud.ParseTime(v)
			if !ok {
				return nil, badQuery(name, "Input should be a datetime")
			}
			add(cond, at)
		}
	}
	if v := q.Get("after"); v != "" {
		m := afterPattern.FindStringSubmatch(v)
		if m == nil {
			return nil, badQuery("after", "Input should be the `next` of a search")
		}
		micros, _ := strconv.ParseInt(m[1], 10, 64)
		id, _ := strconv.ParseInt(m[2], 10, 64)
		add("(t.at, t.id) < ($%d::timestamptz, $%d::bigint)", time.UnixMicro(micros).UTC(), id)
	}
	ready, err := searchTableReady(ctx, f.Pool)
	if err != nil {
		return nil, err
	}
	if !ready {
		return nil, searchNotMigrated()
	}
	args = append(args, limit+1)
	matches := []match{}
	first := regexp.MustCompile(`(?i)` + regexp.QuoteMeta(terms[0]))
	var next *string
	last := ""
	var waiting, failed int64
	err = pgx.BeginTxFunc(ctx, f.Pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SET LOCAL statement_timeout = '`+searchTimeout+`'`); err != nil {
			return err
		}
		// The planner misjudges a common word: past commonWords candidates, the texts are read by
		// time until the page is full, not all of the word's.
		var common bool
		if err := tx.QueryRow(ctx, `SELECT count(*) > $2 FROM (SELECT 1 FROM fleet_transcript_texts
			WHERE words @@ $1::tsquery LIMIT $2 + 1) w`, words, commonWords).Scan(&common); err != nil {
			return err
		}
		if common {
			if _, err := tx.Exec(ctx, `SET LOCAL enable_bitmapscan = off`); err != nil {
				return err
			}
		}
		rows, err := tx.Query(ctx, fmt.Sprintf(`WITH hit AS MATERIALIZED (
				SELECT t.id, t.file_id, t.at, t.kind, t.tool, t.uuid, t.line_end, t.generation, t.body, f.session_id, f.machine_id, f.path
				FROM fleet_transcript_texts t
				JOIN fleet_session_files f ON f.id = t.file_id AND f.generation = t.generation
				WHERE %s ORDER BY t.at DESC, t.id DESC LIMIT $%d)
			SELECT hit.id, hit.at, hit.kind, hit.tool, hit.uuid, hit.line_end, hit.generation, hit.body,
				hit.session_id::text, hit.path, h.name, m.hostname, h.cwd, COALESCE((SELECT i.version
					FROM fleet_transcript_text_chunks i
					WHERE i.file_id = hit.file_id AND i.generation = hit.generation AND i.byte_offset < hit.line_end ORDER BY i.byte_offset DESC LIMIT 1), 0)
			FROM hit
			LEFT JOIN fleet_session_hosts h ON h.session_id = hit.session_id AND h.machine_id = hit.machine_id
			LEFT JOIN fleet_machines m ON m.id = hit.machine_id
			ORDER BY hit.at DESC, hit.id DESC`, where, len(args)), args...)
		if err != nil {
			return err
		}
		var (
			id, end, generation int64
			at                  time.Time
			body                string
			version             int
			x                   match
		)
		_, err = pgx.ForEachRow(rows, []any{&id, &at, &x.Kind, &x.Tool, &x.UUID, &end, &generation, &body,
			&x.SessionID, &x.Path, &x.Name, &x.Hostname, &x.Cwd, &version}, func() error {
			if int64(len(matches)) == limit {
				next = &last
				return nil
			}
			x.At, x.Cursor, x.Snippet = crud.Time(at), eventCursor(generation, end), excerpt(body, first)
			if version < searchTextVersion && maySplit(body) {
				// renew has not come to it yet.
				x.Snippet = credshape.Redacted
			}
			matches, last = append(matches, x), fmt.Sprintf("%d.%d", at.UnixMicro(), id)
			return nil
		})
		if err != nil {
			return err
		}
		return tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE i.file_id IS NULL), count(i.file_id)
			FROM fleet_session_file_chunks c
			JOIN fleet_session_files f ON f.id = c.file_id AND f.generation = c.generation
			LEFT JOIN fleet_transcript_text_chunks i
				ON i.file_id = c.file_id AND i.generation = c.generation AND i.byte_offset = c.byte_offset
			WHERE f.kind = 'transcript' AND `+readable+` AND i.indexed_at IS NULL AND `+blobThere, principals).Scan(&waiting, &failed)
	})
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "57014" && ctx.Err() == nil {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity,
			"the search took too long: add a rarer word, or narrow it by session, machine, kind or time", "search-too-broad")
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"matches": matches, "next": next, "waiting_chunks": waiting, "failed_chunks": failed}, nil
}

// readerPattern is an assistant principal that is one caller (agent's auth/principal.ts): a person
// signed in, an MCP token or an OIDC subject. `browser` and `anonymous:…` are whoever is not signed
// in, so no one can let them search and read.
var readerPattern = regexp.MustCompile(`^(?:user|token|oidc):[\x20-\x7e]{1,500}$`)

// searchable are the persons whose sessions the request may search. The assistant's request names
// its principal in `on_behalf_of` and searches the sessions of the persons who let that principal
// search and read them (fleet_search_readers), never those of everyone who granted the service. Any
// other caller searches what it may read (readers).
func (f *Files) searchable(r *http.Request) ([]string, error) {
	ctx := r.Context()
	c := auth.CallerOf(ctx)
	if c.Kind != auth.KindService || c.Service == nil || c.Service.Caller != AssistantCaller {
		return f.readers(ctx)
	}
	return f.letBy(r)
}

// letBy are the persons who let the principal that `on_behalf_of` names read their sessions: 422 with
// no principal of one caller, 403 not_granted when none did.
func (f *Files) letBy(r *http.Request) ([]string, error) {
	ctx := r.Context()
	reader := r.URL.Query().Get("on_behalf_of")
	if !readerPattern.MatchString(reader) {
		return nil, badQuery("on_behalf_of", "Input should be one caller's principal (user:, token: or oidc:)")
	}
	ready, err := searchTableReady(ctx, f.Pool)
	if err != nil {
		return nil, err
	}
	if !ready {
		return nil, searchNotMigrated()
	}
	rows, err := f.Pool.Query(ctx, `SELECT principal FROM fleet_search_readers WHERE reader = $1`, reader)
	if err != nil {
		return nil, err
	}
	principals, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err == nil && len(principals) == 0 {
		err = httpx.WithReason(http.StatusForbidden, "no person lets that assistant principal search and read their sessions", "not_granted")
	}
	return principals, err
}

func searchNotMigrated() error {
	return httpx.WithReason(http.StatusServiceUnavailable, "the search's tables are not there yet", "not-migrated")
}

// searchReaders are the assistant principals the person lets search and read their sessions: the texts, the
// files and the chat.
func (f *Files) searchReaders(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	rows, err := f.Pool.Query(r.Context(), `SELECT reader FROM fleet_search_readers WHERE principal = $1 ORDER BY reader`, principal)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	if list == nil {
		list = []string{}
	}
	return map[string]any{"readers": list}, nil
}

// setSearchReader lets {reader} search and read the person's sessions, or no longer (idempotent).
func (f *Files) setSearchReader(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "reader", "allowed")
	if err != nil {
		return nil, err
	}
	reader := b.Match("reader", 1, 512, readerPattern)
	allowed := b.Bool("allowed", true)
	if err := b.Err(); err != nil {
		return nil, err
	}
	change := `INSERT INTO fleet_search_readers (principal, reader) VALUES ($1, $2) ON CONFLICT DO NOTHING`
	if !allowed {
		change = `DELETE FROM fleet_search_readers WHERE principal = $1 AND reader = $2`
	}
	if _, err := f.Pool.Exec(r.Context(), change, principal, reader); err != nil {
		return nil, err
	}
	return map[string]any{"reader": reader, "allowed": allowed}, nil
}

// excerpt is the part of body around the first match of term.
func excerpt(body string, term *regexp.Regexp) string {
	at := 0
	if found := term.FindStringIndex(body); found != nil {
		at = found[0]
	}
	from := max(0, at-snippetMax/4)
	to := min(len(body), from+snippetMax)
	for from > 0 && !utf8.RuneStart(body[from]) {
		from--
	}
	for to < len(body) && !utf8.RuneStart(body[to]) {
		to++
	}
	out := body[from:to]
	if from > 0 {
		out = "…" + out
	}
	if to < len(body) {
		out += "…"
	}
	return out
}
