package fleet

// What a session said and did, for the agent service's tools (#11773). The agent serves many principals
// with one credential, so each read names the one that asks in `on_behalf_of` and covers only the
// persons who let that principal search and read their sessions (fleet_search_readers, letBy), as the search
// does; a grant to the service itself (fleet_transcript_grants) does not count here. The reads are the page's own
// handlers. What they answer leaves out the session's logins, and each of its texts is redacted or, when
// a credential could hide in it, withheld (safe), before anything is cut from it. No read filters by a
// text: a match on what the answer redacts would tell the asker what it holds. So a query parameter
// that a read does not name here is refused.
//
// With `unredacted=true` a read redacts and withholds nothing (#11815): a person can always see what
// their sessions hold. The agent service sends it only for a call that a person approved
// (agent/src/tools/pinnedOutward.ts).

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// fileTextMax is the largest session file read as text: it is redacted whole, since a part could
	// begin inside a credential.
	fileTextMax = 4 << 20
	// filePageMax is the most characters of a file's text in one answer.
	filePageMax = 32 << 10
)

// letKey is the context's key of the persons whose sessions an assistant's read covers (readers).
type letKey struct{}

// rawKey is the context's key of whether a read shows its texts as they are.
type rawKey struct{}

func unredacted(ctx context.Context) bool {
	on, _ := ctx.Value(rawKey{}).(bool)
	return on
}

// byShown is whether a read is an assistant's that redacts, so it names a path as it was shown it.
func byShown(ctx context.Context) bool {
	_, let := ctx.Value(letKey{}).([]string)
	return let && !unredacted(ctx)
}

// asAsked is r with what its `unredacted` asks for.
func asAsked(r *http.Request) (*http.Request, error) {
	on, err := queryBool(r, "unredacted")
	if err != nil || !on {
		return r, err
	}
	return r.WithContext(context.WithValue(r.Context(), rawKey{}, true)), nil
}

// unredactable is read with the query's `unredacted`.
func unredactable(read func(*http.Request) (any, error)) func(*http.Request) (any, error) {
	return func(r *http.Request) (any, error) {
		r, err := asAsked(r)
		if err != nil {
			return nil, err
		}
		return read(r)
	}
}

// AssistantReads are the agent's reads, under /api/v1/internal/crud/agent. Each takes `on_behalf_of`
// beside the page route's query.
func (f *Files) AssistantReads() []crud.Route {
	session := "/fleet/sessions/{session_id}/"
	return []crud.Route{
		{Method: "GET", Path: session + "events", Handle: f.let(f.events, "path", "after", "before", "limit")},
		{Method: "GET", Path: session + "touches", Handle: f.let(f.touchesNoLogin)},
		{Method: "GET", Path: session + "edits", Handle: f.let(f.edits, "file")},
		{Method: "GET", Path: session + "files", Handle: f.let(f.sessionFiles)},
		{Method: "GET", Path: session + "file", Handle: f.let(f.fileText, "path", "offset")},
		{Method: "GET", Path: session + "chats", Handle: f.let(f.sessionChats)},
		{Method: "GET", Path: session + "chat", Handle: f.let(f.sessionChat, "direct", "before", "limit")},
		{Method: "GET", Path: "/fleet/ended-sessions", Handle: f.let(f.endedOfEach, "archived", "machine_id", "limit")},
	}
}

// let runs a read for the persons who let its asker, with the query parameters it takes.
func (f *Files) let(read func(*http.Request) (any, error), takes ...string) func(*http.Request, crud.Params) (any, error) {
	return func(r *http.Request, p crud.Params) (any, error) {
		persons, err := f.letBy(r)
		if err != nil {
			return nil, err
		}
		for name := range r.URL.Query() {
			if name != "on_behalf_of" && name != "unredacted" && !slices.Contains(takes, name) {
				return nil, badQuery(name, "Extra inputs are not permitted")
			}
		}
		if r, err = asAsked(r.WithContext(context.WithValue(r.Context(), letKey{}, persons))); err != nil {
			return nil, err
		}
		for name, v := range p {
			r.SetPathValue(name, v)
		}
		got, err := read(r)
		if err != nil || unredacted(r.Context()) {
			return got, err
		}
		raw, err := json.Marshal(got)
		if err != nil {
			return nil, err
		}
		var answer any
		numbers := json.NewDecoder(bytes.NewReader(raw))
		numbers.UseNumber()
		if err := numbers.Decode(&answer); err != nil {
			return nil, err
		}
		return safe(answer), nil
	}
}

// Withheld is what a text becomes that holds a character no page shows.
const Withheld = "[withheld: it holds control or invisible characters, which can hide a credential]"

// safe is a decoded JSON value with each text redacted. A text with a character that does not show is
// withheld whole: it can stand inside a credential, whose shape Redact then does not know.
func safe(v any) any {
	switch v := v.(type) {
	case string:
		return shownText(v)
	case []any:
		for i := range v {
			v[i] = safe(v[i])
		}
	case map[string]any:
		for k := range v {
			v[k] = safe(v[k])
		}
	}
	return v
}

