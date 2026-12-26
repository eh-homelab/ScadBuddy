package find

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	tracerName = "github.com/eh-homelab/ScadBuddy/tools/go/core/internal/find"
	// CodesMax and readsMax are the most codes and uploads one request looks up.
	CodesMax = 32
	readsMax = 4
	// scanImage is the one kind of read the finder decodes.
	scanImage = "scan_image"
)

// Photo is the codes in a stored scan_image blob; a key that is none is a 404
// image_not_found. main.go gives scan.Scans.CodesIn (area scan imports devices, which
// imports this package).
type Photo func(ctx context.Context, key string) ([]CodeRef, error)

// Definitions is where a definition is read from.
type Definitions interface {
	Load(ctx context.Context, id string) (Definition, bool, error)
}

// Seeded is the seeds alone.
type Seeded struct{}

// Load is the seed id.
func (Seeded) Load(_ context.Context, id string) (Definition, bool, error) {
	d, ok := Seeds()[id]
	return d, ok, nil
}

// Runner runs definitions.
type Runner struct {
	Pool codes.Querier
	Defs Definitions
	// Photo decodes an upload; nil, a request with one is a 503 scan_unavailable.
	Photo Photo
	// Now is the clock a badge counts days from; nil for the real one.
	Now func() time.Time
}

func refused(reason, detail string) error {
	return httpx.WithReason(http.StatusUnprocessableEntity, detail, reason)
}

// Find runs the definition req names, with req's overrides.
func (r Runner) Find(ctx context.Context, req Request) (Reply, error) {
	defs := r.Defs
	if defs == nil {
		defs = Seeded{}
	}
	d, ok, err := defs.Load(ctx, req.Definition)
	if errors.Is(err, ErrCannotRun) {
		return Reply{}, refused("definition_invalid", "The stored definition does not run any more: edit it or delete it.")
	}
	if err != nil {
		return Reply{}, err
	}
	if !ok {
		return Reply{}, refused("definition_unknown", "No finder has that definition.")
	}
	return r.With(ctx, d, req)
}

// With runs the loaded definition d with req's overrides.
func (r Runner) With(ctx context.Context, d Definition, req Request) (Reply, error) {
	d, err := d.With(req.Overrides)
	if err != nil {
		return Reply{}, refused("override_invalid", "The overrides do not fit the definition: "+err.Error()+".")
	}
	return r.Run(ctx, d, req)
}

// steps is one run's spans: each names its definition, step and handler and counts its hits.
// A span never holds a code's text, only its format.
type steps struct {
	tracer     trace.Tracer
	definition string
}

func (s steps) do(ctx context.Context, step Step, handler string, run func(ctx context.Context) (hits int, err error), attrs ...attribute.KeyValue) error {
	ctx, span := s.tracer.Start(ctx, "find."+string(step), trace.WithAttributes(append(attrs,
		attribute.String("scadbuddy.find.definition", s.definition), attribute.String("scadbuddy.find.step", string(step)),
		attribute.String("scadbuddy.find.handler", handler))...))
	defer span.End()
	hits, err := run(ctx)
	span.SetAttributes(attribute.Int("scadbuddy.find.hits", hits))
	return err
}

