// Package librarysearch is area library-search (#7336): the native library's ranked file
// search. One query ranks the files by name, folder path, model and the model's tags, with
// pg_trgm's word similarity for typos, and pages them by an opaque cursor. Each hit says
// where each word matched (Match), so a client highlights the match the server scored.
// Python has no handler at this path: without the area it answers 404 with no reason, and a
// client falls back to Python's name-only GET /api/v1/print/library/search, as it does on
// the 409 library_not_native of a deployment whose library is Bambuddy's.
package librarysearch

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
)

const (
	// Area names the route.
	Area       = "library-search"
	path       = "/api/v1/library/search"
	tracerName = "github.com/eh-homelab/ScadBuddy/tools/go/core/internal/librarysearch"

	// QueryMax is the longest q, in characters.
	QueryMax = 200
	// WordsMax is the most words a q may hold after normalisation.
	WordsMax = 8
	// LimitDefault and LimitMax bound a page.
	LimitDefault = 20
	LimitMax     = 100
	// CopyIDsMax is the most copy ids a hit lists; Copies counts them all.
	CopyIDsMax = 10
	cursorMax  = 512
)

// Types are the type filter's values: a file's type is print_library/store.py
// file_type_of's, and sliced is "gcode.3mf".
var Types = map[string]string{"3mf": "3mf", "stl": "stl", "sliced": "gcode.3mf"}

// PublicAreas is the area's route, for core's router.
func PublicAreas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	return map[string][]auth.Public{Area: {{
		Pattern: "GET " + path,
		Route:   auth.Route{Class: "api", Template: path},
		Handler: crud.Serve(func(r *http.Request) (any, error) { return search(r, pool) }, 0),
	}}}
}

// Result is one page of hits, best first.
type Result struct {
	Query string `json:"query"`
	// Words are the words every hit matched, lower case, as the server split q.
	Words      []string `json:"words"`
	Items      []Hit    `json:"items"`
	NextCursor *string  `json:"next_cursor"`
}

// Hit is one native library file.
type Hit struct {
	ID       int64  `json:"id"`
	Name     string `json:"name"`
	FileType string `json:"file_type"`
	Sliced   bool   `json:"sliced"`
	FolderID *int64 `json:"folder_id"`
	// FolderPath is the file's folders from the root down; a file at the root has none.
	FolderPath   []Folder  `json:"folder_path"`
	Size         int64     `json:"size"`
	SHA256       string    `json:"sha256"`
	CreatedAt    time.Time `json:"created_at"`
	UpdatedAt    time.Time `json:"updated_at"`
	HasThumbnail bool      `json:"has_thumbnail"`
	OutputID     *string   `json:"output_id"`
	// PerPrint is a laid-out per-print copy or its slice (library_files.print_subject).
	PerPrint bool `json:"per_print"`
	Trashed  bool `json:"trashed"`
	// PrintCount counts the file's succeeded runs and the archives linked to it by no run.
	PrintCount int64  `json:"print_count"`
	Model      *Model `json:"model"`
	// Score ranks the hits: each word's best field and level, averaged, plus a share of
	// the name's trigram similarity to the whole query.
	Score   float64 `json:"score"`
	Matches []Match `json:"matches"`
	// Copies counts the other live files with the same SHA-256; CopyIDs lists the lowest.
	Copies  int64   `json:"copies"`
	CopyIDs []int64 `json:"copy_ids"`
}

// Folder is one folder of a path.
type Folder struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

// Model is the model a file comes from: an output's template, the per-print copy's
// output's, or an association's model.
type Model struct {
	Slug string   `json:"slug"`
	Name *string  `json:"name"`
	Tags []string `json:"tags"`
}

// Match is one place a word matched: the field, the folder or tag index for path and tags
// (0 otherwise), and the half-open span [Start, End) in Unicode code points of that text.
type Match struct {
	Word  string `json:"word"`
	Field string `json:"field"`
	Index int    `json:"index"`
	Start int    `json:"start"`
	End   int    `json:"end"`
	Kind  string `json:"kind"`
}

// Query is a search's request, checked.
type Query struct {
	Text         string
	Words        []string
	Types        []string
	FolderID     *int64
	Printed      *bool
	IncludeTrash bool
	Limit        int
	After        *Cursor
}

// Cursor is the last hit of a page: its sort key, and the key of the search it belongs to.
type Cursor struct {
	Key        string    `json:"k"`
	Score      string    `json:"s"`
	UpdatedAt  time.Time `json:"u"`
	PrintCount int64     `json:"p"`
	ID         int64     `json:"i"`
}

