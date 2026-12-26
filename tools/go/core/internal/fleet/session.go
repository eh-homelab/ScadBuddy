package fleet

// The session page's reads (#9414): a session's transcript as events, paged by a cursor that
// stays good as new chunks come; what the session touched and the references it named (the
// touches index, filled from each transcript chunk, touches.go); and an edited file's changes
// from the edit calls' input. The readers are files/content's (Files.readers): a session that is
// not the reader's person's is a 404. The texts are redacted (redact.go); the raw transcript is
// files/content's.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	eventsDefault = 100
	eventsMax     = 500
	// pageReadMax bounds the transcript bytes one events page reads: a page stops at the line
	// that passes it, with `more`.
	pageReadMax = 16 << 20
	// editsReadMax bounds the transcript bytes one edits read scans.
	editsReadMax = 64 << 20
	// editsMax is the most changes one edits read answers.
	editsMax = 200
	// touchesMax and refsMax are the most rows a touches read answers, the latest first.
	touchesMax = 2000
	refsMax    = 500
	// hostRotationsMax is the most rotations a touches read answers per host, the latest first.
	hostRotationsMax = 20
	// lineBuffer is the reader's buffer; a line is at most a chunk (blobstore.TranscriptChunkMax).
	lineBuffer = 64 << 10
	// readAhead is how many chunks lines fetches at once, and readAheadSize the largest chunk it
	// fetches before its turn. fleetd sends a live session's transcript in small chunks, and a
	// fetch of one is mostly the store's wait (#11472). A larger chunk is streamed at its turn,
	// so a page that ends early does not read it whole.
	readAhead     = blobstore.IdleConns
	readAheadSize = 256 << 10

	// SessionKind is the bus event of a session's new file bytes, on the topic
	// SessionTopicPrefix + the session id. It carries the path and where its upload stands,
	// never a byte.
	SessionKind        = "fleet.session_files"
	SessionTopicPrefix = "fleet:session:"
)

var cursorPattern = regexp.MustCompile(`^([0-9]{1,10}):([0-9]{1,16})$`)

func eventCursor(generation, offset int64) string { return fmt.Sprintf("%d:%d", generation, offset) }

// parseCursor reads `<generation>:<byte offset>`, the position after a line.
func parseCursor(param, s string) (int64, int64, error) {
	m := cursorPattern.FindStringSubmatch(s)
	if m == nil {
		return 0, 0, httpx.Invalid(httpx.Issue{Loc: []string{"query", param},
			Msg: "Input should be a cursor an events page gave"})
	}
	g, _ := strconv.ParseInt(m[1], 10, 64)
	o, _ := strconv.ParseInt(m[2], 10, 64)
	return g, o, nil
}

// lines calls each for every line of the file's current generation from byte from, with the
// offset after the line, until each answers false or the bytes end. A line split across the
// end of what core holds is not read. It fetches small chunks ahead (readAhead).
func (f *Files) lines(ctx context.Context, id, generation, from int64, each func(line []byte, end int64) bool) error {
	parts, err := f.parts(ctx, id, generation)
	if err != nil {
		return err
	}
	for len(parts) > 0 && parts[0].Offset+parts[0].Size <= from {
		parts = parts[1:]
	}
	if len(parts) == 0 {
		return nil
	}
	keys := make([]string, len(parts))
	for i, p := range parts {
		keys[i] = p.key
	}
	blobs, err := f.Blobs.Reader(ctx, keys)
	if err != nil {
		return storeFailed(ctx, err)
	}
	// Ends the fetches ahead that no line asked for.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	ahead := make([]chan fetched, len(parts))
	asked := 0
	for i, p := range parts {
		for ; asked < len(parts) && asked < i+readAhead; asked++ {
			if parts[asked].Size <= readAheadSize {
				ahead[asked] = fetch(ctx, blobs, parts[asked].key)
			}
		}
		var body io.ReadCloser
		if ahead[i] != nil {
			got := <-ahead[i]
			ahead[i] = nil
			body, err = io.NopCloser(bytes.NewReader(got.body)), got.err
		} else {
			body, err = blobs.Open(ctx, p.key)
		}
		if err != nil {
			return storeFailed(ctx, err)
		}
		pos := p.Offset
		if skip := from - p.Offset; skip > 0 {
			if _, err := io.CopyN(io.Discard, body, skip); err != nil {
				body.Close()
				return err
			}
			pos = from
		}
		reader := bufio.NewReaderSize(body, lineBuffer)
		goOn := true
		for goOn {
			line, err := reader.ReadBytes('\n')
			if len(line) > 0 && line[len(line)-1] == '\n' {
				pos += int64(len(line))
				goOn = each(line, pos)
			}
			if err != nil {
				if !errors.Is(err, io.EOF) {
					body.Close()
					return err
				}
				break
			}
		}
		body.Close()
		if !goOn {
			return nil
		}
	}
	return nil
}

