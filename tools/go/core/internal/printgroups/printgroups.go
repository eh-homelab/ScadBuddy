// Package printgroups is the Prints page's stacks (epic #9561, area print-groups): the print
// history grouped by the same file (one output, or one library file) or by template family
// (a template and the templates that hang from it through upstream), with each group's
// counts, the copies of one group, and the spools a file's prints used by slot
// (slotspools.go, #9876). Area prints-list (prints.go, #10002) is the flat
// History list over the same read.
//
// It reads ScadBuddy's own print records only (store.go copiesSQL: print_links,
// print_sends, print_runs, print_outcomes, lan_print_archives, filament_spool_events, and
// for slotspools.go the spools' rows),
// never Bambuddy. A fact those records lack is null, or the status unknown. Enricher is the
// seam where an optional integration could fill such facts; core sets none.
package printgroups

import (
	"context"
	"log/slog"
	"net/http"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// Area names the routes.
	Area = "print-groups"

	listPath   = "/api/v1/print-groups"
	copiesPath = "/api/v1/print-groups/{key}/copies"

	defaultGroups = 12
	maxGroups     = 50
	defaultCopies = 50
	maxCopiesPage = 200

	tracerName = "github.com/eh-homelab/ScadBuddy/tools/go/core/internal/printgroups"
)

// modelID is library/slugs.py MODEL_ID_PATTERN.
var modelID = regexp.MustCompile(`^(builtin:)?[a-z0-9][a-z0-9-]{0,99}$`)

// PublicAreas are the areas' routes, for core's router: the stacks (Area), the flat list
// (PrintsArea, prints.go) and a print's library file (LibraryFileArea, libraryfile.go).
func PublicAreas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]auth.Public {
	g := &PrintGroups{Pool: pool}
	return map[string][]auth.Public{Area: g.Public(), PrintsArea: {g.printsRoute()}, LibraryFileArea: g.LibraryFileRoutes()}
}

// PrintGroups serves the routes over the API's database.
type PrintGroups struct {
	Pool *pgxpool.Pool
	// Enricher, when set, fills facts the records lack (enrich.go). Core sets none.
	Enricher Enricher
	// maxCopies is the most copies one read takes; 0 is MaxCopies.
	maxCopies int
}

func (g *PrintGroups) most() int {
	if g.maxCopies > 0 {
		return g.maxCopies
	}
	return MaxCopies
}

// Public are the area's routes, class api as the prints routes Python serves.
func (g *PrintGroups) Public() []auth.Public {
	route := func(path string, handle func(*http.Request) (any, error)) auth.Public {
		return auth.Public{
			Pattern: "GET " + path,
			Route:   auth.Route{Class: "api", Template: path},
			Handler: crud.Serve(handle, 0),
		}
	}
	return []auth.Public{route(listPath, g.list), route(copiesPath, g.copies), route(slotSpoolsPath, g.slotSpools)}
}

func invalid(name, msg string) error {
	return httpx.Invalid(httpx.Issue{Loc: []string{"query", name}, Msg: msg})
}

func text(r *http.Request, name string) (string, bool) {
	values := r.URL.Query()[name]
	if len(values) == 0 {
		return "", false
	}
	return values[len(values)-1], true
}

// filters reads the filters both routes take.
func filters(r *http.Request) (Filters, error) {
	var f Filters
	if slug, ok := text(r, "slug"); ok {
		if !modelID.MatchString(slug) {
			return f, invalid("slug", "String should match pattern '"+modelID.String()+"'")
		}
		f.Slug = slug
	}
	id, given, err := crud.QueryInt(r, "library_file_id", 1, 1<<62)
	if err != nil {
		return f, err
	}
	if given {
		f.LibraryFileID = id
	}
	if f.Slug != "" && f.LibraryFileID != 0 {
		return f, &httpx.Problem{Status: http.StatusUnprocessableEntity,
			Detail: "a print is of a template's output or of a library file: filter by one"}
	}
	if status, ok := text(r, "status"); ok && status != "" {
		if len(status) > 64 {
			return f, invalid("status", "String should have at most 64 characters")
		}
		f.Status = status
	}
	printerID, given, err := crud.QueryInt(r, "printer_id", -1<<63, 1<<63-1)
	if err != nil {
		return f, err
	}
	if given {
		f.PrinterID = &printerID
	}
	if printer, ok := text(r, "printer"); ok && printer != "" {
		if !crud.IsUUID(printer) {
			return f, invalid("printer", "Input should be a valid UUID")
		}
		f.Printer = printer
	}
	for _, d := range []struct {
		name string
		to   **time.Time
		days int
	}{{"from", &f.From, 0}, {"to", &f.To, 1}} {
		raw, ok := text(r, d.name)
		if !ok || raw == "" {
			continue
		}
		day, err := time.Parse(time.DateOnly, raw)
		if err != nil {
			return f, invalid(d.name, "Input should be a valid date in the format YYYY-MM-DD")
		}
		at := day.AddDate(0, 0, d.days)
		*d.to = &at
	}
	if q, ok := text(r, "q"); ok {
		if len([]rune(q)) > 200 {
			return f, invalid("q", "String should have at most 200 characters")
		}
		f.Q = q
	}
	return f, nil
}