// Run is req through d's steps. Each code is looked up on its own: the resolve handlers in
// order until one finds something, then, for a text that is no ScadBuddy label's code, the
// search. The query is only searched. The accept step answers when one live hit fits.
func (r Runner) Run(ctx context.Context, d Definition, req Request) (Reply, error) {
	if err := checkRequest(d, req); err != nil {
		return Reply{}, err
	}
	st := steps{tracer: trace.SpanFromContext(ctx).TracerProvider().Tracer(tracerName), definition: d.ID}
	want := wants{kinds: d.Steps.Filter.list("kinds"), codes: d.Steps.Filter.list("codes")}

	var refs []CodeRef
	err := st.do(ctx, Decode, d.Steps.Decode.Handler, func(ctx context.Context) (n int, err error) {
		refs, err = r.decode(ctx, d.Steps.Decode, req)
		return len(refs), err
	})
	if err != nil {
		return Reply{}, err
	}
	all := make([]found, len(refs))
	formats := []string{}
	for i, ref := range refs {
		all[i].code = &refs[i]
		formats = append(formats, ref.Format)
	}

	// A field that takes only codes asks for no kind, so no spool type is expanded for it.
	handlers := make([]string, len(d.Steps.Resolve))
	for i, c := range d.Steps.Resolve {
		handlers[i] = c.Handler
	}
	bound := false
	err = st.do(ctx, Resolve, strings.Join(handlers, ","), func(ctx context.Context) (int, error) {
		n := 0
		for i := range all {
			found, err := r.resolve(ctx, handlers, all[i].code.Text, want.kinds)
			if err != nil {
				return n, err
			}
			all[i].cands = found
			n += len(found)
		}
		if n > 0 || !slices.Contains(handlers, "resolve.tag_uid") {
			return n, nil
		}
		for _, uid := range req.TagUIDs {
			found, err := resolveTagUID(ctx, r.Pool, uid)
			if err != nil {
				return n, err
			}
			if len(found) > 0 {
				bound = true
				all = append(all, tagged(uid, found))
				n += len(found)
			}
		}
		return n, nil
	}, attribute.StringSlice("scadbuddy.find.formats", formats))
	if err != nil {
		return Reply{}, err
	}

	// A list is asked for with an empty query and nothing else. A photo that held no code is
	// something else: it lists nothing.
	queryOnly := len(req.Codes) == 0 && len(req.Reads) == 0 && len(req.TagUIDs) == 0
	err = st.do(ctx, Search, d.Steps.Search.Handler, func(ctx context.Context) (int, error) {
		if d.Steps.Search.Handler == Refuse {
			return 0, nil
		}
		kinds := searched(d.Steps.Search.list("kinds"), want.kinds)
		least := d.Steps.Search.integer("min_length", searchMin)
		n := 0
		for i := range all {
			// A tag bound to a spool names it: its other texts are not searched for.
			if bound || len(all[i].cands) > 0 || codes.IsLabel(all[i].code.Text) {
				continue
			}
			found, err := search(ctx, r.Pool, all[i].code.Text, kinds, want.kinds, least)
			if err != nil {
				return n, err
			}
			all[i].cands = found
			n += len(found)
		}
		query, ok := clean(req.Query)
		var typed []candidate
		var err error
		switch {
		case !ok || query == "" && !queryOnly:
			return n, nil
		case query == "":
			typed, err = list(ctx, r.Pool, kinds)
		default:
			typed, err = search(ctx, r.Pool, query, kinds, want.kinds, least)
		}
		if err != nil {
			return n, err
		}
		all = append(all, found{cands: typed})
		return n + len(typed), nil
	})
	if err != nil {
		return Reply{}, err
	}

	err = st.do(ctx, Filter, d.Steps.Filter.Handler, func(ctx context.Context) (int, error) {
		n := 0
		for i := range all {
			loaded, err := load(ctx, r.Pool, all[i].cands)
			if err != nil {
				return n, err
			}
			for j := range loaded {
				if loaded[j].fits = want.take(loaded[j]); loaded[j].fits {
					n++
				}
			}
			all[i].cands = loaded
		}
		return n, nil
	})
	if err != nil {
		return Reply{}, err
	}

	v := r.view(d, req, want)
	total := 0
	for _, f := range all {
		total += len(f.cands)
	}
	var groups []found
	_ = st.do(ctx, GroupBy, d.Steps.Group.Handler, func(context.Context) (int, error) {
		groups = v.regroup(all)
		return total, nil
	})
	ranked := make([][]section, len(groups))
	reply := Reply{Groups: []Group{}, Group: Offer{Current: v.group, Offered: Groupings}}
	_ = st.do(ctx, Rank, d.Steps.Rank.Handler, func(context.Context) (int, error) {
		for i, g := range groups {
			ranked[i] = v.sections(g.cands)
		}
		return total, nil
	})
	_ = st.do(ctx, Present, d.Steps.Present.Handler, func(context.Context) (int, error) {
		n := 0
		for i, g := range groups {
			if queryOnly {
				var from *place
				if req.Cursor != nil {
					p, _ := placeOf(*req.Cursor)
					from = &p
				}
				ranked[i], reply.Cursor = page(ranked[i], from)
			}
			drawn := v.present(g.code, ranked[i])
			for _, s := range drawn.Sections {
				n += len(s.Hits)
			}
			reply.Groups = append(reply.Groups, drawn)
		}
		return n, nil
	})
	_ = st.do(ctx, Accept, d.Steps.Accept.Handler, func(context.Context) (int, error) {
		if d.Steps.Accept.Handler == Refuse || !d.Steps.Accept.flag("auto") {
			return 0, nil
		}
		if reply.Accept = acceptOne(all); reply.Accept != nil {
			return 1, nil
		}
		return 0, nil
	})
	return reply, nil
}

// Scans is whether d takes what a device's scan sends: no step that a code, a tag or a photo
// goes through refuses (checkRequest).
func (d Definition) Scans() bool {
	return checkRequest(d, Request{Reads: make([]Read, 1)}) == nil
}

