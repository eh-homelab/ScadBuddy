package fleet

// A session's files (#8612, spec 2026-11-26-fleet-session-registry-and-rotator-design §6.4):
// fleetd uploads each session's whole transcript, its subagents' transcripts and the files
// beside them (pasted uploads, pastes, scratchpad, task and tool outputs, plans and more) to the blob store, in plain
// text, at readable keys, so a consumer reads the bucket as it is:
//
//	fleet/sessions/<session>/transcript/<generation>/<offset, 20 digits>.jsonl
//	fleet/sessions/<session>/subagents/agent-<id>/<generation>/<offset>.jsonl
//	fleet/sessions/<session>/files/<path>
//
// Everything of one session is under one prefix, fleet/sessions/<session>/, so deleting or
// exporting a session is one prefix, and the whole feature is fleet/sessions/.
// Each transcript chunk ends on a line, so each object is JSONL of its own. Core keeps where
// each file's upload stands (fleet_session_files) and each chunk's SHA-256 and size
// (fleet_session_file_chunks), and checks each commit against them.
//
// Caller fleet-rotator (a machine's `fleet` token) writes the files
// of sessions on the machines it owns, and reads back only where each upload stands, never a
// byte. A reader is the person whose machine wrote the file (signed in themselves, or with an
// access token of scope `transcripts`), or a service that person granted
// (fleet_transcript_grants). Nobody else: not the agent, not the fleet chat server, unless
// granted.
//
// Uploads are off by default: the setting fleet_session_files_upload (a row of `settings`,
// written by the API; core/setting_docs.py) turns them on. Core reads it on every upload and
// commit and refuses both with 409 uploads-off while it is not true, so turning it off stops
// uploads at once. fleetd reads it at start, and every minute while uploads are off, from GET …/fleet-rotator/settings.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// FilesArea is the area's name in SCADBUDDY_CORE_AREAS.
const FilesArea = "fleet-files"

const (
	transcriptMediaType = "application/x-ndjson"
	filesBodyMax        = 8 << 10
	pageDefault2        = 100
	pageMax2            = 500
	// urlTTL is how long a read's presigned GET is good for.
	urlTTL = 10 * time.Minute
	// offsetMax is the largest byte offset a transcript takes (2^50).
	offsetMax = 1 << 50
	// generationMax is the largest generation.
	generationMax = 1<<31 - 1
)

var (
	// transcriptPath is a transcript of a session: its own, or a subagent's.
	transcriptPath = regexp.MustCompile(`^(transcript|subagents/agent-[A-Za-z0-9_-]{1,200})\.jsonl$`)
	// filePath is a whole file of a session, under one of the places fleetd reads (#11879): what
	// each holds is in core's README, "A session's files".
	filePath = regexp.MustCompile(`^(uploads|paste-cache|scratchpad|tasks|tool-results|images|plans|task-lists|mcp-tasks|set-aside|memory|remote-control)(/[A-Za-z0-9._@+=,-][A-Za-z0-9._@+=, -]{0,254})+$`)
	// sha256Pattern is a SHA-256 in lower-case hex.
	sha256Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
	// mediaPattern is a media type with no parameters.
	mediaPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$`)
	// callerPattern is a service caller's name.
	callerPattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
)

// kindOf is "transcript" or "file" for a path a session's file may have, "" for any other.
func kindOf(path string) string {
	switch {
	case len(path) > 1024:
		return ""
	case transcriptPath.MatchString(path):
		return "transcript"
	case filePath.MatchString(path):
		for _, seg := range strings.Split(path, "/") {
			if seg == "." || seg == ".." || strings.HasSuffix(seg, " ") {
				return ""
			}
		}
		return "file"
	}
	return ""
}

// ChunkName is a transcript chunk's key, readable and in offset order when listed:
// fleet/sessions/<session>/{transcript|subagents/agent-<id>}/<generation>/<offset, 20 digits>.jsonl.
func ChunkName(session, path string, generation, offset int64) string {
	dir := strings.TrimSuffix(path, ".jsonl")
	return fmt.Sprintf("fleet/sessions/%s/%s/%d/%020d.jsonl", session, dir, generation, offset)
}

// FileName is a session file's key: fleet/sessions/<session>/files/<path>.
func FileName(session, path string) string { return "fleet/sessions/" + session + "/files/" + path }

// Files serves the area.
type Files struct {
	Pool  *pgxpool.Pool
	Blobs *blobstore.Blobs
	// Keys check an approval of an agent's read (approvedBy).
	Keys *seal.Keys
}

// UploadSetting is the setting that turns session-file uploads on. No row, or any value but
// true, is off.
const UploadSetting = "fleet_session_files_upload"

// CaptureSetting is the setting that lets fleetd capture a config dir's Claude login into the
// pool, bound to its machine (#9063). No row, or any value but true, is off.
const CaptureSetting = "fleet_capture_logins"

// ForgetAnySetting is the setting that lets every caller of the class "person" (auth.PassesPerson) forget any fleet
// machine (#8450). No row, or any value but true, is off: then only the person whose token
// registered a machine forgets it.
const ForgetAnySetting = "fleet_forget_any_machine"

// uploadsOn reads UploadSetting now, never from a cache.
func uploadsOn(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (bool, error) {
	return SettingOn(ctx, q, UploadSetting)
}

// SettingOn reads a stored switch now, never from a cache: on only when its row is JSON true.
func SettingOn(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, name string) (bool, error) {
	var on bool
	err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM settings WHERE name = $1 AND value = 'true'::jsonb)`,
		name).Scan(&on)
	return on, err
}

// refuseWhileOff is the 409 uploads-off of an upload or a commit while UploadSetting is off.
func (f *Files) refuseWhileOff(ctx context.Context) error {
	on, err := uploadsOn(ctx, f.Pool)
	if err != nil {
		return err
	}
	if !on {
		return httpx.WithReason(http.StatusConflict,
			"session-file uploads are off: the setting fleet_session_files_upload is not on", "uploads-off")
	}
	return nil
}

// settings answers fleetd what it reads at start, and again at each rescan (#9297, rescan.go): {session_files_upload, capture_logins,
// remote_control_after_rotation (#9413)}, and nothing else.
func (f *Files) settings(r *http.Request, _ crud.Params) (any, error) {
	if _, err := ownerOf(r); err != nil {
		return nil, err
	}
	on, err := uploadsOn(r.Context(), f.Pool)
	if err != nil {
		return nil, err
	}
	capture, err := SettingOn(r.Context(), f.Pool, CaptureSetting)
	if err != nil {
		return nil, err
	}
	remote, err := SettingOn(r.Context(), f.Pool, RemoteControlSetting)
	if err != nil {
		return nil, err
	}
	return map[string]any{"session_files_upload": on, "capture_logins": capture,
		"remote_control_after_rotation": remote}, nil
}

// Writes are caller fleet-rotator's routes, under /api/v1/internal/crud/fleet-rotator. They
// take a `fleet` token too (crud.Router.AddForToken). None answers a byte of a file.
func (f *Files) Writes() []crud.Route {
	return []crud.Route{
		{Method: "GET", Path: "/settings", Handle: f.settings},
		{Method: "GET", Path: "/machines/{machine_id}/files", Handle: f.states},
		{Method: "POST", Path: "/machines/{machine_id}/sessions/{session_id}/files/uploads",
			Handle: f.begin, MaxBody: filesBodyMax},
		{Method: "POST", Path: "/machines/{machine_id}/sessions/{session_id}/files/commits",
			Handle: f.commit, MaxBody: filesBodyMax},
		{Method: "PUT", Path: "/machines/{machine_id}/sessions/{session_id}/archived",
			Handle: f.archiveOwn, MaxBody: filesBodyMax},
		{Method: "GET", Path: "/machines/{machine_id}/sessions/{session_id}/archived", Handle: f.archivePushOwn},
	}
}