// shownText is a whole text as an assistant's read shows it.
func shownText(text string) string {
	if hides(text) {
		return Withheld
	}
	return Redact(text)
}

func hides(text string) bool {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	return unseen(text) != 0 || strings.ContainsFunc(text, func(c rune) bool {
		return c != '\n' && c != '\t' && unicode.IsControl(c)
	})
}

// parseFor is ParseLine, which redacts each text and then cuts it. For an assistant's read a text that
// hides something is withheld first, while it is whole: a cut could take away what shows that it hides.
func parseFor(ctx context.Context, raw []byte, cursor string) Parsed {
	if unredacted(ctx) {
		return parseLine(raw, cursor, func(text string) string { return text })
	}
	if _, let := ctx.Value(letKey{}).([]string); let {
		var line any
		numbers := json.NewDecoder(bytes.NewReader(raw))
		numbers.UseNumber()
		if numbers.Decode(&line) != nil {
			return Parsed{}
		}
		var err error
		if raw, err = json.Marshal(withheld(line)); err != nil {
			return Parsed{}
		}
	}
	return ParseLine(raw, cursor)
}

// withheld is a decoded JSON value with each text that hides something replaced by Withheld.
func withheld(v any) any {
	switch v := v.(type) {
	case string:
		if hides(v) {
			return Withheld
		}
	case []any:
		for i := range v {
			v[i] = withheld(v[i])
		}
	case map[string]any:
		for k := range v {
			v[k] = withheld(v[k])
		}
	}
	return v
}

// shownPreview is a channel's last text as shown, cut to chatPreview characters.
func shownPreview(ctx context.Context, text string) string {
	if !unredacted(ctx) {
		text = shownText(text)
	}
	r := []rune(text)
	return string(r[:min(len(r), chatPreview)])
}

// editSourcesShown are the transcripts that edited a file whose path an assistant's read shows as file.
// The path itself is not compared, or a guess of what is redacted in it would be confirmed.
func (f *Files) editSourcesShown(ctx context.Context, session, file string) ([]string, error) {
	type touched struct {
		Path    string
		Sources []string
	}
	list, err := queryAll(ctx, f.Pool, pgx.RowToStructByPos[touched], `SELECT path, sources FROM fleet_session_touches
		WHERE session_id = $1 AND tool IN ('Edit', 'MultiEdit', 'Write', 'NotebookEdit')`, session)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, t := range list {
		if shownText(t.Path) == file {
			out = append(out, t.Sources...)
		}
	}
	slices.Sort(out)
	return slices.Compact(out), nil
}

// pathShown is the path of the session's file that a read shows as shown (shownText), so a path that
// holds a credential is read by what the asker saw, and a guess at the credential finds nothing. Two files
// shown alike are a 409.
func (f *Files) pathShown(ctx context.Context, principals []string, session, shown string) (string, error) {
	paths, err := queryAll(ctx, f.Pool, pgx.RowTo[string],
		`SELECT f.path FROM fleet_session_files f WHERE `+readable+` AND f.session_id = $2`, principals, session)
	if err != nil {
		return "", err
	}
	paths = slices.DeleteFunc(paths, func(path string) bool { return shownText(path) != shown })
	switch len(paths) {
	case 0:
		return "", httpx.WithReason(http.StatusNotFound, "no file you may read is there", "unknown-file")
	case 1:
		return paths[0], nil
	}
	return "", httpx.WithReason(http.StatusConflict,
		"more than one file reads as that path once its credentials are redacted: ask with unredacted", "ambiguous-path")
}

// touchesNoLogin is touches without the hosts' logins and the login directories they moved between.
func (f *Files) touchesNoLogin(r *http.Request) (any, error) {
	got, err := f.touches(r)
	if err != nil {
		return nil, err
	}
	out := got.(map[string]any)
	hosts := []map[string]any{}
	for _, h := range out["hosts"].([]hostRow) {
		hosts = append(hosts, map[string]any{"machine_id": h.MachineID, "hostname": h.Hostname, "cwd": h.Cwd,
			"worktree_root": h.WorktreeRoot, "git_remote": h.GitRemote, "git_branch": h.GitBranch, "git_head": h.GitHead,
			"in_tmux": h.TmuxPane != nil, "status": h.Status, "live": h.Live, "archived_at": h.ArchivedAt, "uploads": h.Uploads,
			"first_seen": h.FirstSeen, "last_seen": h.LastSeen})
	}
	out["hosts"] = hosts
	return out, nil
}

// sessionFiles are the session's files, with none of their bytes.
func (f *Files) sessionFiles(r *http.Request) (any, error) {
	if _, err := f.readableSession(r); err != nil {
		return nil, err
	}
	q := r.URL.Query()
	q.Set("session_id", r.PathValue("session_id"))
	r = r.Clone(r.Context())
	r.URL.RawQuery = q.Encode()
	return f.sessions(r)
}