// fetched is a chunk's bytes, or why they could not be read.
type fetched struct {
	body []byte
	err  error
}

// fetch reads the blob key whole in the background. The channel takes the answer without a
// reader, so a fetch nobody waits for ends too.
func fetch(ctx context.Context, blobs *blobstore.Reader, key string) chan fetched {
	out := make(chan fetched, 1)
	go func() {
		body, err := blobs.Open(ctx, key)
		if err != nil {
			out <- fetched{err: err}
			return
		}
		defer body.Close()
		b, err := io.ReadAll(body)
		out <- fetched{b, err}
	}()
	return out
}

// backPage is the events of the lines from byte from to byte to.
type backPage struct {
	events   []Event
	from, to int64
}

// backReadMin is how many bytes a read back starts with; it doubles until the page is full.
const backReadMin = 256 << 10

// eventsBefore is the last events of the lines that end by byte to, at least limit of them while there
// are, on a line's start. As a page read forward, it reads at most pageReadMax bytes, or past it one line.
func (f *Files) eventsBefore(ctx context.Context, id, generation, to int64, limit int) (backPage, error) {
	type parsed struct {
		start  int64
		events []Event
	}
	for window := int64(backReadMin); ; window *= 2 {
		from := max(0, to-window)
		// From inside the line before, so that what is cut off is always a line's end.
		at, whole := max(0, from-1), from == 0
		out := backPage{events: []Event{}, from: to, to: to}
		var held []parsed
		err := f.lines(ctx, id, generation, at, func(line []byte, end int64) bool {
			if end > to {
				return false
			}
			if whole {
				held = append(held, parsed{end - int64(len(line)), parseFor(ctx, line, eventCursor(generation, end)).Events})
				out.to = end
			}
			whole = true
			return end < to
		})
		if err != nil {
			return out, err
		}
		if len(held) == 0 && from == 0 {
			// No whole line: nothing is left to read back.
			return backPage{events: out.events, from: 0, to: 0}, nil
		}
		n, first := 0, len(held)
		for first > 0 && n < limit {
			first--
			n += len(held[first].events)
		}
		if len(held) == 0 || (n < limit && from > 0 && window < pageReadMax) {
			continue
		}
		for _, line := range held[first:] {
			out.events = append(out.events, line.events...)
		}
		out.from = held[first].start
		return out, nil
	}
}