// Public are the read routes (class fleet.transcripts), a session's chat among them, and the archive
// mark, the refresh, the ended sessions, fleet chat's channels (person_chat.go) and the grants (class person).
func (f *Files) Public() []auth.Public {
	read := func(pattern string, h http.Handler) auth.Public {
		path := strings.TrimPrefix(pattern, "GET ")
		return auth.Public{Pattern: pattern, Handler: h,
			Route: auth.Route{Class: auth.TranscriptsClass, Template: path, Scriptless: true, PersonAlso: true}}
	}
	person := func(method, path string, handle func(*http.Request) (any, error)) auth.Public {
		return auth.Public{Pattern: method + " " + path, Handler: crud.Serve(handle, filesBodyMax),
			Route: auth.Route{Class: "person", Template: path, PersonAlso: true}}
	}
	return []auth.Public{
		read("GET /api/v1/fleet/sessions", crud.Serve(f.sessions, 0)),
		read("GET /api/v1/fleet/transcripts/search", crud.Serve(f.search, 0)),
		read("GET /api/v1/fleet/sessions/{session_id}/files/urls", crud.Serve(f.urls, 0)),
		read("GET /api/v1/fleet/sessions/{session_id}/files/content", http.HandlerFunc(f.content)),
		read("GET /api/v1/fleet/sessions/{session_id}/events", crud.Serve(unredactable(f.events), 0)),
		read("GET /api/v1/fleet/sessions/{session_id}/touches", crud.Serve(f.touches, 0)),
		read("GET /api/v1/fleet/sessions/{session_id}/touches/edits", crud.Serve(unredactable(f.edits), 0)),
		read("GET /api/v1/fleet/sessions/{session_id}/chats", crud.Serve(f.sessionChats, 0)),
		read("GET /api/v1/fleet/sessions/{session_id}/chat", crud.Serve(f.sessionChat, 0)),
		person("GET", "/api/v1/fleet/chat/channels", f.chatChannels),
		person("GET", "/api/v1/fleet/chat/members", f.chatMembers),
		person("GET", "/api/v1/fleet/chat/messages", f.chatMessages),
		person("PUT", "/api/v1/fleet/machines/{machine_id}/sessions/{session_id}/archived", f.archive),
		person("POST", "/api/v1/fleet/machines/{machine_id}/sessions/{session_id}/refresh", f.refresh),
		person("GET", "/api/v1/fleet/ended-sessions", f.ended),
		person("GET", "/api/v1/fleet/uploads", f.uploads),
		person("GET", "/api/v1/fleet/search-readers", f.searchReaders),
		person("PUT", "/api/v1/fleet/search-readers", f.setSearchReader),
		person("GET", "/api/v1/fleet/transcript-grants", f.grants),
		person("PUT", "/api/v1/fleet/transcript-grants/{caller}", f.grant),
		person("DELETE", "/api/v1/fleet/transcript-grants/{caller}", f.revoke),
	}
}

// --- The writes --------------------------------------------------------------------------

// chunkRef is a chunk as a state names it: no bytes, no URL.
type chunkRef struct {
	Offset int64  `json:"offset"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// fileState is where one file's upload stands. A transcript's last chunk is what fleetd
// checks its file against; a file's SHA-256 is the bytes core holds.
type fileState struct {
	ID            int64     `json:"id"`
	SessionID     string    `json:"session_id"`
	Path          string    `json:"path"`
	Kind          string    `json:"kind"`
	Generation    int64     `json:"generation"`
	UploadedBytes int64     `json:"uploaded_bytes"`
	FileSHA256    *string   `json:"file_sha256"`
	LastChunk     *chunkRef `json:"last_chunk"`
}

const stateSelect = `SELECT f.id, f.session_id::text, f.path, f.kind, f.generation, f.uploaded_bytes,
		f.file_sha256, c.byte_offset, c.size, c.sha256
	FROM fleet_session_files f
	LEFT JOIN LATERAL (SELECT byte_offset, size, sha256 FROM fleet_session_file_chunks
		WHERE file_id = f.id AND generation = f.generation
		ORDER BY byte_offset DESC LIMIT 1) c ON true`

func scanState(row pgx.CollectableRow) (fileState, error) {
	var (
		s            fileState
		offset, size *int64
		sum          *string
	)
	if err := row.Scan(&s.ID, &s.SessionID, &s.Path, &s.Kind, &s.Generation, &s.UploadedBytes, &s.FileSHA256,
		&offset, &size, &sum); err != nil {
		return s, err
	}
	if offset != nil {
		s.LastChunk = &chunkRef{Offset: *offset, Size: *size, SHA256: *sum}
	}
	return s, nil
}

// owns is nil when own may write the machine's rows (the registry's rule), read FOR KEY
// SHARE so the machine cannot move meanwhile.
func owns(ctx context.Context, tx pgx.Tx, machineID string, own owner) error {
	var owned string
	err := tx.QueryRow(ctx, `SELECT token_id FROM fleet_machines WHERE id = $1 FOR KEY SHARE`,
		machineID).Scan(&owned)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.WithReason(http.StatusNotFound, "no fleet machine has that id: register it first", "unknown-machine")
	}
	if err != nil {
		return err
	}
	if owned != own.token {
		return anotherToken()
	}
	return nil
}

func intParam(r *http.Request, name string, fallback, least, most int64) (int64, error) {
	v := r.URL.Query().Get(name)
	if v == "" {
		return fallback, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < least || n > most {
		return 0, httpx.Invalid(httpx.Issue{Loc: []string{"query", name},
			Msg: fmt.Sprintf("Input should be an integer from %d to %d", least, most)})
	}
	return n, nil
}

// states is a page of the upload states of the files of the sessions the machine has a row
// of, by id after `after`: what fleetd reads at its start to resume, or one session's
// (`session_id`), which it reads when a person archives or refreshes that one. No byte, no URL.
func (f *Files) states(r *http.Request, p crud.Params) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	machineID, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	after, err := intParam(r, "after", 0, 0, 1<<62)
	if err != nil {
		return nil, err
	}
	limit, err := intParam(r, "limit", pageMax2, 1, 1000)
	if err != nil {
		return nil, err
	}
	session, err := crud.QueryUUID(r, "session_id", true)
	if err != nil {
		return nil, err
	}
	args, one := []any{machineID, after, limit + 1}, ""
	if session != nil {
		args, one = append(args, *session), " AND f.session_id = $4"
	}
	ctx := r.Context()
	var list []fileState
	err = pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		if err := owns(ctx, tx, machineID, own); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, stateSelect+` WHERE f.id > $2 AND EXISTS (SELECT 1 FROM fleet_session_hosts h
			WHERE h.session_id = f.session_id AND h.machine_id = $1)`+one+` ORDER BY f.id LIMIT $3`, args...)
		if err != nil {
			return err
		}
		list, err = pgx.CollectRows(rows, scanState)
		return err
	})
	if err != nil {
		return nil, err
	}
	more := int64(len(list)) > limit
	if more {
		list = list[:limit]
	}
	if list == nil {
		list = []fileState{}
	}
	return map[string]any{"files": list, "more": more}, nil
}

// target is the file a write names.
type target struct {
	own                      owner
	machineID, session, path string
	kind                     string
}

func targetOf(r *http.Request, p crud.Params, b *crud.Body) (target, error) {
	own, err := ownerOf(r)
	if err != nil {
		return target{}, err
	}
	machineID, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return target{}, err
	}
	session, err := p.UUID("session_id")
	if err != nil {
		return target{}, err
	}
	path := b.Text("path", 1, 1024)
	kind := kindOf(path)
	if path != "" && kind == "" {
		b.Fail([]string{"path"}, "a path is transcript.jsonl, subagents/agent-<id>.jsonl, or a file with plain names under "+
			"uploads/, paste-cache/, scratchpad/, tasks/, tool-results/, images/, plans/, task-lists/, mcp-tasks/, set-aside/, memory/ or remote-control/")
	}
	return target{own: own, machineID: machineID, session: session, path: path, kind: kind}, nil
}

// uploader is the blob store's caller of a file's uploads: an upload id names it, so only a
// commit for the same machine, session and path takes it.
func (g target) uploader() string {
	return RotatorCaller + ":" + g.machineID + ":" + g.session + ":" + g.path
}

// file is the file's row, made when there is none, locked FOR UPDATE, with the machine's
// owner checked and the session's row on that machine there (404 unknown-session).
func (g target) file(ctx context.Context, tx pgx.Tx, mediaType string) (fileState, error) {
	return g.fileRow(ctx, tx, mediaType, false)
}

// fileNowait is file, but it never waits for the row: a row that another transaction holds
// is an error with SQLSTATE 55P03 (lock_not_available) at once.
func (g target) fileNowait(ctx context.Context, tx pgx.Tx, mediaType string) (fileState, error) {
	return g.fileRow(ctx, tx, mediaType, true)
}

func (g target) fileRow(ctx context.Context, tx pgx.Tx, mediaType string, nowait bool) (fileState, error) {
	if err := owns(ctx, tx, g.machineID, g.own); err != nil {
		return fileState{}, err
	}
	// The session is its first writer's person's: a machine of another principal writes
	// none of its files and never moves them to itself, whatever rows it has.
	var principal string
	err := tx.QueryRow(ctx, `SELECT principal FROM fleet_session_owners WHERE session_id = $1 FOR KEY SHARE`,
		g.session).Scan(&principal)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return fileState{}, err
	}
	if err == nil && principal != g.own.principal {
		return fileState{}, anotherPersonsSession()
	}
	var found bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_session_hosts
			WHERE session_id = $1 AND machine_id = $2)`, g.session, g.machineID).Scan(&found); err != nil {
		return fileState{}, err
	}
	if !found {
		return fileState{}, httpx.WithReason(http.StatusNotFound,
			"this machine has no row of that session: send the session first", "unknown-session")
	}
	lock := `SELECT 1 FROM fleet_session_files WHERE session_id = $1 AND path = $2 FOR UPDATE`
	have := false
	if nowait {
		lock += ` NOWAIT`
		// Lock the row first: the insert below waits for another transaction's change to
		// that row, and the row is there in almost every commit (its begin made it).
		tag, err := tx.Exec(ctx, lock, g.session, g.path)
		var pg *pgconn.PgError
		if errors.As(err, &pg) && pg.Code == "55P03" {
			// The NOWAIT lock: another commit of this file holds its row.
			return fileState{}, fileBusy(fileRowBusy)
		}
		if err != nil {
			return fileState{}, err
		}
		have = tag.RowsAffected() == 1
	}
	if !have {
		if _, err := tx.Exec(ctx, `INSERT INTO fleet_session_files (session_id, machine_id, path, kind, media_type)
			VALUES ($1, $2, $3, $4, $5) ON CONFLICT (session_id, path) DO NOTHING`,
			g.session, g.machineID, g.path, g.kind, mediaType); err != nil {
			return fileState{}, err
		}
		if _, err := tx.Exec(ctx, lock, g.session, g.path); err != nil {
			return fileState{}, err
		}
	}
	rows, err := tx.Query(ctx, stateSelect+` WHERE f.session_id = $1 AND f.path = $2`, g.session, g.path)
	if err != nil {
		return fileState{}, err
	}
	return pgx.CollectExactlyOneRow(rows, scanState)
}

