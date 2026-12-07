package printgroups

import (
	"context"
	"log/slog"
	"slices"

	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

// Enricher fills facts ScadBuddy's own records lack (an unknown status, null seconds or
// grams) from an optional integration. It runs after the read, before the copies are
// grouped, on a copy of the slice: it sets fields of the elements and does not write
// through their pointers. An error leaves every copy as the read gave it.
//
// Core sets no Enricher, so the routes make no outbound call.
type Enricher interface {
	Enrich(ctx context.Context, copies []Copy) error
}

func enrich(ctx context.Context, e Enricher, copies []Copy) []Copy {
	if e == nil || len(copies) == 0 {
		return copies
	}
	ctx, span := trace.SpanFromContext(ctx).TracerProvider().Tracer(tracerName).Start(ctx, "print_groups.enrich")
	defer span.End()
	out := slices.Clone(copies)
	if err := e.Enrich(ctx, out); err != nil {
		span.RecordError(err)
		span.SetStatus(codes.Error, "enrich failed")
		slog.WarnContext(ctx, "print groups: the enricher failed; the copies keep ScadBuddy's own facts", "err", err)
		return copies
	}
	return out
}
