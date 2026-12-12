package printgroups

import (
	"context"
	"net/http"
	"regexp"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
)

// The flat History list (#10002): GET /api/v1/prints, the copies that started, with an
// archive or not (#10126), newest first, each in the shape of Python's PrintSummary
// (api/print_history.py), from the same read as the stacks (readCopies). A queued copy is
// no row of it. Python's handler reads Bambuddy for every row; this one reads ScadBuddy's
// own records only.
const (
	// PrintsArea names the flat list's route.
	PrintsArea = "prints-list"

	printsPath = "/api/v1/prints"

	// RecordsOnlyHeader is print_history.py RECORDS_ONLY_HEADER (#10142): the History page
	// sends it at 1 on the hot path's backends, and Python's handler, which reads Bambuddy,
	// answers 404 to it. This route reads ScadBuddy's own records only, so it ignores it.
	RecordsOnlyHeader = "X-ScadBuddy-Records-Only"

	// defaultPrints and maxPrints are print_history.py DEFAULT_LIMIT and MAX_LIMIT.
	defaultPrints = 50
	maxPrints     = 100
)

// pythonCursor is the shape of a cursor that Python's handler gives: an archive id.
var pythonCursor = regexp.MustCompile(`^[0-9]+$`)

// PrintSummary is api/print_history.py PrintSummary. The facts only Bambuddy's archive
// holds are their empty values here: has_timelapse false, run_count 0, params_diff null.
// ID is the copy's (Copy.ID); ArchiveID is null for a LAN start no archive records.
type PrintSummary struct {
	ID                string     `json:"id"`
	ArchiveID         *int64     `json:"archive_id"`
	RunID             *string    `json:"run_id"`
	OutputID          *string    `json:"output_id"`
	Slug              *string    `json:"slug"`
	LibraryFileID     *int64     `json:"library_file_id"`
	LibraryFileName   *string    `json:"library_file_name"`
	QueueItemID       *int64     `json:"queue_item_id"`
	OutputName        *string    `json:"output_name"`
	Status            string     `json:"status"`
	PrinterID         *int64     `json:"printer_id"`
	PrinterName       *string    `json:"printer_name"`
	StartedAt         *time.Time `json:"started_at"`
	CompletedAt       *time.Time `json:"completed_at"`
	ActualTimeSeconds *int64     `json:"actual_time_seconds"`
	FilamentUsedGrams *float64   `json:"filament_used_grams"`
	Cover             *Cover     `json:"cover"`
	HasTimelapse      bool       `json:"has_timelapse"`
	AttachmentCount   int        `json:"attachment_count"`
	ParamsDiff        *struct{}  `json:"params_diff"`
	RunCount          int        `json:"run_count"`
	PreviewGLBURL     *string    `json:"preview_glb_url"`
}

// printsRoute is the flat list's route, class api as Python's.
func (g *PrintGroups) printsRoute() auth.Public {
	return auth.Public{
		Pattern: "GET " + printsPath,
		Route:   auth.Route{Class: "api", Template: printsPath},
		Handler: crud.Serve(g.prints, 0),
	}
}