func chunkAt(ctx context.Context, tx pgx.Tx, id, generation, offset int64) (*chunkRef, error) {
	c := chunkRef{Offset: offset}
	err := tx.QueryRow(ctx, `SELECT size, sha256 FROM fleet_session_file_chunks
		WHERE file_id = $1 AND generation = $2 AND byte_offset = $3`, id, generation, offset).Scan(&c.Size, &c.SHA256)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &c, nil
}

// next is nil when a transcript chunk at generation and offset is the one the file takes
// next: the next bytes of its generation, or the start of the generation after it (a file
// that shrank or was rewritten starts over). Else a 409 offset-mismatch.
func next(s fileState, generation, offset int64) error {
	if generation == s.Generation && offset == s.UploadedBytes || generation == s.Generation+1 && offset == 0 {
		return nil
	}
	return httpx.WithReason(http.StatusConflict, fmt.Sprintf(
		"the transcript stands at generation %d, %d bytes: read its state and send from there",
		s.Generation, s.UploadedBytes), "offset-mismatch")
}

func chunkDiffers() error {
	return httpx.WithReason(http.StatusConflict,
		"another chunk was recorded at that offset: read the file's state", "chunk-differs")
}

func wrongKind() error {
	return httpx.WithReason(http.StatusConflict, "the session already has a file of another kind at that path", "kind-differs")
}

// begin asks for an upload. A transcript's is {path, generation, offset, size, sha256}: a
// chunk already recorded there with the same bytes is answered recorded, one with other bytes
// is a 409 chunk-differs, and otherwise it must be the next chunk (409 offset-mismatch). A
// file's is {path, media_type, size, sha256}: recorded when core holds those bytes already.
// The answer is {recorded, file} or {recorded: false, upload}.
func (f *Files) begin(r *http.Request, p crud.Params) (any, error) {
	if err := f.refuseWhileOff(r.Context()); err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "path", "media_type", "generation", "offset", "size", "sha256")
	if err != nil {
		return nil, err
	}
	g, err := targetOf(r, p, b)
	if err != nil {
		return nil, err
	}
	generation := b.IntOr("generation", 0, 0, generationMax)
	offset := b.IntOr("offset", 0, 0, offsetMax)
	most := int64(blobstore.FileMax)
	if g.kind == "transcript" {
		most = blobstore.TranscriptChunkMax
	}
	size := b.IntRange("size", 1, most)
	sum := b.Match("sha256", 64, 64, sha256Pattern)
	mediaType := transcriptMediaType
	if g.kind == "file" {
		mediaType = b.TextOr("media_type", "application/octet-stream", 3, 129)
		b.Pattern("media_type", mediaType, mediaPattern)
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var recorded *fileState
	err = pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		s, err := g.file(ctx, tx, mediaType)
		if err != nil {
			return err
		}
		if s.Kind != g.kind {
			return wrongKind()
		}
		if g.kind == "file" {
			if s.FileSHA256 != nil && *s.FileSHA256 == sum {
				// The same bytes with another media type take that type: no commit follows.
				if _, err := tx.Exec(ctx, `UPDATE fleet_session_files SET media_type = $2, updated_at = now()
					WHERE id = $1 AND media_type <> $2`, s.ID, mediaType); err != nil {
					return err
				}
				recorded = &s
			}
			return nil
		}
		c, err := chunkAt(ctx, tx, s.ID, generation, offset)
		if err != nil {
			return err
		}
		if c != nil {
			if c.Size != size || c.SHA256 != sum {
				return chunkDiffers()
			}
			recorded = &s
			return nil
		}
		return next(s, generation, offset)
	})
	if err != nil {
		return nil, err
	}
	if recorded != nil {
		return map[string]any{"recorded": true, "file": recorded}, nil
	}
	kind := blobstore.TranscriptKind
	if g.kind == "file" {
		kind = blobstore.FileKind
	}
	up, err := f.Blobs.BeginUpload(ctx, g.uploader(), blobstore.FleetKinds, kind, size, sum, mediaType)
	if err != nil {
		return nil, err
	}
	return map[string]any{"recorded": false, "upload": up}, nil
}