// events is a page of a session transcript's events after the cursor `after`, at most `limit`
// (a page ends on a line, so the events of its last line all come). With no `after` it starts
// at the current generation's first byte; a cursor of an older generation starts over there
// with `restarted`. `before`, a cursor or `end`, reads back instead: the last events that end there,
// oldest first, with `prev`, the cursor to read back from next, and `earlier`, whether any are left
// (#11673). `path` names a subagent's transcript (a tool result's `subagent.path`).
func (f *Files) events(r *http.Request) (any, error) {
	q := r.URL.Query()
	path := q.Get("path")
	if path == "" {
		path = "transcript.jsonl"
	}
	noTranscript := httpx.Invalid(httpx.Issue{Loc: []string{"query", "path"}, Msg: "Input should be a transcript's path"})
	if !byShown(r.Context()) && kindOf(path) != "transcript" {
		return nil, noTranscript
	}
	limit, err := intParam(r, "limit", eventsDefault, 1, eventsMax)
	if err != nil {
		return nil, err
	}
	info, id, session, _, err := f.oneAt(r, path)
	if err != nil {
		return nil, err
	}
	if info.Kind != "transcript" {
		return nil, noTranscript
	}
	if before := q.Get("before"); before != "" {
		if q.Get("after") != "" {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "before"}, Msg: "Input should not come with after"})
		}
		to, restarted := info.UploadedBytes, false
		if before != "end" {
			generation, offset, err := parseCursor("before", before)
			if err != nil {
				return nil, err
			}
			if generation == info.Generation {
				to = min(to, offset)
			} else {
				restarted = true
			}
		}
		page, err := f.eventsBefore(r.Context(), id, info.Generation, to, int(limit))
		if err != nil {
			return nil, err
		}
		return map[string]any{"session_id": session, "path": path, "generation": info.Generation,
			"events": page.events, "prev": eventCursor(info.Generation, page.from), "earlier": page.from > 0,
			"next": eventCursor(info.Generation, page.to), "more": to < info.UploadedBytes, "restarted": restarted,
			"uploaded_bytes": info.UploadedBytes}, nil
	}
	from, restarted := int64(0), false
	if after := q.Get("after"); after != "" {
		generation, offset, err := parseCursor("after", after)
		if err != nil {
			return nil, err
		}
		if generation == info.Generation {
			if offset > info.UploadedBytes {
				return nil, httpx.WithReason(http.StatusRequestedRangeNotSatisfiable,
					fmt.Sprintf("the transcript holds %d bytes", info.UploadedBytes), "offset-past-end")
			}
			from = offset
		} else {
			restarted = true
		}
	}
	out := []Event{}
	next, read, more := from, int64(0), false
	err = f.lines(r.Context(), id, info.Generation, from, func(line []byte, end int64) bool {
		out = append(out, parseFor(r.Context(), line, eventCursor(info.Generation, end)).Events...)
		next, read = end, read+int64(len(line))
		if len(out) >= int(limit) || read >= pageReadMax {
			more = end < info.UploadedBytes
			return false
		}
		return true
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"session_id": session, "path": path, "generation": info.Generation,
		"events": out, "next": eventCursor(info.Generation, next), "more": more, "restarted": restarted,
		"uploaded_bytes": info.UploadedBytes}, nil
}