func (g *PrintGroups) prints(r *http.Request) (any, error) {
	ctx := r.Context()
	f, err := filters(r)
	if err != nil {
		return nil, err
	}
	// A cursor that Python's handler gave reads as no cursor: the answer is the first page.
	// The History page drops a row whose archive id it already shows. Any other cursor that
	// this route did not give is a 422.
	if raw, _ := text(r, "cursor"); pythonCursor.MatchString(raw) {
		r = r.Clone(ctx)
		q := r.URL.Query()
		q.Del("cursor")
		r.URL.RawQuery = q.Encode()
	}
	limit, cursor, err := pageArgs(r, defaultPrints, maxPrints)
	if err != nil {
		return nil, err
	}
	f.started = true
	if cursor != "" {
		at, id, _ := decodeCursor(cursor) // pageArgs checked it
		f.after = &cursorAt{At: at.UTC().Format(time.RFC3339Nano), ID: id}
	}
	tracer := trace.SpanFromContext(ctx).TracerProvider().Tracer(tracerName)
	rctx, readSpan := tracer.Start(ctx, "prints.read")
	copies, more, err := readCopies(rctx, g.Pool, f, limit)
	var facts pageFacts
	if err == nil {
		facts, err = readPageFacts(rctx, g.Pool, copies)
	}
	readSpan.End()
	if err != nil {
		return nil, err
	}
	copies = enrich(ctx, g.Enricher, copies)

	items := make([]PrintSummary, len(copies))
	unknown := 0
	for i := range copies {
		items[i] = summaryOf(&copies[i], facts)
		if copies[i].Status == StatusUnknown {
			unknown++
		}
	}
	trace.SpanFromContext(ctx).SetAttributes(
		attribute.Int("scadbuddy.prints.items", len(items)),
		attribute.Int("scadbuddy.prints.unknown", unknown),
	)
	var next *string
	if more && len(copies) > 0 {
		last := copies[len(copies)-1]
		c := encodeCursor(cursorAt{At: last.At.UTC().Format(time.RFC3339Nano), ID: last.ID})
		next = &c
	}
	return Page[PrintSummary]{Items: items, NextCursor: next}, nil
}

// pageFacts are what a page's rows need beyond the copies: each archive's attachment
// count (print_attachments, as attachments.py counts them) and the outputs whose preview
// blob the store holds (outputs.py has_role "preview").
type pageFacts struct {
	attachments map[int64]int
	previews    map[string]bool
}

func readPageFacts(ctx context.Context, q querier, copies []Copy) (pageFacts, error) {
	facts := pageFacts{attachments: map[int64]int{}, previews: map[string]bool{}}
	var archives []int64
	var outputs []string
	for i := range copies {
		if copies[i].ArchiveID != nil {
			archives = append(archives, *copies[i].ArchiveID)
		}
		if copies[i].OutputID != nil {
			outputs = append(outputs, *copies[i].OutputID)
		}
	}
	if len(archives) > 0 {
		rows, err := q.Query(ctx, `SELECT archive_id, count(*) FROM print_attachments
			WHERE archive_id = ANY($1) GROUP BY archive_id`, archives)
		if err != nil {
			return facts, err
		}
		for rows.Next() {
			var id int64
			var n int
			if err := rows.Scan(&id, &n); err != nil {
				rows.Close()
				return facts, err
			}
			facts.attachments[id] = n
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return facts, err
		}
	}
	if len(outputs) > 0 {
		rows, err := q.Query(ctx, `SELECT o.output_id FROM outputs o
			WHERE o.output_id = ANY($1) AND EXISTS (SELECT 1 FROM store_blobs b WHERE b.key = o.preview_blob)`, outputs)
		if err != nil {
			return facts, err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return facts, err
			}
			facts.previews[id] = true
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return facts, err
		}
	}
	return facts, nil
}

// summaryOf is a copy as print_history.py _summary shapes a print. Its name is the
// output's, else the owning link's, as _summary falls back to the link's name.
func summaryOf(c *Copy, facts pageFacts) PrintSummary {
	s := PrintSummary{
		ID:                c.ID,
		ArchiveID:         c.ArchiveID,
		RunID:             c.RunID,
		OutputID:          c.OutputID,
		Slug:              c.Slug,
		LibraryFileID:     c.LibraryFileID,
		LibraryFileName:   c.LibraryFileName,
		QueueItemID:       c.QueueItemID,
		OutputName:        c.OutputName,
		Status:            c.Status,
		PrinterID:         c.PrinterID,
		PrinterName:       c.PrinterName,
		StartedAt:         c.StartedAt,
		CompletedAt:       c.EndedAt,
		ActualTimeSeconds: c.Seconds,
		FilamentUsedGrams: c.FilamentGrams,
		Cover:             c.Cover,
	}
	if c.ArchiveID != nil {
		s.AttachmentCount = facts.attachments[*c.ArchiveID]
	}
	if s.OutputName == nil {
		s.OutputName = c.LinkName
	}
	if c.OutputID != nil && facts.previews[*c.OutputID] {
		url := "/api/v1/outputs/" + *c.OutputID + "/preview.glb"
		s.PreviewGLBURL = &url
	}
	return s
}