// fileText is a session file's text, `?path=`, redacted: up to filePageMax characters from the
// character `offset` on. A transcript is read by its events, and a file that is no text not at all.
// Unredacted, any file is read (fileAsIs).
func (f *Files) fileText(r *http.Request) (any, error) {
	info, id, session, key, err := f.one(r)
	if err != nil {
		return nil, err
	}
	if unredacted(r.Context()) {
		return f.fileAsIs(r, info, id, session, key)
	}
	offset, err := intParam(r, "offset", 0, 0, fileTextMax)
	if err != nil {
		return nil, err
	}
	if info.Kind == "transcript" {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "path"}, Msg: "a transcript is read by its events"})
	}
	if info.UploadedBytes > fileTextMax {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity, "that file is too large to read as text", "file-too-large")
	}
	var raw []byte
	if key != nil {
		body, _, err := f.Blobs.OpenKey(r.Context(), *key)
		if err != nil {
			return nil, storeFailed(r.Context(), err)
		}
		defer body.Close()
		if raw, err = io.ReadAll(body); err != nil {
			return nil, storeFailed(r.Context(), err)
		}
	}
	// The whole file decides: a page of it may not hold the character that hides a credential.
	whole := strings.TrimPrefix(string(raw), "\ufeff")
	if !utf8.ValidString(whole) || hides(whole) {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity,
			"that file is no plain text: it holds bytes, or control or invisible characters, that a page does not show", "not-text")
	}
	text := []rune(Redact(whole))
	from := min(int(offset), len(text))
	to := min(from+filePageMax, len(text))
	var next *int
	if to < len(text) {
		next = &to
	}
	return map[string]any{"session_id": session, "path": info.Path, "media_type": info.MediaType,
		"text": string(text[from:to]), "characters": len(text), "next": next}, nil
}

// fileAsIs is up to filePageMax bytes of a session file of any size, or of a transcript as it is stored,
// from the byte `offset` on. Bytes that are no UTF-8 read as U+FFFD.
func (f *Files) fileAsIs(r *http.Request, info fileInfo, id int64, session string, key *string) (any, error) {
	ctx := r.Context()
	from, err := intParam(r, "offset", 0, 0, offsetMax)
	if err != nil {
		return nil, err
	}
	var parts []part
	if info.Kind == "transcript" {
		if parts, err = f.parts(ctx, id, info.Generation); err != nil {
			return nil, err
		}
	} else if key != nil {
		parts = []part{{Size: info.UploadedBytes, key: *key}}
	}
	var page []byte
	for _, p := range parts {
		at := from + int64(len(page))
		if p.Offset+p.Size <= at {
			continue
		}
		if len(page) == filePageMax {
			break
		}
		if err := func() error {
			body, _, err := f.Blobs.OpenKey(ctx, p.key)
			if err != nil {
				return err
			}
			defer body.Close()
			if _, err := io.CopyN(io.Discard, body, at-p.Offset); err != nil {
				return err
			}
			got, err := io.ReadAll(io.LimitReader(body, int64(filePageMax-len(page))))
			page = append(page, got...)
			return err
		}(); err != nil {
			return nil, storeFailed(ctx, err)
		}
	}
	var next *int64
	if from+int64(len(page)) < info.UploadedBytes {
		// A character that the page's end cuts is the next page's.
		for i := len(page) - 1; i > 0 && i >= len(page)-utf8.UTFMax; i-- {
			if utf8.RuneStart(page[i]) {
				if !utf8.FullRune(page[i:]) {
					page = page[:i]
				}
				break
			}
		}
		if len(page) > 0 {
			end := from + int64(len(page))
			next = &end
		}
	}
	return map[string]any{"session_id": session, "path": info.Path, "media_type": info.MediaType,
		"text": strings.ToValidUTF8(string(page), "\uFFFD"), "bytes": info.UploadedBytes, "next": next}, nil
}

// endedOfEach are the ended sessions (ended) of every person who let the asker, the last seen first, or of the archived
// ones the last archived.
func (f *Files) endedOfEach(r *http.Request) (any, error) {
	persons, err := f.readers(r.Context())
	if err != nil {
		return nil, err
	}
	limit, err := intParam(r, "limit", endedDefault, 1, endedMax)
	if err != nil {
		return nil, err
	}
	list, more := []endedSession{}, false
	for _, principal := range persons {
		as := auth.Caller{Kind: auth.KindPerson, SessionKind: "login", Principal: principal}
		got, err := f.ended(r.WithContext(auth.WithCaller(r.Context(), as)))
		if err != nil {
			return nil, err
		}
		out := got.(map[string]any)
		list = append(list, out["sessions"].([]endedSession)...)
		more = more || out["more"].(bool)
	}
	archived, err := queryBool(r, "archived")
	if err != nil {
		return nil, err
	}
	slices.SortStableFunc(list, func(a, b endedSession) int {
		if archived && a.ArchivedAt != nil && b.ArchivedAt != nil {
			if n := cmp.Compare(time.Time(*b.ArchivedAt).UnixNano(), time.Time(*a.ArchivedAt).UnixNano()); n != 0 {
				return n
			}
		}
		return cmp.Compare(time.Time(b.LastSeen).UnixNano(), time.Time(a.LastSeen).UnixNano())
	})
	if len(list) > int(limit) {
		list, more = list[:limit], true
	}
	return map[string]any{"sessions": list, "more": more}, nil
}