// readableSession is the request's session when the caller may read it, else a 404.
func (f *Files) readableSession(r *http.Request) (string, error) {
	ctx := r.Context()
	principals, err := f.readers(ctx)
	if err != nil {
		return "", err
	}
	session, err := crud.Params{"session_id": r.PathValue("session_id")}.UUID("session_id")
	if err != nil {
		return "", err
	}
	var ok bool
	if err := f.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_session_owners
			WHERE session_id = $2 AND principal = ANY($1))`, principals, session).Scan(&ok); err != nil {
		return "", err
	}
	if !ok {
		return "", httpx.WithReason(http.StatusNotFound, "no session you may read has that id", "unknown-session")
	}
	return session, nil
}

type touchRow struct {
	Path    string    `json:"path"`
	Tool    string    `json:"tool"`
	Count   int64     `json:"count"`
	FirstAt crud.Time `json:"first_at"`
	LastAt  crud.Time `json:"last_at"`
}

type refRow struct {
	Repo    string    `json:"repo"`
	Number  int64     `json:"number"`
	Count   int64     `json:"count"`
	FirstAt crud.Time `json:"first_at"`
	LastAt  crud.Time `json:"last_at"`
}

type hostRow struct {
	MachineID    string  `json:"machine_id"`
	Hostname     string  `json:"hostname"`
	Cwd          *string `json:"cwd"`
	WorktreeRoot *string `json:"worktree_root"`
	GitRemote    *string `json:"git_remote"`
	GitBranch    *string `json:"git_branch"`
	GitHead      *string `json:"git_head"`
	ConfigDir    string  `json:"config_dir"`
	// TmuxPane is the tmux pane fleetd saw the session in (`%` and digits); null when none.
	TmuxPane *string `json:"tmux_pane"`
	// Kind, Entrypoint and Status are what Claude Code says of the session, as the Fleet list's: they
	// tell whether an adopt can bring it into tmux, and whether that would stop work.
	Kind         *string `json:"kind"`
	Entrypoint   *string `json:"entrypoint"`
	Status       *string `json:"status"`
	CredentialID *string `json:"credential_id"`
	// Credential names the login the host reported by a fleet row's non-secret columns, as the
	// rotations read names one; null for no login, a removed one or an agent-only one.
	Credential *credentialInfo `json:"credential"`
	Live       bool            `json:"live"`
	// ArchivedAt is ScadBuddy's archive mark on this machine's row; null when not archived.
	ArchivedAt *crud.Time `json:"archived_at"`
	// ArchiveAskedAt is since when a person wants a live session archived once it ends there
	// (archive_ask.go); null when none asked, and for a session that ended.
	ArchiveAskedAt *crud.Time `json:"archive_asked_at"`
	// Push is where the push of the session's files stands (archive_push.go); null when none was
	// asked for.
	Push *archivePush `json:"push"`
	// Uploads is how many of the session's files are only on the machine (unsent.go).
	Uploads   *sessionUploads `json:"uploads"`
	FirstSeen crud.Time       `json:"first_seen"`
	LastSeen  crud.Time       `json:"last_seen"`
	// Rotations are the logins the host's config dir moved between, the latest first (at most
	// hostRotationsMax); RotationsMore says that older ones wait.
	Rotations     []hostRotation `json:"rotations"`
	RotationsMore bool           `json:"rotations_more"`
}

// hostRotation is a rotation of a host's config dir. Check is this session's result of the
// rotation's continue check (§6.7, read through CloseStale), and RemoteControl what fleetd did
// with `/remote-control` for it (fleet_rotations.remote_control, tmux.go); each is null when the
// rotation names no result for the session.
type hostRotation struct {
	ID             string          `json:"id"`
	RotatedAt      crud.Time       `json:"rotated_at"`
	Reason         string          `json:"reason"`
	FromCredential *credentialInfo `json:"from_credential"`
	ToCredential   *credentialInfo `json:"to_credential"`
	VerifiedAt     *crud.Time      `json:"verified_at"`
	Check          *toldSession    `json:"check"`
	RemoteControl  *controlResult  `json:"remote_control"`
}

// fleetCredential joins ai_credentials as alias a on the id column id. It reads a fleet row
// only: a machine writes the ids, and an agent-only credential's name is not the fleet's to show.
func fleetCredential(a, id string) string {
	return fmt.Sprintf(`LEFT JOIN ai_credentials %[1]s ON %[1]s.id = %[2]s AND %[1]s.scope IN ('fleet', 'both')`, a, id)
}

func credentialOf(id, name, kind, last4 *string) *credentialInfo {
	if id == nil {
		return nil
	}
	c := &credentialInfo{ID: *id, Name: name}
	if kind != nil {
		c.Kind = *kind
	}
	if last4 != nil {
		c.Last4 = *last4
	}
	return c
}

// hostRotationRow is a rotation and the index of the host whose config dir it rotated.
type hostRotationRow struct {
	host     int
	rotation hostRotation
}

// fillRotations sets each host's Rotations, up to hostRotationsMax of its machine's config dir, the
// latest first, each with the session's check result, and RotationsMore when older ones wait. One
// query reads every host's rotations: hostRotationsMax+1 per host, the extra row only for RotationsMore.
func (f *Files) fillRotations(ctx context.Context, session string, hosts []hostRow) error {
	machines, dirs := make([]string, len(hosts)), make([]string, len(hosts))
	for i := range hosts {
		machines[i], dirs[i] = hosts[i].MachineID, hosts[i].ConfigDir
		hosts[i].Rotations = []hostRotation{}
	}
	rows, err := f.Pool.Query(ctx, `SELECT h.i - 1, x.id::text, x.rotated_at, x.reason, x.verified_at, x.sessions,
			x.remote_control, x.created_at, x.fc_id, x.fc_name, x.fc_kind, x.fc_last4,
			x.tc_id, x.tc_name, x.tc_kind, x.tc_last4
		FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS h(machine_id, config_dir, i)
		CROSS JOIN LATERAL (
			SELECT r.id, r.rotated_at, r.reason, r.verified_at, r.sessions, r.remote_control, r.created_at,
				fc.id AS fc_id, fc.name AS fc_name, fc.kind AS fc_kind, fc.last4 AS fc_last4,
				tc.id AS tc_id, tc.name AS tc_name, tc.kind AS tc_kind, tc.last4 AS tc_last4
			FROM fleet_rotations r
			`+fleetCredential("fc", "r.from_credential_id")+`
			`+fleetCredential("tc", "r.to_credential_id")+`
			WHERE r.machine_id = h.machine_id AND r.config_dir = h.config_dir
			ORDER BY r.rotated_at DESC, r.id DESC LIMIT $3) x
		ORDER BY h.i, x.rotated_at DESC, x.id DESC`, machines, dirs, hostRotationsMax+1)
	if err != nil {
		return err
	}
	now := time.Now()
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (hostRotationRow, error) {
		var (
			at                    hostRotationRow
			o                     hostRotation
			rotated, created      time.Time
			verified              *time.Time
			raw, control          []byte
			fID, fName, fKind, f4 *string
			tID, tName, tKind, t4 *string
		)
		if err := row.Scan(&at.host, &o.ID, &rotated, &o.Reason, &verified, &raw, &control, &created,
			&fID, &fName, &fKind, &f4, &tID, &tName, &tKind, &t4); err != nil {
			return at, err
		}
		o.RotatedAt, o.VerifiedAt = crud.Time(rotated), crud.TimeOf(verified)
		o.FromCredential, o.ToCredential = credentialOf(fID, fName, fKind, f4), credentialOf(tID, tName, tKind, t4)
		closed, err := CloseStale(raw, created, now)
		if err != nil {
			return at, err
		}
		var told []toldSession
		if err := json.Unmarshal(closed, &told); err != nil {
			return at, err
		}
		for i := range told {
			if told[i].SessionID == session {
				o.Check = &told[i]
				break
			}
		}
		var controls []controlResult
		if err := json.Unmarshal(control, &controls); err != nil {
			return at, err
		}
		for i := range controls {
			if controls[i].SessionID == session {
				o.RemoteControl = &controls[i]
				break
			}
		}
		at.rotation = o
		return at, nil
	})
	if err != nil {
		return err
	}
	for _, at := range list {
		h := &hosts[at.host]
		if len(h.Rotations) == hostRotationsMax {
			h.RotationsMore = true
			continue
		}
		h.Rotations = append(h.Rotations, at.rotation)
	}
	return nil
}

// touches is what the session touched (the latest first), the references it named, and where
// it ran: each host's directory, branch, head, config dir and login, and that dir's rotations. It first counts up to catchUpChunks of the
// session's chunks that no commit counted (CatchUp) or read for its facts (readFacts), and answers how many remain in
// `pending_chunks`: a page reads again while that is not 0.
func (f *Files) touches(r *http.Request) (any, error) {
	session, err := f.readableSession(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	pending, err := f.CatchUp(ctx, session, catchUpChunks)
	if err != nil {
		return nil, err
	}
	unread, err := f.readFacts(ctx, session, catchUpChunks)
	if err != nil {
		return nil, err
	}
	pending = max(pending, unread)
	said, err := f.factsOf(ctx, session)
	if err != nil {
		return nil, err
	}
	rows, err := f.Pool.Query(ctx, `SELECT path, tool, count, first_at, last_at FROM fleet_session_touches
		WHERE session_id = $1 ORDER BY last_at DESC, path, tool LIMIT $2`, session, touchesMax+1)
	if err != nil {
		return nil, err
	}
	touches, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (touchRow, error) {
		var (
			t           touchRow
			first, last time.Time
		)
		err := row.Scan(&t.Path, &t.Tool, &t.Count, &first, &last)
		t.FirstAt, t.LastAt = crud.Time(first), crud.Time(last)
		return t, err
	})
	if err != nil {
		return nil, err
	}
	more := len(touches) > touchesMax
	if more {
		touches = touches[:touchesMax]
	}
	rows, err = f.Pool.Query(ctx, `SELECT repo, number, count, first_at, last_at FROM fleet_session_refs
		WHERE session_id = $1 ORDER BY last_at DESC, repo, number LIMIT $2`, session, refsMax)
	if err != nil {
		return nil, err
	}
	refs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (refRow, error) {
		var (
			x           refRow
			first, last time.Time
		)
		err := row.Scan(&x.Repo, &x.Number, &x.Count, &first, &last)
		x.FirstAt, x.LastAt = crud.Time(first), crud.Time(last)
		return x, err
	})
	if err != nil {
		return nil, err
	}
	// The ask is read through to_jsonb, so a core that starts before the API's archiveAskMigration reads none.
	rows, err = f.Pool.Query(ctx, `SELECT h.machine_id, m.hostname, h.cwd, h.worktree_root, h.git_remote,
			h.git_branch, h.git_head, h.config_dir, h.tmux_pane, h.kind, h.entrypoint, h.status, h.credential_id,
			c.id, c.name, c.kind, c.last4, h.live, h.created_at, h.last_seen, h.archived_at,
			CASE WHEN h.live THEN (to_jsonb(h) ->> 'archive_asked_at')::timestamptz END
		FROM fleet_session_hosts h JOIN fleet_machines m ON m.id = h.machine_id
		`+fleetCredential("c", "h.credential_id")+`
		WHERE h.session_id = $1 ORDER BY h.last_seen DESC`, session)
	if err != nil {
		return nil, err
	}
	hosts, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (hostRow, error) {
		var (
			h                     hostRow
			first, seen           time.Time
			archived, asked       *time.Time
			cID, cName, cKind, c4 *string
		)
		err := row.Scan(&h.MachineID, &h.Hostname, &h.Cwd, &h.WorktreeRoot, &h.GitRemote, &h.GitBranch,
			&h.GitHead, &h.ConfigDir, &h.TmuxPane, &h.Kind, &h.Entrypoint, &h.Status, &h.CredentialID,
			&cID, &cName, &cKind, &c4, &h.Live, &first, &seen, &archived, &asked)
		h.Credential = credentialOf(cID, cName, cKind, c4)
		h.FirstSeen, h.LastSeen, h.ArchivedAt = crud.Time(first), crud.Time(seen), crud.TimeOf(archived)
		h.ArchiveAskedAt = crud.TimeOf(asked)
		return h, err
	})
	if err != nil {
		return nil, err
	}
	if err := f.fillRotations(ctx, session, hosts); err != nil {
		return nil, err
	}
	keys := make([]hostKey, len(hosts))
	for i, h := range hosts {
		keys[i] = hostKey{session, h.MachineID}
	}
	pushes, err := pushesOf(ctx, f.Pool, keys)
	if err != nil {
		return nil, err
	}
	uploads, err := uploadsOf(ctx, f.Pool, keys)
	if err != nil {
		return nil, err
	}
	for i, k := range keys {
		hosts[i].Push, hosts[i].Uploads = pushes[k], uploads[k]
	}
	if touches == nil {
		touches = []touchRow{}
	}
	if refs == nil {
		refs = []refRow{}
	}
	if hosts == nil {
		hosts = []hostRow{}
	}
	return map[string]any{"session_id": session, "touches": touches, "more": more, "refs": refs,
		"hosts": hosts, "pending_chunks": pending, "claude_session": said.ClaudeSession, "cost_usd": said.CostUSD}, nil
}

type editAt struct {
	Edit
	At        *string `json:"at"`
	Source    string  `json:"source"`
	Cursor    string  `json:"cursor"`
	ToolUseID string  `json:"tool_use_id"`
}

// edits is the changes the session's edit calls (Edit, MultiEdit, Write, NotebookEdit) asked
// for of one file, `?file=`, oldest first, read from the transcripts the touches index names as
// their sources. It reads at most editsReadMax bytes and answers at most editsMax changes;
// `complete` is false when it stopped early.
func (f *Files) edits(r *http.Request) (any, error) {
	session, err := f.readableSession(r)
	if err != nil {
		return nil, err
	}
	file := r.URL.Query().Get("file")
	if file == "" || len(file) > 1024 {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "file"}, Msg: "Input should be a path the session touched"})
	}
	ctx := r.Context()
	var sources []string
	if byShown(ctx) {
		if sources, err = f.editSourcesShown(ctx, session, file); err != nil {
			return nil, err
		}
	} else if err := f.Pool.QueryRow(ctx, `SELECT COALESCE(array_agg(DISTINCT s ORDER BY s), '{}')
		FROM fleet_session_touches, unnest(sources) s
		WHERE session_id = $1 AND path = $2 AND tool IN ('Edit', 'MultiEdit', 'Write', 'NotebookEdit')`,
		session, file).Scan(&sources); err != nil {
		return nil, err
	}
	out := []editAt{}
	complete := true
	read := int64(0)
	want := file
	if !unredacted(ctx) {
		want = Redact(file)
	}
	for _, source := range sources {
		var id, generation int64
		err := f.Pool.QueryRow(ctx, `SELECT id, generation FROM fleet_session_files
			WHERE session_id = $1 AND path = $2 AND kind = 'transcript'`, session, source).Scan(&id, &generation)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		err = f.lines(ctx, id, generation, 0, func(line []byte, end int64) bool {
			read += int64(len(line))
			for _, e := range parseFor(ctx, line, eventCursor(generation, end)).Events {
				for _, x := range e.Edits {
					if x.Path == want {
						out = append(out, editAt{Edit: x, At: e.At, Source: source, Cursor: e.Cursor, ToolUseID: e.ToolUseID})
					}
				}
			}
			if read >= editsReadMax || len(out) >= editsMax {
				complete = false
				return false
			}
			return true
		})
		if err != nil {
			return nil, err
		}
		if !complete {
			break
		}
	}
	if len(out) > editsMax {
		out = out[:editsMax]
	}
	return map[string]any{"session_id": session, "file": file, "edits": out, "complete": complete}, nil
}

// announce tells the session's page that a file of the session has new bytes: the bus event
// SessionKind on the session's topic, which the realtime socket sends to a reader who follows
// it (SessionReaders). A failure is the bus's to log.
func (f *Files) announce(ctx context.Context, session, path string, generation, uploaded int64) {
	bus.Publish(ctx, f.Pool, SessionKind,
		httpx.Field{Key: "session_id", Value: session},
		httpx.Field{Key: "path", Value: path},
		httpx.Field{Key: "generation", Value: generation},
		httpx.Field{Key: "uploaded_bytes", Value: uploaded},
		httpx.Field{Key: "topics", Value: []string{SessionTopicPrefix + session}})
}

// SessionReaders answers the realtime socket whether a person may follow a session's topic:
// the person whose session it is (fleet_session_owners), as the read routes say.
type SessionReaders struct {
	Pool interface {
		QueryRow(context.Context, string, ...any) pgx.Row
	}
}

// SessionVisible says whether principal reads the session. A failed read is false.
func (s SessionReaders) SessionVisible(ctx context.Context, session, principal string) bool {
	if principal == "" {
		return false
	}
	var ok bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_session_owners
		WHERE session_id = $1::uuid AND principal = $2)`, session, principal).Scan(&ok)
	return err == nil && ok
}