func search(r *http.Request, pool *pgxpool.Pool) (any, error) {
	ctx, span := trace.SpanFromContext(r.Context()).TracerProvider().Tracer(tracerName).Start(r.Context(), "library_search.search")
	defer span.End()
	q, err := parse(r)
	if err != nil {
		return nil, err
	}
	native, err := isNative(ctx, pool)
	if err != nil {
		return nil, err
	}
	if !native {
		return nil, httpx.WithReason(http.StatusConflict,
			"the library is Bambuddy's; its search is GET /api/v1/print/library/search", "library_not_native")
	}
	if q.Words, err = lowered(ctx, pool, q.Text); err != nil {
		return nil, err
	}
	if len(q.Words) == 0 {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "q"}, Msg: "q holds no word to search for"})
	}
	if q.After != nil && q.After.Key != q.key() {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "cursor"}, Msg: "the cursor belongs to another search"})
	}
	if q.FolderID != nil {
		found, err := folderExists(ctx, pool, *q.FolderID)
		if err != nil {
			return nil, err
		}
		if !found {
			return nil, httpx.WithReason(http.StatusNotFound, "no library folder has this id", "folder_not_found")
		}
	}
	hits, more, err := find(ctx, pool, q)
	if err != nil {
		return nil, err
	}
	span.SetAttributes(attribute.Int("scadbuddy.library_search.words", len(q.Words)),
		attribute.Int("scadbuddy.library_search.hits", len(hits)))
	out := Result{Query: q.Text, Words: q.Words, Items: make([]Hit, 0, len(hits))}
	for _, h := range hits {
		out.Items = append(out.Items, h.Hit)
	}
	if more && len(hits) > 0 {
		last := hits[len(hits)-1]
		next := encodeCursor(Cursor{Key: q.key(), Score: last.scoreText, UpdatedAt: last.UpdatedAt,
			PrintCount: last.PrintCount, ID: last.ID})
		out.NextCursor = &next
	}
	return out, nil
}

// parse checks the request's parameters. The words come later, from the database's lower().
func parse(r *http.Request) (Query, error) {
	text, err := crud.QueryText(r, "q", QueryMax)
	if err != nil {
		return Query{}, err
	}
	words := splitWords(text)
	if len(words) > WordsMax {
		return Query{}, httpx.Invalid(httpx.Issue{Loc: []string{"query", "q"},
			Msg: fmt.Sprintf("q holds at most %d words", WordsMax)})
	}
	q := Query{Text: text, Limit: LimitDefault}
	for _, t := range r.URL.Query()["type"] {
		fileType, ok := Types[t]
		if !ok {
			return Query{}, httpx.Invalid(httpx.Issue{Loc: []string{"query", "type"}, Msg: "Input should be 3mf, stl or sliced"})
		}
		if !slices.Contains(q.Types, fileType) {
			q.Types = append(q.Types, fileType)
		}
	}
	slices.Sort(q.Types)
	if id, given, err := crud.QueryInt(r, "folder_id", 1, 1<<62); err != nil {
		return Query{}, err
	} else if given {
		q.FolderID = &id
	}
	if r.URL.Query().Has("printed") {
		printed, err := crud.QueryBool(r, "printed")
		if err != nil {
			return Query{}, err
		}
		q.Printed = &printed
	}
	if q.IncludeTrash, err = crud.QueryBool(r, "include_trash"); err != nil {
		return Query{}, err
	}
	if limit, given, err := crud.QueryInt(r, "limit", 1, LimitMax); err != nil {
		return Query{}, err
	} else if given {
		q.Limit = int(limit)
	}
	raw, err := crud.QueryOptText(r, "cursor", 1, cursorMax)
	if err != nil {
		return Query{}, err
	}
	if raw != nil {
		c, ok := decodeCursor(*raw)
		if !ok {
			return Query{}, httpx.Invalid(httpx.Issue{Loc: []string{"query", "cursor"}, Msg: "not a cursor this route gave"})
		}
		q.After = &c
	}
	return q, nil
}

// key names the search a cursor pages: its words and filters, not its limit.
func (q Query) key() string {
	printed := "any"
	if q.Printed != nil {
		printed = fmt.Sprint(*q.Printed)
	}
	folder := "any"
	if q.FolderID != nil {
		folder = fmt.Sprint(*q.FolderID)
	}
	by, _ := json.Marshal([]any{q.Words, q.Types, folder, printed, q.IncludeTrash})
	sum := sha256.Sum256(by)
	return hex.EncodeToString(sum[:8])
}

func encodeCursor(c Cursor) string {
	by, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(by)
}

func decodeCursor(raw string) (Cursor, bool) {
	by, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return Cursor{}, false
	}
	var c Cursor
	if err := json.Unmarshal(by, &c); err != nil || c.Key == "" || c.ID == 0 || !isDecimal(c.Score) {
		return Cursor{}, false
	}
	return c, true
}

// isDecimal says whether s is a non-negative decimal as the score's numeric text is written.
func isDecimal(s string) bool {
	dot := false
	for i, ch := range s {
		switch {
		case ch >= '0' && ch <= '9':
		case ch == '.' && !dot && i > 0:
			dot = true
		default:
			return false
		}
	}
	return s != "" && !strings.HasSuffix(s, ".")
}

// isNative reads the stored library_backend as print_library/component.py does: the
// settings row, else SCADBUDDY_LIBRARY_BACKEND, else bambuddy. It reads the row on each
// request, where Python keeps what it read until it restarts.
func isNative(ctx context.Context, pool *pgxpool.Pool) (bool, error) {
	var backend *string
	err := pool.QueryRow(ctx, `SELECT value #>> '{}' FROM settings WHERE name = 'library_backend'`).Scan(&backend)
	if errors.Is(err, pgx.ErrNoRows) {
		backend = nil
	} else if err != nil {
		return false, err
	}
	if backend == nil {
		env := os.Getenv("SCADBUDDY_LIBRARY_BACKEND")
		backend = &env
	}
	return strings.TrimSpace(*backend) == "native", nil
}
