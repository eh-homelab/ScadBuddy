package rotator

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// mayHaveReached decides whether a failed continue leaves the sessions to core (#9211). Each
// row pins one kind of failure, so an edit to it or to transient that changes the answer fails.
func TestMayHaveReached(t *testing.T) {
	problem := func(status int) error { return &registry.ProblemError{Status: status} }
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"no error", nil, false},
		{"not sent", fmt.Errorf("continue: %w", registry.ErrNotSent), false},
		{"unknown machine", fmt.Errorf("%w: %w", registry.ErrUnknownMachine, problem(http.StatusNotFound)), false},
		{"route missing", registry.ErrRouteMissing, false},
		{"400", problem(http.StatusBadRequest), false},
		{"404 with a reason", &registry.ProblemError{Status: http.StatusNotFound, Reason: "unknown-rotation"}, false},
		{"409", problem(http.StatusConflict), false},
		{"422", problem(http.StatusUnprocessableEntity), false},
		{"408", problem(http.StatusRequestTimeout), true},
		{"429", problem(http.StatusTooManyRequests), true},
		{"500", problem(http.StatusInternalServerError), true},
		{"503", problem(http.StatusServiceUnavailable), true},
		{"2xx that does not decode", fmt.Errorf("decode the answer: %w", errors.New("unexpected EOF")), true},
		{"sent with no reply", fmt.Errorf("Post: %w", errors.New("connection reset by peer")), true},
		// A context that ends while the call is out may have reached core.
		{"context canceled", context.Canceled, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := mayHaveReached(c.err); got != c.want {
				t.Fatalf("mayHaveReached(%v) = %v, want %v", c.err, got, c.want)
			}
		})
	}
}