func pageArgs(r *http.Request, def, most int) (int, string, error) {
	limit, given, err := crud.QueryInt(r, "limit", 1, int64(most))
	if err != nil {
		return 0, "", err
	}
	if !given {
		limit = int64(def)
	}
	cursor, _ := text(r, "cursor")
	if cursor != "" {
		if _, _, err := decodeCursor(cursor); err != nil {
			return 0, "", invalid("cursor", "not a cursor this route gave")
		}
	}
	return int(limit), cursor, nil
}

// read is the filtered copies, enriched, and the families when by is family. With key
// set, it reads only the copies that key can name.
type read struct {
	copies   []Copy
	capped   bool
	families Families
}

func (g *PrintGroups) read(ctx context.Context, f Filters, families bool, key *Key) (read, error) {
	span := trace.SpanFromContext(ctx)
	tracer := span.TracerProvider().Tracer(tracerName)
	rctx, readSpan := tracer.Start(ctx, "print_groups.read")
	var out read
	var err error
	if families {
		out.families, err = readFamilies(rctx, g.Pool)
	}
	if err == nil {
		if key != nil {
			f.group = groupOf(*key, out.families.Roots)
		}
		out.copies, out.capped, err = readCopies(rctx, g.Pool, f, g.most())
	}
	readSpan.End()
	if err != nil {
		return out, err
	}
	out.copies = enrich(ctx, g.Enricher, out.copies)
	unknown := 0
	for i := range out.copies {
		if out.copies[i].Status == StatusUnknown {
			unknown++
		}
	}
	span.SetAttributes(
		attribute.Int("scadbuddy.print_groups.copies", len(out.copies)),
		attribute.Bool("scadbuddy.print_groups.capped", out.capped),
		attribute.Int("scadbuddy.print_groups.unknown", unknown),
	)
	if families {
		span.SetAttributes(attribute.Int("scadbuddy.print_groups.family_unreadable", out.families.Unreadable))
		if out.families.Unreadable > 0 {
			slog.InfoContext(ctx, "print groups: templates whose model.json is not stored are their own family root",
				"templates", out.families.Unreadable)
		}
	}
	if out.capped {
		slog.WarnContext(ctx, "print groups: the read stopped at the newest copies; older ones are not counted",
			"max_copies", g.most())
	}
	return out, nil
}

func (g *PrintGroups) list(r *http.Request) (any, error) {
	ctx := r.Context()
	by := Level(r.URL.Query().Get("by"))
	if by != ByFile && by != ByFamily {
		return nil, invalid("by", "Input should be 'file' or 'family'")
	}
	f, err := filters(r)
	if err != nil {
		return nil, err
	}
	limit, cursor, err := pageArgs(r, defaultGroups, maxGroups)
	if err != nil {
		return nil, err
	}
	got, err := g.read(ctx, f, by == ByFamily, nil)
	if err != nil {
		return nil, err
	}

	span := trace.SpanFromContext(ctx)
	gctx, groupSpan := span.TracerProvider().Tracer(tracerName).Start(ctx, "print_groups.group")
	defer groupSpan.End()
	buckets := groupCopies(got.copies, by, got.families.Roots)
	var roots []string
	for _, b := range buckets {
		if b.key.Kind == KindFamily {
			roots = append(roots, b.key.ID)
		}
	}
	names, err := templateNames(gctx, g.Pool, roots)
	if err != nil {
		return nil, err
	}
	groups := make([]Group, len(buckets))
	for i, b := range buckets {
		groups[i] = buildGroup(b, by, names, !got.capped)
	}
	span.SetAttributes(attribute.Int("scadbuddy.print_groups.groups", len(groups)))
	items, next, err := pageGroups(groups, cursor, limit)
	if err != nil {
		return nil, invalid("cursor", "not a cursor this route gave")
	}
	return Page[Group]{Items: items, NextCursor: next}, nil
}

func (g *PrintGroups) copies(r *http.Request) (any, error) {
	ctx := r.Context()
	key, err := ParseKey(r.PathValue("key"))
	if err != nil {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"path", "key"}, Msg: "not a group key"})
	}
	f, err := filters(r)
	if err != nil {
		return nil, err
	}
	limit, cursor, err := pageArgs(r, defaultCopies, maxCopiesPage)
	if err != nil {
		return nil, err
	}
	got, err := g.read(ctx, f, key.Level == ByFamily, &key)
	if err != nil {
		return nil, err
	}
	want := key.String()
	var mine []Copy
	for _, c := range got.copies {
		if KeyOf(key.Level, c.subject(), c.archive(), got.families.Roots) == want {
			mine = append(mine, c)
		}
	}
	sortCopies(mine)
	items, next, err := pageCopies(mine, cursor, limit)
	if err != nil {
		return nil, invalid("cursor", "not a cursor this route gave")
	}
	return Page[Copy]{Items: items, NextCursor: next}, nil
}