// commit stores an upload begin gave at its readable key and records it: a transcript's at
// {generation, offset}, idempotent there; a file's as the file's bytes now. It answers the
// file's state. The size and SHA-256 are the upload's, which the store checked.
func (f *Files) commit(r *http.Request, p crud.Params) (any, error) {
	if err := f.refuseWhileOff(r.Context()); err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "path", "generation", "offset", "upload_id")
	if err != nil {
		return nil, err
	}
	g, err := targetOf(r, p, b)
	if err != nil {
		return nil, err
	}
	generation := b.IntOr("generation", 0, 0, generationMax)
	offset := b.IntOr("offset", 0, 0, offsetMax)
	upload := b.Text("upload_id", 1, 1024)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	if g.kind == "file" {
		return f.commitFile(ctx, g, upload)
	}
	// Refuse what would not be recorded before the bytes are stored.
	recorded := false
	err = pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		s, err := g.file(ctx, tx, transcriptMediaType)
		if err != nil {
			return err
		}
		if s.Kind != g.kind {
			return wrongKind()
		}
		if c, err := chunkAt(ctx, tx, s.ID, generation, offset); err != nil || c != nil {
			recorded = c != nil
			return err
		}
		return next(s, generation, offset)
	})
	if err != nil {
		return nil, err
	}
	name := ChunkName(g.session, g.path, generation, offset)
	committed, err := f.Blobs.CommitNamed(ctx, g.uploader(), blobstore.FleetKinds, upload, name, false)
	if blobstore.Reason(err) == blobstore.ObjectMismatch {
		if recorded {
			return nil, chunkDiffers()
		}
		return f.replaceLost(ctx, g, generation, offset, upload, name)
	}
	if err != nil {
		return nil, err
	}
	var out fileState
	added := false
	err = pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		s, err := g.file(ctx, tx, transcriptMediaType)
		if err != nil {
			return err
		}
		if s.Kind != g.kind {
			return wrongKind()
		}
		c, err := chunkAt(ctx, tx, s.ID, generation, offset)
		if err != nil {
			return err
		}
		if c != nil {
			if c.Size != committed.Size || c.SHA256 != committed.SHA256 {
				return chunkDiffers()
			}
			out = s
			return nil
		}
		if err := next(s, generation, offset); err != nil {
			return err
		}
		out, err = recordChunk(ctx, tx, g, s, generation, offset, committed)
		added = err == nil
		return err
	})
	if err != nil {
		return nil, err
	}
	if added {
		f.afterCommit(ctx, g.session, g.path, committed.Key, out.Generation, out.UploadedBytes)
	}
	return out, nil
}

// recordChunk writes the chunk that committed stored as the file's last one, and answers the file's
// state. tx holds s's row.
func recordChunk(ctx context.Context, tx pgx.Tx, g target, s fileState, generation, offset int64,
	committed blobstore.Committed) (fileState, error) {
	if _, err := tx.Exec(ctx, `INSERT INTO fleet_session_file_chunks (file_id, generation, byte_offset, size,
			sha256, blob_key) VALUES ($1, $2, $3, $4, $5, $6)`,
		s.ID, generation, offset, committed.Size, committed.SHA256, committed.Key); err != nil {
		return fileState{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE fleet_session_files SET machine_id = $2, generation = $3,
		uploaded_bytes = $4, updated_at = now() WHERE id = $1`,
		s.ID, g.machineID, generation, offset+committed.Size); err != nil {
		return fileState{}, err
	}
	s.Generation, s.UploadedBytes = generation, offset+committed.Size
	s.LastChunk = &chunkRef{Offset: offset, Size: committed.Size, SHA256: committed.SHA256}
	return s, nil
}

// replaceLost commits a transcript's chunk over an object that a lost commit left at its key: one
// that stored its bytes and ended before it recorded the chunk (the client hung up, core stopped).
// The transcript has grown since, so its next chunk there is other bytes, and without this each
// try is a 409 store_object_mismatch for good. The object is replaced only while no chunk names it.
// The file's row is held from that look until the chunk is recorded, as commitFile holds it, so no
// other commit records the old bytes in between.
func (f *Files) replaceLost(ctx context.Context, g target, generation, offset int64, upload, name string) (any, error) {
	var out fileState
	var key string
	err := f.holdingRow(ctx, g, transcriptMediaType, func(tx pgx.Tx, s fileState) error {
		c, err := chunkAt(ctx, tx, s.ID, generation, offset)
		if err != nil {
			return err
		}
		if c != nil {
			return chunkDiffers() // recorded since: the client reads the state again
		}
		if err := next(s, generation, offset); err != nil {
			return err
		}
		// Another file's row can name this key only by a fault, and replacing the object would then
		// change that file's bytes.
		var named bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_session_file_chunks WHERE blob_key = $1)`,
			name).Scan(&named); err != nil {
			return err
		}
		committed, err := f.Blobs.CommitNamed(ctx, g.uploader(), blobstore.FleetKinds, upload, name, !named)
		if err != nil {
			return err
		}
		slog.InfoContext(ctx, "a transcript chunk replaced the object that a lost commit left at its key",
			"session", g.session, "generation", generation, "offset", offset)
		key = committed.Key
		out, err = recordChunk(ctx, tx, g, s, generation, offset, committed)
		return err
	})
	if err != nil {
		return nil, err
	}
	f.afterCommit(ctx, g.session, g.path, key, out.Generation, out.UploadedBytes)
	return out, nil
}

// fileInsertLockTimeout bounds each lock wait that a commit in holdingRow can still have: the insert of
// its row when the row is gone (its begin made it) and another transaction inserts the same
// row, and the FOR KEY SHARE reads of its machine (owns) and of its session's owner. The row
// itself is taken FOR UPDATE NOWAIT, so a commit never waits for another commit of the same
// file. Any of these waits past it is a 409 file-busy.
const fileInsertLockTimeout = "1s"

// FileCommitSlots caps the commits in holdingRow that run at once in this process: a file's, and a
// transcript chunk's that replaces a lost commit's object (replaceLost). A commit holds a
// pool connection and the file's row lock while the store writes the object, and the store's
// record takes a second connection from the same pool (poolMax in main.go). One slot keeps
// file commits to two connections, so a burst of commits, to one path or to many, never
// takes the whole pool. A commit waits for its slot without a connection, and it holds the
// slot only while it owns its row: a row that another commit holds is a 409 file-busy at
// once, so one busy path never keeps the slot from other paths.
var FileCommitSlots = make(chan struct{}, 1)

// FileCommitWait is how long a file's commit waits for a slot in FileCommitSlots. A commit
// that gets none is a 409 file-busy, as one whose row another commit holds. It is a
// var so that a test can make it short; a test sets it before its server starts.
var FileCommitWait = 5 * time.Second

// fileBusy is the 409 of a commit in holdingRow that another transaction kept waiting: a commit of
// the same file (its row), any file's commit on this server (the slot), or another write past
// fileInsertLockTimeout (its machine, its session's owner or its new row). The upload stays
// good to commit again.
func fileBusy(detail string) error {
	return httpx.WithReason(http.StatusConflict, detail, "file-busy")
}

const (
	fileRowBusy  = "another commit of that file is running: commit the upload again"
	fileSlotBusy = "another file commit is running on this server: commit the upload again"
	// A lock_timeout (fileInsertLockTimeout): a write to the file's machine, its session's
	// owner or its new row kept the commit waiting.
	fileLockBusy = "another write kept the commit waiting: commit the upload again"
)

