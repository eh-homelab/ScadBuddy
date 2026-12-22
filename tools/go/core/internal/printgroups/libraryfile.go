package printgroups

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/librarysearch"
)

// A print's library file (#9603): the native library file a person says the print was printed
// from. The link is a row of library_file_associations (print_library/associations.py), said
// from the file's side: the file is the source_of the print, whose target is
// archive:<archive id>. So the file's page lists it with its other associations, and its
// remove button removes it. A print has at most one such row (the migration's unique index
// library_file_associations_print_source).
//
// The link is beside the print's own record, never in place of it: the file a print_links
// subject names (what ScadBuddy printed, or what Import print linked) stays as it was.
const (
	// LibraryFileArea names the routes.
	LibraryFileArea = "print-library-file"

	libraryFilePath = "/api/v1/prints/{archive_id}/library-file"

	// nativeIDBase is print_library/ids.py NATIVE_ID_BASE: the native library's first id.
	nativeIDBase = 1_000_000_000

	libraryFileBodyMax = 1 << 10
)

// authorPattern and sessionPattern are core/authorship.py _PRINCIPAL and _SESSION: the
// agent's X-ScadBuddy-Agent-Author and X-ScadBuddy-Agent-Author-Session.
var (
	authorPattern  = regexp.MustCompile(`^[\x21-\x7e]{1,300}$`)
	sessionPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

// Actor is orders/models.py Actor: who made the link.
type Actor struct {
	Kind      string  `json:"kind"`
	Principal *string `json:"principal"`
	Session   *string `json:"session"`
	RunID     *string `json:"run_id"`
}

// LinkedFile is the library file a person linked the print to.
type LinkedFile struct {
	ID            int64     `json:"id"`
	Name          string    `json:"name"`
	AssociationID string    `json:"association_id"`
	LinkedAt      crud.Time `json:"linked_at"`
	LinkedBy      Actor     `json:"linked_by"`
}

// PrintLibraryFile is the routes' answer.
type PrintLibraryFile struct {
	ArchiveID int64 `json:"archive_id"`
	// LibraryFile is the file a person linked, null when none is linked or the file is in
	// the trash.
	LibraryFile *LinkedFile `json:"library_file"`
	// RecordedLibraryFileID is the library file the print's own link names (its owner by
	// backend/scadbuddy/bambuddy/print_links.py _OWNER_ORDER), null for a print of an output or a model.
	RecordedLibraryFileID *int64 `json:"recorded_library_file_id"`
	// RecordedLinkable says whether a PUT may link RecordedLibraryFileID: a native file, not in
	// the trash, that is not the copy one print run laid out (print_subject), while the
	// library is native (Native).
	RecordedLinkable bool `json:"recorded_linkable"`
	// Native says whether the library is ScadBuddy's own (library_backend native): only then
	// does a PUT link a file. A link made before stays readable and removable either way.
	Native bool `json:"native"`
}

// LibraryFileRoutes are the area's routes, class api as the prints routes Python serves.
func (g *PrintGroups) LibraryFileRoutes() []auth.Public {
	route := auth.Route{Class: "api", Template: libraryFilePath}
	return []auth.Public{
		{Pattern: "GET " + libraryFilePath, Route: route, Handler: crud.Serve(g.getLibraryFile, 0)},
		{Pattern: "PUT " + libraryFilePath, Route: route, Handler: crud.Serve(g.putLibraryFile, libraryFileBodyMax)},
	}
}

func archiveOf(r *http.Request) (int64, error) {
	id, err := strconv.ParseInt(r.PathValue("archive_id"), 10, 64)
	if err != nil || id < 1 {
		return 0, httpx.Invalid(httpx.Issue{Loc: []string{"path", "archive_id"}, Msg: "Input should be a positive integer"})
	}
	return id, nil
}

func noPrint(archive int64) error {
	return httpx.WithReason(http.StatusNotFound, "no print of archive "+strconv.FormatInt(archive, 10), "print_not_found")
}

func noFile(id int64) error {
	return httpx.WithReason(http.StatusUnprocessableEntity,
		"no library file "+strconv.FormatInt(id, 10)+" in ScadBuddy's own library, or it is in the trash",
		"library_file_not_found")
}

func target(archive int64) string { return "archive:" + strconv.FormatInt(archive, 10) }

// GET: the print's linked file. A print that no print_links row names is a 404. Malformed
// author headers are a 400 first, as Python's AgentAuthorship middleware refuses them before
// any route runs.
func (g *PrintGroups) getLibraryFile(r *http.Request) (any, error) {
	if _, err := authorHeaders(r); err != nil {
		return nil, err
	}
	archive, err := archiveOf(r)
	if err != nil {
		return nil, err
	}
	var out PrintLibraryFile
	err = pgx.BeginFunc(r.Context(), g.Pool, func(tx pgx.Tx) error {
		var err error
		out, err = readLibraryFile(r.Context(), tx, archive)
		return err
	})
	if err != nil {
		return nil, err
	}
	out.Native, err = librarysearch.IsNative(r.Context(), g.Pool)
	out.RecordedLinkable = out.RecordedLinkable && out.Native
	return out, err
}

// PUT {library_file_id}: links the print to that file, in place of any file linked before; a
// null library_file_id removes the link. Sent again, it answers the same and writes nothing:
// the link keeps its id, its time and who made it. The author headers are read first, as
// the GET reads them.
func (g *PrintGroups) putLibraryFile(r *http.Request) (any, error) {
	by, err := actorOf(r)
	if err != nil {
		return nil, err
	}
	archive, err := archiveOf(r)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "library_file_id")
	if err != nil {
		return nil, err
	}
	if !b.Present("library_file_id") {
		b.Fail([]string{"library_file_id"}, "give a library file's id, or null to remove the link")
	}
	file := b.OptIntRange("library_file_id", 1, 1<<62)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	if file != nil {
		native, err := librarysearch.IsNative(ctx, g.Pool)
		if err != nil {
			return nil, err
		}
		if !native {
			return nil, httpx.WithReason(http.StatusConflict,
				"a print is linked to a file of ScadBuddy's own library only (library_backend=native)", "library_not_native")
		}
		if *file < nativeIDBase {
			return nil, noFile(*file)
		}
	}
	var out PrintLibraryFile
	err = pgx.BeginFunc(ctx, g.Pool, func(tx pgx.Tx) error {
		// The print's links, locked so that a delete of the last one (which takes the link
		// with it, the migration's trigger) waits for this write, and a second write of the
		// same print waits for this one.
		rows, err := tx.Query(ctx, `SELECT 1 FROM print_links WHERE archive_id = $1 FOR UPDATE`, archive)
		if err != nil {
			return err
		}
		linked := rows.Next()
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if !linked {
			return noPrint(archive)
		}
		if file == nil {
			_, err := tx.Exec(ctx, `DELETE FROM library_file_associations WHERE target = $1`, target(archive))
			if err != nil {
				return err
			}
		} else {
			// FOR KEY SHARE: a trash (FOR UPDATE) waits for the commit, as associations.py
			// _lock_live.
			var perPrint *string
			err := tx.QueryRow(ctx, `SELECT print_subject FROM library_files
				WHERE id = $1 AND deleted_at IS NULL FOR KEY SHARE`, *file).Scan(&perPrint)
			if errors.Is(err, pgx.ErrNoRows) {
				return noFile(*file)
			}
			if err != nil {
				return err
			}
			if perPrint != nil {
				return httpx.WithReason(http.StatusUnprocessableEntity,
					"library file "+strconv.FormatInt(*file, 10)+" is the copy one print run laid out, which the library sweeps",
					"library_file_per_print")
			}
			if _, err := tx.Exec(ctx, `DELETE FROM library_file_associations WHERE target = $1 AND library_file_id <> $2`,
				target(archive), *file); err != nil {
				return err
			}
			actor, _ := json.Marshal(by)
			if _, err := tx.Exec(ctx, `INSERT INTO library_file_associations
				(library_file_id, target, relation, created_by) VALUES ($1, $2, 'source_of', $3)
				ON CONFLICT (library_file_id, target, relation) DO NOTHING`, *file, target(archive), actor); err != nil {
				return err
			}
		}
		out, err = readLibraryFile(ctx, tx, archive)
		return err
	})
	if err != nil {
		return nil, err
	}
	out.Native, err = librarysearch.IsNative(ctx, g.Pool)
	out.RecordedLinkable = out.RecordedLinkable && out.Native
	return out, err
}

