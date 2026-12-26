package devices

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/find"
)

// finder is the finder over the area's pool. It needs no area find: a device's routes run it
// themselves.
func (s *Store) finder() find.Runner {
	return find.Runner{Pool: s.Pool, Defs: find.Store{Pool: s.Pool}, Photo: s.Photo, Now: s.Now}
}

// find is POST /api/v1/devices/find: POST /api/v1/find for a paired device, for the phone's
// pickers. It reads what a task scan reads, with no owner filter: a spool, a place or an item
// has no owner.
func (s *Store) find(r *http.Request, _ Device) (any, error) {
	req, err := find.ReadRequest(r)
	if err != nil {
		return nil, err
	}
	return s.finder().Find(r.Context(), req)
}

// scanDefinition is the finder a task's field runs: the one its "x-find" names
// ({"definition": "task.load_spool"}), else find.TaskScan.
func scanDefinition(schema map[string]any, field string) string {
	props, _ := schema["properties"].(map[string]any)
	prop, _ := props[field].(map[string]any)
	tuned, _ := prop["x-find"].(map[string]any)
	if id, _ := tuned["definition"].(string); id != "" {
		return id
	}
	return find.TaskScan
}

// scannable is the definition id when it takes the scan's request, else find.TaskScan, else its
// seed: a field that names no definition, a picker, one with a step that refuses or a stored one
// that no longer runs still scans.
func scannable(ctx context.Context, defs find.Definitions, id string, req find.Request) (find.Definition, error) {
	d, ok, err := defs.Load(ctx, id)
	if err != nil && !errors.Is(err, find.ErrCannotRun) {
		return find.Definition{}, err
	}
	if ok && d.Takes(req) {
		return d, nil
	}
	if id != find.TaskScan {
		slog.WarnContext(ctx, "a task's field names a finder definition that does not scan; "+find.TaskScan+" runs", "definition", id)
		if d, _, err = defs.Load(ctx, find.TaskScan); err != nil || d.Takes(req) {
			return d, err
		}
	}
	slog.WarnContext(ctx, "the edited "+find.TaskScan+" does not scan; its seed runs", "definition", find.TaskScan)
	return find.Seeds()[find.TaskScan], nil
}

// lookUp runs the finder over what a device read for a field that takes want. A read that
// holds no code and no UID finds nothing; it never lists.
func (s *Store) lookUp(ctx context.Context, definition string, want expects, read []find.CodeRef, uid string) (ScanResult, error) {
	if len(read) == 0 && uid == "" {
		return ScanResult{Find: &find.Reply{Groups: []find.Group{},
			Group: find.Offer{Current: find.ByCodeThenKind, Offered: find.Groupings}}}, nil
	}
	texts := func(items []string) []any {
		out := make([]any, len(items))
		for i, item := range items {
			out[i] = item
		}
		return out
	}
	finder := s.finder()
	req := find.Request{
		Overrides: map[string]map[string]any{"filter": {"kinds": texts(want.kinds), "codes": texts(want.codes)}}}
	for _, c := range read {
		req.Codes = append(req.Codes, find.Code{Format: c.Format, Text: c.Text})
	}
	req.Codes = req.Codes[:min(len(req.Codes), find.CodesMax)]
	if uid != "" {
		req.TagUIDs = []string{uid}
	}
	d, err := scannable(ctx, finder.Defs, definition, req)
	if err != nil {
		return ScanResult{}, err
	}
	req.Definition = d.ID
	reply, err := finder.With(ctx, d, req)
	if err != nil {
		return ScanResult{}, err
	}
	return s.settle(ctx, reply)
}

// settle is the reply with the one thing it names in Code, Resolved and Fits: the accepted
// hit; else the only thing a ScadBuddy code or a bound tag named, when the field takes it (a
// photo may show the box's EAN too); else, when no other hit fits, the only thing that such a
// code or an equal value named, which the field does not take, so the app can say why. In
// every other case they are empty, so an app that reads only them never fills a field with
// one of several.
func (s *Store) settle(ctx context.Context, reply find.Reply) (ScanResult, error) {
	out := ScanResult{Find: &reply}
	if reply.Accept != nil {
		return s.named(ctx, out, reply.Accept.Code, true)
	}
	hits := map[string]find.Hit{}
	for _, g := range reply.Groups {
		for _, sec := range g.Sections {
			for _, h := range sec.Hits {
				if old, seen := hits[h.Ref]; !seen || h.Strength < old.Strength {
					hits[h.Ref] = h
				}
			}
		}
	}
	var labelled, refused []find.Hit
	fits := false
	for _, h := range hits {
		if h.Strength == find.ExactCode {
			labelled = append(labelled, h)
		} else if h.Strength == find.ExactField && !h.Fits {
			refused = append(refused, h)
		}
		fits = fits || h.Fits
	}
	switch {
	case len(labelled) == 1 && (labelled[0].Fits || !fits):
		return s.named(ctx, out, labelled[0].Code, labelled[0].Fits)
	case len(labelled) == 0 && !fits && len(refused) == 1:
		return s.named(ctx, out, refused[0].Code, false)
	}
	return out, nil
}

// named is out with the thing of code in Code, Resolved and Fits, as GET /api/v1/codes/{code}
// answers it.
func (s *Store) named(ctx context.Context, out ScanResult, code string, fits bool) (ScanResult, error) {
	resolved, err := codes.Resolve(ctx, s.Pool, code)
	if err != nil || resolved == nil {
		return out, err
	}
	out.Code, out.Resolved, out.Fits = &resolved.Code, resolved, fits
	return out, nil
}