// checkRequest refuses an input whose step the definition refuses, and a value no menu has.
func checkRequest(d Definition, req Request) error {
	refuses := func(step Step) error {
		return refused("step_refused", fmt.Sprintf("The definition %s takes no such input: its %s step refuses.", d.ID, step))
	}
	for _, step := range []Step{Filter, Rank, GroupBy, Present} {
		if d.config(step).Handler == Refuse {
			return refuses(step)
		}
	}
	if len(req.Reads) > 0 && d.Steps.Decode.Handler == Refuse {
		return refuses(Decode)
	}
	resolves := slices.ContainsFunc(d.Steps.Resolve, func(c StepConfig) bool { return c.Handler != Refuse })
	if len(req.Codes)+len(req.Reads)+len(req.TagUIDs) > 0 && !resolves {
		return refuses(Resolve)
	}
	typed := req.Query != "" || len(req.Codes)+len(req.Reads)+len(req.TagUIDs) == 0
	if typed && d.Steps.Search.Handler == Refuse {
		return refuses(Search)
	}
	if len(req.Codes) > CodesMax || len(req.Reads) > readsMax {
		return refused("too_many_codes", fmt.Sprintf("A find takes at most %d codes and %d uploads.", CodesMax, readsMax))
	}
	if req.Group != "" && !slices.Contains(Groupings, req.Group) {
		return refused("group_invalid", "group is one of "+strings.Join(Groupings, ", ")+".")
	}
	for _, sort := range req.Sort {
		if !slices.Contains(Sorts, sort) {
			return refused("sort_invalid", "A kind's sort is one of "+strings.Join(Sorts, ", ")+".")
		}
	}
	if req.Cursor != nil {
		if _, ok := placeOf(*req.Cursor); !ok || len(req.Codes)+len(req.Reads)+len(req.TagUIDs) > 0 {
			return refused("cursor_invalid", "cursor is a query's reply's cursor.")
		}
	}
	return nil
}

func (r Runner) view(d Definition, req Request, want wants) view {
	now := time.Now
	if r.Now != nil {
		now = r.Now
	}
	fallback := d.Steps.Rank.text("default_sort", SortBest)
	v := view{want: want, signalOrder: d.Steps.Rank.list("order"), group: d.Steps.Group.text("default", ByCodeThenKind), now: now(),
		sort: func(kind string) string {
			if sort, ok := req.Sort[kind]; ok {
				return sort
			}
			return fallback
		}}
	if req.Group != "" {
		v.group = req.Group
	}
	return v
}

// clean is text without the space around it, ok false for one Postgres cannot hold, which
// names nothing.
func clean(text string) (string, bool) {
	text = strings.TrimSpace(text)
	return text, utf8.ValidString(text) && !strings.ContainsRune(text, 0)
}

// decode is the codes to look up, each text once: the client's and those in its uploads. The
// server's own decode wins: with trust_local hint, once an upload held a code, a code the
// client decoded itself counts only when the server read it too.
func (r Runner) decode(ctx context.Context, c StepConfig, req Request) ([]CodeRef, error) {
	var read []CodeRef
	for _, one := range req.Reads {
		if one.Kind != scanImage {
			return nil, httpx.WithReason(http.StatusNotFound, "no such scan photo", "image_not_found")
		}
		if r.Photo == nil {
			return nil, httpx.WithReason(http.StatusServiceUnavailable, "Codes in photos are not read here.", "scan_unavailable")
		}
		found, err := r.Photo(ctx, one.Blob)
		if err != nil {
			return nil, err
		}
		read = append(read, found...)
	}
	var all []CodeRef
	for _, code := range req.Codes {
		if code.Local && len(read) > 0 && c.text("trust_local", "hint") == "hint" {
			continue
		}
		all = append(all, CodeRef{Format: code.Format, Text: code.Text})
	}
	seen := map[string]bool{}
	out := []CodeRef{}
	for _, ref := range append(all, read...) {
		text, ok := clean(ref.Text)
		if text == "" || !ok || seen[text] {
			continue
		}
		seen[text] = true
		out = append(out, CodeRef{Format: ref.Format, Text: text})
	}
	return out[:min(len(out), CodesMax)], nil
}

// resolve is what text names by the first handler that finds something.
func (r Runner) resolve(ctx context.Context, handlers []string, text string, kinds []string) ([]candidate, error) {
	for _, h := range handlers {
		var found []candidate
		var err error
		switch h {
		case "resolve.code":
			found, err = resolveCode(ctx, r.Pool, text)
		case "resolve.property_exact":
			// A label's code that names no row is never compared with a property value.
			if !codes.IsLabel(text) {
				found, err = resolvePropertyExact(ctx, r.Pool, text, kinds)
			}
		}
		if err != nil || len(found) > 0 {
			return found, err
		}
	}
	return nil, nil
}

func tagged(uid string, cands []candidate) found {
	return found{code: &CodeRef{Format: "tag_uid", Text: cleanUID(uid)}, cands: cands}
}

// searched is the kinds a search reads: the field's, then the definition's others; every kind
// when neither names one.
func searched(own, asked []string) []string {
	var out []string
	for _, kind := range append(slices.Clone(asked), own...) {
		if !slices.Contains(out, kind) && slices.Contains(Kinds(), kind) {
			out = append(out, kind)
		}
	}
	if len(out) == 0 && len(asked) == 0 {
		return Kinds()
	}
	return out
}