// readLibraryFile is the print's answer, read on tx: noPrint when no print_links row names
// the archive.
func readLibraryFile(ctx context.Context, tx pgx.Tx, archive int64) (PrintLibraryFile, error) {
	out := PrintLibraryFile{ArchiveID: archive}
	var subject string
	// The owner's subject, by print_links.py _OWNER_ORDER after the archive.
	err := tx.QueryRow(ctx, `SELECT subject FROM print_links WHERE archive_id = $1
		ORDER BY (matched_by = 'import'), (subject LIKE 'library:%'), first_seen, subject, queue_item_id LIMIT 1`,
		archive).Scan(&subject)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, noPrint(archive)
	}
	if err != nil {
		return out, err
	}
	if id, ok := recordedFile(subject); ok {
		out.RecordedLibraryFileID = &id
		if id >= nativeIDBase {
			err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM library_files
				WHERE id = $1 AND deleted_at IS NULL AND print_subject IS NULL)`, id).Scan(&out.RecordedLinkable)
			if err != nil {
				return out, err
			}
		}
	}
	var f LinkedFile
	var by []byte
	err = tx.QueryRow(ctx, `SELECT f.id, f.name, a.id::text, a.created_at, a.created_by
		FROM library_file_associations a
		JOIN library_files f ON f.id = a.library_file_id AND f.deleted_at IS NULL
		WHERE a.target = $1`, target(archive)).Scan(&f.ID, &f.Name, &f.AssociationID, &f.LinkedAt, &by)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(by, &f.LinkedBy); err != nil {
		return out, err
	}
	out.LibraryFile = &f
	return out, nil
}

var librarySubject = regexp.MustCompile(`^library:([0-9]{1,18})$`)

func recordedFile(subject string) (int64, bool) {
	m := librarySubject.FindStringSubmatch(subject)
	if m == nil {
		return 0, false
	}
	id, err := strconv.ParseInt(m[1], 10, 64)
	return id, err == nil
}

// actorOf is orders/actor.py current_actor: the agent its author headers name, when the
// caller is the agent's service credential (auth/authorship_rule.py: the agent's headers
// stand, whoever they name), else the browser, with the signed-in person's principal when
// there is one. Headers from any other caller name no author.
func actorOf(r *http.Request) (Actor, error) {
	author, err := authorHeaders(r)
	if err != nil {
		return Actor{}, err
	}
	c := auth.CallerOf(r.Context())
	if author != nil && c.Kind == auth.KindService && c.Service != nil && c.Service.Caller == "agent" {
		return *author, nil
	}
	a := Actor{Kind: "browser"}
	if (c.Kind == auth.KindPerson || c.Kind == auth.KindToken) && c.Principal != "" {
		principal := c.Principal
		a.Principal = &principal
	}
	return a, nil
}

// authorHeaders is core/authorship.py author_from, read before the caller is: nil when the
// request names neither an author nor a session (a tool alone labels nothing), else the
// agent they name. A malformed header, an empty one included, is a 400 from any caller.
func authorHeaders(r *http.Request) (*Actor, error) {
	_, hasAuthor := header(r, "X-ScadBuddy-Agent-Author")
	_, hasSession := header(r, "X-ScadBuddy-Agent-Author-Session")
	if !hasAuthor && !hasSession {
		return nil, nil
	}
	const printable = " must be 1 to 300 printable characters, no spaces"
	const word = " must be 1 to 64 of A-Z, a-z, 0-9, _ and -"
	a := Actor{Kind: "agent"}
	for _, h := range []struct {
		name    string
		pattern *regexp.Regexp
		rule    string
		to      **string
	}{
		{"X-ScadBuddy-Agent-Author", authorPattern, printable, &a.Principal},
		{"X-ScadBuddy-Agent-Tool", authorPattern, printable, nil},
		{"X-ScadBuddy-Agent-Author-Session", sessionPattern, word, &a.Session},
		{"X-ScadBuddy-Flow-Run", sessionPattern, word, &a.RunID},
	} {
		v, ok := header(r, h.name)
		if !ok {
			continue
		}
		if !h.pattern.MatchString(v) {
			return nil, httpx.WithReason(http.StatusBadRequest, h.name+h.rule, "invalid_author")
		}
		if h.to != nil {
			*h.to = &v
		}
	}
	return &a, nil
}

// header is a request header's first value, and whether the request sent it at all: a sent
// empty value is there, as Starlette's headers.get gives "" for it.
func header(r *http.Request, name string) (string, bool) {
	v := r.Header.Values(name)
	if len(v) == 0 {
		return "", false
	}
	return v[0], true
}