// commitFile stores a file's upload at its key, over the bytes there, and records it as the
// file's bytes, its size and its media type. One transaction holds the file's row FOR UPDATE
// from before the overwrite until the row's update commits. There is one row per (session,
// path), and one key (FileName) too, so two commits to one file never interleave: the
// object, its store_blobs row and file_sha256 end as one commit's. A commit that waits longer
// than FileCommitWait for a slot, or whose row another commit holds, is a 409 file-busy, and
// the upload stays good to commit again. When
// the update fails after the overwrite, the row keeps the old SHA-256, so the next begin of
// the new bytes is not answered recorded, and the upload runs again.
func (f *Files) commitFile(ctx context.Context, g target, upload string) (any, error) {
	var out fileState
	// A row made here takes the upload's media type below, in this transaction.
	err := f.holdingRow(ctx, g, "application/octet-stream", func(tx pgx.Tx, s fileState) error {
		committed, err := f.Blobs.CommitNamed(ctx, g.uploader(), blobstore.FleetKinds, upload,
			FileName(g.session, g.path), true)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_session_files SET machine_id = $2,
				generation = CASE WHEN file_sha256 IS DISTINCT FROM $3 THEN generation + 1 ELSE generation END,
				file_sha256 = $3, uploaded_bytes = $4, blob_key = $5, media_type = $6, updated_at = now()
			WHERE id = $1`, s.ID, g.machineID, committed.SHA256, committed.Size, committed.Key,
			committed.MediaType); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, stateSelect+` WHERE f.id = $1`, s.ID)
		if err != nil {
			return err
		}
		out, err = pgx.CollectExactlyOneRow(rows, scanState)
		return err
	})
	if err != nil {
		return nil, err
	}
	f.afterCommit(ctx, g.session, g.path, "", out.Generation, out.UploadedBytes)
	return out, nil
}

// holdingRow runs do in a transaction that holds the file's row FOR UPDATE, in one of
// FileCommitSlots. A slot not free within FileCommitWait, a row another commit holds and a lock
// waited for past fileInsertLockTimeout are each a 409 file-busy.
func (f *Files) holdingRow(ctx context.Context, g target, mediaType string, do func(tx pgx.Tx, s fileState) error) error {
	wait := time.NewTimer(FileCommitWait)
	defer wait.Stop()
	select {
	case FileCommitSlots <- struct{}{}:
		defer func() { <-FileCommitSlots }()
	case <-wait.C:
		return fileBusy(fileSlotBusy)
	case <-ctx.Done():
		return ctx.Err()
	}
	err := pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT set_config('lock_timeout', $1, true)", fileInsertLockTimeout); err != nil {
			return err
		}
		s, err := g.fileNowait(ctx, tx, mediaType)
		if err != nil {
			return err
		}
		if s.Kind != g.kind {
			return wrongKind()
		}
		return do(tx, s)
	})
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "55P03" {
		return fileBusy(fileLockBusy)
	}
	return err
}

// --- The reads ---------------------------------------------------------------------------

// readers are the persons whose machines' files the caller may read: a person signed in
// themselves, their `transcripts` token, or an anonymous caller acting as the principal the
// setting auth.PersonAnonymousAsSetting names (auth.FleetReader) reads that person's; a
// service reads those of the persons that granted its caller. Anyone else is a 403 not_granted.
func (f *Files) readers(ctx context.Context) ([]string, error) {
	if persons, ok := ctx.Value(letKey{}).([]string); ok {
		return persons, nil
	}
	c := auth.CallerOf(ctx)
	if reader := auth.FleetReader(c); reader != "" {
		return []string{reader}, nil
	}
	switch {
	case c.Kind == auth.KindService && c.Service != nil:
		rows, err := f.Pool.Query(ctx, `SELECT principal FROM fleet_transcript_grants WHERE caller = $1`, c.Service.Caller)
		if err != nil {
			return nil, err
		}
		principals, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return nil, err
		}
		if len(principals) > 0 {
			return principals, nil
		}
	}
	return nil, httpx.WithReason(http.StatusForbidden,
		"reading the fleet's transcripts needs their person, a transcripts token of theirs, or a service they granted",
		"not_granted")
}

// readable is the SQL that file f's machine is one of the persons $1's: a token of theirs owns
// it.
const readable = `EXISTS (SELECT 1 FROM fleet_session_owners o
	WHERE o.session_id = f.session_id AND o.principal = ANY($1))`

type fileInfo struct {
	Path          string    `json:"path"`
	Kind          string    `json:"kind"`
	MediaType     string    `json:"media_type"`
	MachineID     string    `json:"machine_id"`
	Generation    int64     `json:"generation"`
	UploadedBytes int64     `json:"uploaded_bytes"`
	FileSHA256    *string   `json:"file_sha256"`
	UpdatedAt     crud.Time `json:"updated_at"`
}

type sessionFiles struct {
	SessionID string     `json:"session_id"`
	Files     []fileInfo `json:"files"`
}

// sessions is a page of the sessions the caller may read, by session id after `after`, each
// with its files: `machine_id` and `session_id` narrow it, `updated_since` keeps only files
// changed since then (and sessions with one).
func (f *Files) sessions(r *http.Request) (any, error) {
	ctx := r.Context()
	principals, err := f.readers(ctx)
	if err != nil {
		return nil, err
	}
	q := r.URL.Query()
	limit, err := intParam(r, "limit", pageDefault2, 1, pageMax2)
	if err != nil {
		return nil, err
	}
	args := []any{principals}
	where := readable
	add := func(cond string, v any) {
		args = append(args, v)
		where += fmt.Sprintf(" AND "+cond, len(args))
	}
	params := crud.Params{"after": q.Get("after"), "session_id": q.Get("session_id"), "machine_id": q.Get("machine_id")}
	if params["after"] != "" {
		after, err := params.UUID("after")
		if err != nil {
			return nil, err
		}
		add("f.session_id > $%d::uuid", after)
	}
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
	if v := q.Get("updated_since"); v != "" {
		since, ok := crud.ParseTime(v)
		if !ok {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "updated_since"}, Msg: "Input should be a datetime"})
		}
		add("f.updated_at >= $%d", since)
	}
	args = append(args, limit+1)
	rows, err := f.Pool.Query(ctx, fmt.Sprintf(`WITH page AS (SELECT DISTINCT f.session_id FROM fleet_session_files f
			WHERE %s ORDER BY f.session_id LIMIT $%d)
		SELECT f.session_id::text, f.path, f.kind, f.media_type, f.machine_id, f.generation, f.uploaded_bytes,
			f.file_sha256, f.updated_at
		FROM fleet_session_files f JOIN page USING (session_id)
		WHERE %s ORDER BY f.session_id, f.path`, where, len(args), where), args...)
	if err != nil {
		return nil, err
	}
	type line struct {
		session string
		fileInfo
	}
	lines, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (line, error) {
		var (
			l  line
			at time.Time
		)
		err := row.Scan(&l.session, &l.Path, &l.Kind, &l.MediaType, &l.MachineID, &l.Generation, &l.UploadedBytes,
			&l.FileSHA256, &at)
		l.UpdatedAt = crud.Time(at)
		return l, err
	})
	if err != nil {
		return nil, err
	}
	out := []sessionFiles{}
	for _, l := range lines {
		if n := len(out); n == 0 || out[n-1].SessionID != l.session {
			out = append(out, sessionFiles{SessionID: l.session})
		}
		out[len(out)-1].Files = append(out[len(out)-1].Files, l.fileInfo)
	}
	more := int64(len(out)) > limit
	if more {
		out = out[:limit]
	}
	return map[string]any{"sessions": out, "more": more}, nil
}

// one is the readable file the request's session and ?path= name, else a 404.
func (f *Files) one(r *http.Request) (fileInfo, int64, string, *string, error) {
	return f.oneAt(r, r.URL.Query().Get("path"))
}

// oneAt is the readable file of the request's session at path, else a 404. An assistant's read names a
// path as it was shown it (pathShown).
func (f *Files) oneAt(r *http.Request, path string) (fileInfo, int64, string, *string, error) {
	ctx := r.Context()
	principals, err := f.readers(ctx)
	if err != nil {
		return fileInfo{}, 0, "", nil, err
	}
	session, err := crud.Params{"session_id": r.PathValue("session_id")}.UUID("session_id")
	if err != nil {
		return fileInfo{}, 0, "", nil, err
	}
	if byShown(ctx) {
		if path, err = f.pathShown(ctx, principals, session, path); err != nil {
			return fileInfo{}, 0, "", nil, err
		}
	} else if kindOf(path) == "" {
		return fileInfo{}, 0, "", nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "path"}, Msg: "Input should be a session file's path"})
	}
	var (
		info fileInfo
		id   int64
		at   time.Time
		key  *string
	)
	err = f.Pool.QueryRow(ctx, `SELECT f.id, f.path, f.kind, f.media_type, f.machine_id, f.generation,
			f.uploaded_bytes, f.file_sha256, f.updated_at, f.blob_key
		FROM fleet_session_files f WHERE `+readable+` AND f.session_id = $2 AND f.path = $3`, principals, session, path).
		Scan(&id, &info.Path, &info.Kind, &info.MediaType, &info.MachineID, &info.Generation, &info.UploadedBytes,
			&info.FileSHA256, &at, &key)
	if errors.Is(err, pgx.ErrNoRows) {
		return fileInfo{}, 0, "", nil, httpx.WithReason(http.StatusNotFound, "no file you may read is there", "unknown-file")
	}
	if err != nil {
		return fileInfo{}, 0, "", nil, err
	}
	info.UpdatedAt = crud.Time(at)
	return info, id, session, key, nil
}

type part struct {
	Offset int64  `json:"offset"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
	Key    string `json:"key"`
	key    string
}

func (f *Files) parts(ctx context.Context, id, generation int64) ([]part, error) {
	rows, err := f.Pool.Query(ctx, `SELECT byte_offset, size, sha256, blob_key FROM fleet_session_file_chunks
		WHERE file_id = $1 AND generation = $2 ORDER BY byte_offset`, id, generation)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (part, error) {
		var p part
		err := row.Scan(&p.Offset, &p.Size, &p.SHA256, &p.key)
		p.Key = p.key
		return p, err
	})
}

func storeFailed(ctx context.Context, err error) error {
	switch {
	case errors.Is(err, blobstore.ErrNotConfigured):
		return httpx.WithReason(http.StatusServiceUnavailable, "the fleet's files are read from an S3 store only", "not_configured")
	case errors.Is(err, blobstore.ErrBlobNotFound):
		slog.ErrorContext(ctx, "a fleet file's blob is missing from the store")
		return httpx.WithReason(http.StatusInternalServerError, "a part of the file is missing from the store", "part-missing")
	}
	return err
}

// urls is a short-lived presigned GET (10 minutes) of each object of one file: a
// transcript's chunks of its current generation, in order, or a file's one object. The URLs
// are bearer credentials for those objects.
func (f *Files) urls(r *http.Request) (any, error) {
	ctx := r.Context()
	info, id, session, key, err := f.one(r)
	if err != nil {
		return nil, err
	}
	var parts []part
	if info.Kind == "transcript" {
		if parts, err = f.parts(ctx, id, info.Generation); err != nil {
			return nil, err
		}
	} else if key != nil && info.FileSHA256 != nil {
		parts = []part{{Size: info.UploadedBytes, SHA256: *info.FileSHA256, Key: *key, key: *key}}
	}
	type signed struct {
		part
		URL       string    `json:"url"`
		ExpiresAt crud.Time `json:"expires_at"`
	}
	out := []signed{}
	for _, p := range parts {
		url, expires, err := f.Blobs.PresignGet(ctx, p.key, urlTTL,
			blobstore.Served{ContentType: servedType(info), Disposition: "attachment"})
		if err != nil {
			return nil, storeFailed(ctx, err)
		}
		out = append(out, signed{part: p, URL: url, ExpiresAt: crud.Time(expires)})
	}
	return map[string]any{"session_id": session, "file": info, "objects": out}, nil
}

// inertTypes are the media types a file is served as: none runs script in a browser. Any
// other type is stored as fleetd gave it but served as application/octet-stream (#8612's
// security review: the bytes are other sessions' and tools' text, on the API's origin).
var inertTypes = map[string]bool{
	"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true, "text/plain": true,
	"application/json": true, "application/x-ndjson": true, "application/pdf": true,
}

// servedType is the type a file's bytes are served as: a transcript's is JSONL, a file's its
// own only when inert.
func servedType(info fileInfo) string {
	if info.Kind == "transcript" {
		return transcriptMediaType
	}
	if inertTypes[info.MediaType] {
		return info.MediaType
	}
	return "application/octet-stream"
}

// inert sets the headers that keep a served file from running on the API's origin: an
// attachment, a sandbox with no sources, and no sniffing.
func inert(h http.Header, info fileInfo) {
	h.Set("Content-Type", servedType(info))
	h.Set("Content-Disposition", "attachment")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
}

// content streams one file's bytes with its media type: a transcript's current generation
// from ?offset= (0 by default; 416 past what core holds), each object checked against its
// SHA-256 as it is read. X-Fleet-Generation names the generation, so a consumer that follows
// a transcript knows when it started over. A failure after the first byte ends the response.
func (f *Files) content(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	fail := func(err error) {
		var p *httpx.Problem
		if !errors.As(err, &p) {
			slog.ErrorContext(ctx, "reading a fleet file failed", "err", err)
			p = &httpx.Problem{Status: http.StatusInternalServerError, Detail: "reading the file failed"}
		}
		httpx.WriteProblem(w, r, p)
	}
	info, id, _, key, err := f.one(r)
	if err != nil {
		fail(err)
		return
	}
	from, err := intParam(r, "offset", 0, 0, offsetMax)
	if err != nil {
		fail(err)
		return
	}
	var parts []part
	if info.Kind == "transcript" {
		if parts, err = f.parts(ctx, id, info.Generation); err != nil {
			fail(err)
			return
		}
	} else {
		if from != 0 {
			fail(httpx.Invalid(httpx.Issue{Loc: []string{"query", "offset"}, Msg: "a file is read whole"}))
			return
		}
		if key != nil {
			parts = []part{{Size: info.UploadedBytes, key: *key}}
		}
	}
	if from > info.UploadedBytes {
		fail(httpx.WithReason(http.StatusRequestedRangeNotSatisfiable,
			fmt.Sprintf("the transcript holds %d bytes", info.UploadedBytes), "offset-past-end"))
		return
	}
	h := w.Header()
	inert(h, info)
	h.Set("Cache-Control", "private, no-store")
	h.Set("Content-Length", strconv.FormatInt(info.UploadedBytes-from, 10))
	h.Set("X-Fleet-Generation", strconv.FormatInt(info.Generation, 10))
	started := false
	for _, p := range parts {
		if p.Offset+p.Size <= from {
			continue
		}
		body, _, err := f.Blobs.OpenKey(ctx, p.key)
		if err != nil {
			if !started {
				for _, name := range []string{"Content-Length", "X-Fleet-Generation", "Content-Type", "Content-Disposition"} {
					h.Del(name)
				}
				fail(storeFailed(ctx, err))
				return
			}
			panic(http.ErrAbortHandler)
		}
		if !started {
			w.WriteHeader(http.StatusOK)
			started = true
		}
		var reader io.Reader = body
		if skip := from - p.Offset; skip > 0 {
			if _, err := io.CopyN(io.Discard, body, skip); err != nil {
				body.Close()
				panic(http.ErrAbortHandler)
			}
		}
		_, err = io.Copy(w, reader)
		body.Close()
		if err != nil {
			if ctx.Err() == nil {
				slog.ErrorContext(ctx, "a fleet file's object broke off", "err", err)
			}
			panic(http.ErrAbortHandler)
		}
	}
	if !started {
		w.WriteHeader(http.StatusOK)
	}
}

// --- A person's own routes ---------------------------------------------------------------

// person is the caller's principal when the caller passes the class "person" (auth.PassesPerson:
// a person signed in themselves, or, on a route that sets auth.Route.PersonAlso, a caller the
// setting auth.PersonAlsoSetting names), else auth.NotAPersonRefusal, in any SCADBUDDY_AUTH_MODE.
func person(ctx context.Context) (string, error) {
	if !auth.PassesPerson(ctx) {
		return "", auth.NotAPersonRefusal()
	}
	return auth.CallerOf(ctx).Principal, nil
}

// archive sets or clears ScadBuddy's archive mark on a session's row on one of the person's
// machines: {archived: bool, when_ended?: bool}. A live session PUT clears the mark (registry.go putSession).
func (f *Files) archive(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	params := crud.Params{"machine_id": r.PathValue("machine_id"), "session_id": r.PathValue("session_id")}
	return f.setArchived(r, params, principal, func(ctx context.Context, tx pgx.Tx, machineID string) error {
		return machineOf(ctx, tx, machineID, principal)
	})
}

// machineOf is noSuchHost unless a token of the person registered the machine.
func machineOf(ctx context.Context, tx pgx.Tx, machineID, principal string) error {
	var mine bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_machines m
			JOIN personal_access_tokens k ON k.id = m.token_id
			WHERE m.id = $1 AND k.principal = $2)`, machineID, principal).Scan(&mine); err != nil {
		return err
	}
	if !mine {
		return noSuchHost()
	}
	return nil
}

// refresh asks one of the person's machines to compare a session's files with core's now and to
// send what core lacks, ahead of the other ended sessions (archive_push.go). The session may be
// live or ended, archived or not, or one whose uploads the retention deleted. It replaces an
// earlier push of the session, and the answer's `push` says where the new one stands.
func (f *Files) refresh(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	params := crud.Params{"machine_id": r.PathValue("machine_id"), "session_id": r.PathValue("session_id")}
	machineID, err := params.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	session, err := params.UUID("session_id")
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	key := hostKey{session, machineID}
	var push *archivePush
	err = pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		if err := machineOf(ctx, tx, machineID, principal); err != nil {
			return err
		}
		var one int
		err := tx.QueryRow(ctx, `SELECT 1 FROM fleet_session_hosts
			WHERE session_id = $1 AND machine_id = $2 FOR UPDATE`, session, machineID).Scan(&one)
		if errors.Is(err, pgx.ErrNoRows) {
			return noSuchHost()
		}
		if err != nil {
			return err
		}
		if err := askPush(ctx, tx, session, machineID); err != nil {
			return err
		}
		pushes, err := pushesOf(ctx, tx, []hostKey{key})
		push = pushes[key]
		return err
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"session_id": session, "machine_id": machineID, "push": push}, nil
}

const (
	endedDefault = 50
	endedMax     = 200
	// endedWords is how many words of `q` an ended-sessions read takes.
	endedWords = 16
)

// endedSession is an ended session on one of the person's machines. A session that ended on two
// machines is two rows, because each has its own archive mark.
type endedSession struct {
	SessionID string  `json:"session_id"`
	MachineID string  `json:"machine_id"`
	Hostname  string  `json:"hostname"`
	Name      *string `json:"name"`
	Summary   *string `json:"summary"`
	Cwd       *string `json:"cwd"`
	GitBranch *string `json:"git_branch"`
	// Entrypoint is what ran it last: cli, or a program (sdk-cli), which may open it again itself.
	Entrypoint *string    `json:"entrypoint"`
	LastSeen   crud.Time  `json:"last_seen"`
	ArchivedAt *crud.Time `json:"archived_at"`
	// Push is where the push of the session's files stands (archive_push.go); null when none was
	// asked for.
	Push *archivePush `json:"push"`
	// Uploads is how many of the session's files are only on the machine (unsent.go).
	Uploads *sessionUploads `json:"uploads"`
}

// ended is up to `limit` ended sessions of the person's machines (the ones `archive` takes), and
// whether more wait: with ?archived=true the archived ones, the latest archived first, else the
// others, the most recently seen first. `machine_id` keeps one machine's (#11414). `q` keeps the ones
// whose id, name, summary, repository, directory, branch or machine holds every word of it, in both
// lists unless `archived` names one (#11597). `unsent` counts the archived ones whose files are
// still not all sent (unsentPushes), whichever list is read, and `counts` how many of each kind the
// machine and the words leave.
func (f *Files) ended(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	limit, err := intParam(r, "limit", endedDefault, 1, endedMax)
	if err != nil {
		return nil, err
	}
	archived, err := queryBool(r, "archived")
	if err != nil {
		return nil, err
	}
	query := r.URL.Query()
	machineID := query.Get("machine_id")
	if machineID != "" && !machinePattern.MatchString(machineID) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "machine_id"}, Msg: "Input should be a fleet machine's id"})
	}
	text := query.Get("q")
	if !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "q"}, Msg: "Input should be text"})
	}
	words := strings.Fields(strings.ToLower(text))
	if len(words) > endedWords {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "q"}, Msg: fmt.Sprintf("Input should have at most %d words", endedWords)})
	}
	both := len(words) > 0 && !query.Has("archived")
	rows, err := f.Pool.Query(r.Context(), `SELECT h.session_id::text, h.machine_id, m.hostname, h.name, o.summary,
			h.cwd, h.git_branch, h.entrypoint, h.last_seen, h.archived_at
		`+endedFrom+` AND ($6 OR (h.archived_at IS NOT NULL) = $4)
		ORDER BY CASE WHEN $6 THEN h.last_seen ELSE h.archived_at END DESC NULLS LAST, h.last_seen DESC, h.session_id, h.machine_id
		LIMIT $5`, principal, machineID, words, archived, limit+1, both)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (endedSession, error) {
		var (
			s    endedSession
			seen time.Time
			at   *time.Time
		)
		err := row.Scan(&s.SessionID, &s.MachineID, &s.Hostname, &s.Name, &s.Summary, &s.Cwd, &s.GitBranch, &s.Entrypoint, &seen, &at)
		s.LastSeen, s.ArchivedAt = crud.Time(seen), crud.TimeOf(at)
		return s, err
	})
	if err != nil {
		return nil, err
	}
	more := int64(len(list)) > limit
	if more {
		list = list[:limit]
	}
	if list == nil {
		list = []endedSession{}
	}
	keys := make([]hostKey, len(list))
	for i, s := range list {
		keys[i] = hostKey{s.SessionID, s.MachineID}
	}
	pushes, err := pushesOf(r.Context(), f.Pool, keys)
	if err != nil {
		return nil, err
	}
	uploads, err := uploadsOf(r.Context(), f.Pool, keys)
	if err != nil {
		return nil, err
	}
	for i, k := range keys {
		list[i].Push, list[i].Uploads = pushes[k], uploads[k]
	}
	unsent, err := unsentPushes(r.Context(), f.Pool, principal, machineID)
	if err != nil {
		return nil, err
	}
	counts, err := f.endedCounts(r.Context(), principal, machineID, words)
	if err != nil {
		return nil, err
	}
	return map[string]any{"sessions": list, "more": more, "unsent": unsent, "counts": counts}, nil
}

// endedFrom is the ended sessions on the machines of the person $1: on machine $2 alone unless it is
// empty, and only the ones that hold every word of $3.
const endedFrom = `FROM fleet_session_hosts h
		JOIN fleet_session_owners o ON o.session_id = h.session_id
		JOIN fleet_machines m ON m.id = h.machine_id
		JOIN personal_access_tokens k ON k.id = m.token_id
		WHERE NOT h.live AND k.principal = $1
			AND ($2::text = '' OR h.machine_id = $2)
			AND NOT EXISTS (SELECT 1 FROM unnest($3::text[]) word WHERE position(word IN lower(concat_ws(E'\n',
				h.session_id, h.name, o.summary, h.git_remote, h.cwd, h.git_branch, m.hostname))) = 0)`

// endedCounts is how many ended sessions the machine and the words leave, archived or not, for the
// Fleet page's filters (#11662).
func (f *Files) endedCounts(ctx context.Context, principal, machineID string, words []string) (map[string]int64, error) {
	var open, archived int64
	err := f.Pool.QueryRow(ctx, `SELECT count(*) FILTER (WHERE h.archived_at IS NULL), count(h.archived_at) `+endedFrom,
		principal, machineID, words).Scan(&open, &archived)
	return map[string]int64{"open": open, "archived": archived}, err
}

// archiveOwn is archive for the machine's own fleetd (`fleetd archive` and `fleetd unarchive`,
// #11410): it reaches only the rows of the machine the caller registered, and archived_by is
// the token's person.
func (f *Files) archiveOwn(r *http.Request, p crud.Params) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	return f.setArchived(r, p, own.principal, func(ctx context.Context, tx pgx.Tx, machineID string) error {
		return owns(ctx, tx, machineID, own)
	})
}

func noSuchHost() error {
	return httpx.WithReason(http.StatusNotFound, "none of your machines has that session", "unknown-session")
}

// setArchived sets or clears the mark for `by`, once `may` lets the caller write the machine's
// rows. It refuses to archive a session that still runs on the machine (409 session-live): the
// mark puts away a finished session and stops nothing. With {when_ended: true} it keeps the ask
// instead, and the session is archived once it ends there (archive_ask.go): the answer's
// `archive_asked_at` says since when. Clearing is never refused, and ends an ask too.
// Setting it asks the machine for the session's unsent files, again when it was set already
// (archive_push.go); the answer's `push` says where that stands.
func (f *Files) setArchived(r *http.Request, params crud.Params, by string,
	may func(context.Context, pgx.Tx, string) error) (any, error) {
	machineID, err := params.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	session, err := params.UUID("session_id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "archived", "when_ended")
	if err != nil {
		return nil, err
	}
	archived, whenEnded := b.RequiredBool("archived"), b.Bool("when_ended", false)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var (
		at, asked *time.Time
		push      *archivePush
	)
	err = pgx.BeginFunc(ctx, f.Pool, func(tx pgx.Tx) error {
		if err := may(ctx, tx, machineID); err != nil {
			return err
		}
		var live bool
		err := tx.QueryRow(ctx, `SELECT live FROM fleet_session_hosts
			WHERE session_id = $1 AND machine_id = $2 FOR UPDATE`, session, machineID).Scan(&live)
		if errors.Is(err, pgx.ErrNoRows) {
			return noSuchHost()
		}
		if err != nil {
			return err
		}
		asks, err := archiveAsks(ctx, tx)
		if err != nil {
			return err
		}
		if archived && live && whenEnded {
			if !asks {
				return notMigrated()
			}
			return tx.QueryRow(ctx, `UPDATE fleet_session_hosts h SET
					archive_asked_at = COALESCE(h.archive_asked_at, now()),
					archive_asked_by = COALESCE(h.archive_asked_by, $3), updated_at = now()
				WHERE h.session_id = $1 AND h.machine_id = $2
				RETURNING h.archive_asked_at`, session, machineID, by).Scan(&asked)
		}
		if archived && live {
			return httpx.WithReason(http.StatusConflict,
				"that session still runs on that machine: end it first, then archive it", "session-live")
		}
		if !archived {
			if err := endArchivePush(ctx, tx, session, machineID); err != nil {
				return err
			}
			if asks {
				if _, err := tx.Exec(ctx, `UPDATE fleet_session_hosts SET archive_asked_at = NULL, archive_asked_by = NULL
					WHERE session_id = $1 AND machine_id = $2`, session, machineID); err != nil {
					return err
				}
			}
		}
		if !archived {
			// Taken out of the archive by hand, it stays out until it runs again (auto_archive.go).
			keeps, err := keepsUnarchived(ctx, tx)
			if err != nil {
				return err
			}
			if keeps {
				if _, err := tx.Exec(ctx, `UPDATE fleet_session_hosts SET unarchived_at = now()
					WHERE session_id = $1 AND machine_id = $2 AND NOT live`, session, machineID); err != nil {
					return err
				}
			}
		}
		if err := tx.QueryRow(ctx, `UPDATE fleet_session_hosts h SET
				archived_at = CASE WHEN $3 THEN COALESCE(h.archived_at, now()) END,
				archived_by = CASE WHEN $3 THEN COALESCE(h.archived_by, $4) END,
				updated_at = now()
			WHERE h.session_id = $1 AND h.machine_id = $2
			RETURNING h.archived_at`, session, machineID, archived, by).Scan(&at); err != nil || !archived {
			return err
		}
		if err := askPush(ctx, tx, session, machineID); err != nil {
			return err
		}
		key := hostKey{session, machineID}
		pushes, err := pushesOf(ctx, tx, []hostKey{key})
		push = pushes[key]
		return err
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"session_id": session, "machine_id": machineID, "archived": at != nil,
		"archived_at": crud.TimeOf(at), "archive_asked_at": crud.TimeOf(asked), "push": push}, nil
}

// archivePushOwn is where the push of one session stands, for the machine's own fleetd: what
// `fleetd archive` waits for. {push: null} when none was asked for or the mark was cleared.
func (f *Files) archivePushOwn(r *http.Request, p crud.Params) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	machineID, err := p.Match("machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	session, err := p.UUID("session_id")
	if err != nil {
		return nil, err
	}
	key := hostKey{session, machineID}
	var push *archivePush
	err = pgx.BeginFunc(r.Context(), f.Pool, func(tx pgx.Tx) error {
		if err := owns(r.Context(), tx, machineID, own); err != nil {
			return err
		}
		pushes, err := pushesOf(r.Context(), tx, []hostKey{key})
		push = pushes[key]
		return err
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"push": push}, nil
}

// grants are the services the person lets read their machines' files.
func (f *Files) grants(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	rows, err := f.Pool.Query(r.Context(), `SELECT caller, created_at FROM fleet_transcript_grants
		WHERE principal = $1 ORDER BY caller`, principal)
	if err != nil {
		return nil, err
	}
	type grant struct {
		Caller    string    `json:"caller"`
		CreatedAt crud.Time `json:"created_at"`
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (grant, error) {
		var (
			g  grant
			at time.Time
		)
		err := row.Scan(&g.Caller, &at)
		g.CreatedAt = crud.Time(at)
		return g, err
	})
	if err != nil {
		return nil, err
	}
	if list == nil {
		list = []grant{}
	}
	return map[string]any{"grants": list}, nil
}

func callerParam(r *http.Request) (string, error) {
	return crud.Params{"caller": r.PathValue("caller")}.Match("caller", callerPattern)
}

// grant lets the service caller read the person's machines' files (idempotent).
func (f *Files) grant(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	caller, err := callerParam(r)
	if err != nil {
		return nil, err
	}
	if caller == RotatorCaller {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity, "fleetd writes the files and never reads them", "write-only")
	}
	if _, err := f.Pool.Exec(r.Context(), `INSERT INTO fleet_transcript_grants (principal, caller) VALUES ($1, $2)
		ON CONFLICT DO NOTHING`, principal, caller); err != nil {
		return nil, err
	}
	return map[string]any{"caller": caller, "granted": true}, nil
}

// revoke takes the grant back (idempotent).
func (f *Files) revoke(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	caller, err := callerParam(r)
	if err != nil {
		return nil, err
	}
	if _, err := f.Pool.Exec(r.Context(), `DELETE FROM fleet_transcript_grants WHERE principal = $1 AND caller = $2`,
		principal, caller); err != nil {
		return nil, err
	}
	return map[string]any{"caller": caller, "granted": false}, nil
}
