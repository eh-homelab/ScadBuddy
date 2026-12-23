package devices

// A task's Print label button on the phone (#10360). The task's context block
// {"print_labels": ["spool:S-36", "location:<id>", ...]} names the labels. Core renders them
// with Python's labels route, as the device's owner, and sends the PDF to the saved label
// queue with the saved job options (labelprint.Service.PrintSaved), as the Labels page's
// "Print to label printer" does. Only a failed print is stored (labelprint.RecordFailure).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/labelprint"
)

// RouteLabels is the label in the MAC of the labels render a task's Print label asks for.
const RouteLabels = "device-labels"

// labelsBlock is the context block's key (tasks/widgets.py LABELS_BLOCK).
const labelsBlock = "print_labels"

// labelKinds are the kinds a print_labels entry names, by the prefix of their code
// (tasks/widgets.py LABEL_KINDS).
var labelKinds = map[string]string{"spool": "S", "location": "L"}

var uuidRef = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// LabelPrinter sends a labels PDF to the saved label queue: labelprint.Service.
type LabelPrinter interface {
	// CheckSaved is ErrNoQueue, or the saved options' refusal, before anything renders.
	CheckSaved(ctx context.Context) error
	PrintSaved(ctx context.Context, doc []byte, a *labelprint.Attempt) (labelprint.Sent, error)
	// RecordFailure keeps a print that failed before PrintSaved, which records its own.
	RecordFailure(ctx context.Context, a *labelprint.Attempt, cause error)
}

// labelsSent is the answer of task-labels: the job, and how many labels it holds.
type labelsSent struct {
	labelprint.Sent
	Labels int `json:"labels"`
}

// taskLabels is POST /api/v1/devices/task-labels?id=<task>&block=<context index>: print the
// labels the task's print_labels block names on the saved label queue. 202 with the job; 404
// for a task the device does not follow or an index that is no such block; 422
// label_ref_unknown for a code that names nothing of its kind; Python's answer as it is when
// the render fails; and labelprint.ProblemOf's for the print.
func (s *Store) taskLabels(r *http.Request, d Device) (any, error) {
	q := r.URL.Query()
	t, err := s.followedTask(r.Context(), d, q.Get("id"))
	if err != nil {
		return nil, err
	}
	refs, index, ok := labelsBlockAt(t, q.Get("block"))
	if !ok {
		return nil, notFound("block")
	}
	if s.Labels == nil {
		return nil, httpx.WithReason(http.StatusServiceUnavailable, "Label printing is not available here.",
			"label_printing_unavailable")
	}
	// A press again while the first still runs (the phone gave up waiting) would print the
	// labels twice. Once the first has ended, a press is a reprint.
	// The key is the parsed index, so block=1 and block=01 are one block.
	busy := d.ID + "/" + t.ID + "/" + strconv.Itoa(index)
	if _, running := s.labelsBusy.LoadOrStore(busy, struct{}{}); running {
		return nil, httpx.WithReason(http.StatusConflict,
			"These labels are still printing. Wait for them before you print them again.", "labels_printing")
	}
	defer s.labelsBusy.Delete(busy)
	spools, places, err := s.labelTargets(r.Context(), refs)
	if err != nil {
		return nil, err
	}
	if err := s.Labels.CheckSaved(r.Context()); err != nil {
		return nil, labelprint.ProblemOf(r, err)
	}
	body, err := json.Marshal(map[string]any{"spool_ids": spools, "location_ids": places, "format": "pdf"})
	if err != nil {
		return nil, err
	}
	a := labelprint.NewAttempt(labelprint.SourcePhone, len(refs))
	a.Principal = answerer(d)
	a.Begin(labelprint.StepRender)
	reply, err := s.python(r, d, t.ID, RouteLabels, http.MethodPost, "/api/v1/filament/labels",
		"application/json", body)
	if err != nil {
		s.Labels.RecordFailure(r.Context(), a, err)
		return nil, err
	}
	if reply.Status != http.StatusOK {
		s.Labels.RecordFailure(r.Context(), a, fmt.Errorf("the labels route answered HTTP %d", reply.Status))
		return reply, nil
	}
	if !strings.HasPrefix(reply.MediaType, "application/pdf") {
		s.Labels.RecordFailure(r.Context(), a, errors.New("the labels did not render as a PDF"))
		return nil, httpx.WithReason(http.StatusBadGateway, "The labels did not render as a PDF.", "labels_not_pdf")
	}
	sent, err := s.Labels.PrintSaved(r.Context(), reply.Body, a)
	if err != nil {
		return nil, labelprint.ProblemOf(r, err)
	}
	return &crud.Reply{Status: http.StatusAccepted, Value: labelsSent{Sent: sent, Labels: len(refs)}}, nil
}

// labelsBlockAt is the entries of the print_labels block at index of t's context, and the
// index as a number.
func labelsBlockAt(t DeviceTask, index string) ([]string, int, bool) {
	i, err := strconv.Atoi(index)
	if err != nil || i < 0 || i >= len(t.Context) {
		return nil, 0, false
	}
	m, _ := t.Context[i].(map[string]any)
	list, _ := m[labelsBlock].([]any)
	if len(m) != 1 || len(list) == 0 {
		return nil, 0, false
	}
	refs := make([]string, 0, len(list))
	for _, raw := range list {
		ref, ok := raw.(string)
		if !ok {
			return nil, 0, false
		}
		refs = append(refs, ref)
	}
	return refs, i, true
}

// labelTargets are the spools' and places' ids the entries name, in their order. An id goes
// on as it is (Python's render answers 404 for one it lacks); a code is resolved here.
func (s *Store) labelTargets(ctx context.Context, refs []string) (spools, places []string, err error) {
	spools, places = []string{}, []string{}
	for _, entry := range refs {
		kind, ref, _ := strings.Cut(entry, ":")
		prefix, known := labelKinds[kind]
		id := ""
		if uuidRef.MatchString(ref) {
			id = ref
		} else if p, _, ok := codes.ParseCode(ref); known && ok && p == prefix {
			res, err := codes.Resolve(ctx, s.Pool, ref)
			if err != nil {
				return nil, nil, err
			}
			if res != nil && res.Kind == kind {
				id = res.ID
			}
		}
		if !known || id == "" {
			return nil, nil, invalid("label_ref_unknown", "Nothing has the code "+ref+".")
		}
		if kind == "spool" {
			spools = append(spools, id)
		} else {
			places = append(places, id)
		}
	}
	return spools, places, nil
}
