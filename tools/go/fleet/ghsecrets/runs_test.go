package ghsecrets

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"
)

// actions is a GitHub that answers each path with a body, and writes down what it was asked and
// the permissions of the token each request carried.
func actions(t *testing.T, answers map[string]string) (*Writer, *[]string) {
	t.Helper()
	calls, held := &[]string{}, ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/app/installations/77/access_tokens" {
			var ask struct {
				Permissions  map[string]string `json:"permissions"`
				Repositories []string          `json:"repositories"`
			}
			_ = json.NewDecoder(r.Body).Decode(&ask)
			if !slices.Equal(ask.Repositories, []string{"widgets"}) {
				t.Errorf("a token for %q", ask.Repositories)
			}
			raw, _ := json.Marshal(ask.Permissions)
			held = string(raw)
			w.WriteHeader(201)
			_ = json.NewEncoder(w).Encode(map[string]any{"token": ghToken, "permissions": ask.Permissions,
				"repositories": []map[string]any{{"name": "widgets"}}})
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+ghToken {
			t.Errorf("%s: not the installation token", r.URL.Path)
		}
		*calls = append(*calls, r.Method+" "+r.URL.RequestURI()+" "+held)
		body, ok := answers[r.URL.Path]
		w.Header().Set("ETag", `"one"`)
		switch {
		case !ok:
			w.WriteHeader(404)
		case r.Header.Get("If-None-Match") == `"one"`:
			w.WriteHeader(304)
		case r.Method == "POST":
			w.WriteHeader(201)
			_, _ = io.WriteString(w, body)
		default:
			_, _ = io.WriteString(w, body)
		}
	}))
	t.Cleanup(srv.Close)
	w, err := New(Config{AppID: appID, InstallationID: installationID, PrivateKey: testKey(t), BaseURL: srv.URL,
		Logger: slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))})
	if err != nil {
		t.Fatal(err)
	}
	return w, calls
}

const runJSON = `{"id":42,"run_attempt":2,"status":"completed","conclusion":"failure",
	"run_started_at":"2026-12-24T01:00:00Z","head_repository":{"full_name":"Acme/widgets"}}`

func TestRuns(t *testing.T) {
	ctx := context.Background()
	w, calls := actions(t, map[string]string{
		"/repos/acme/widgets/actions/workflows/claude.yml/runs": `{"workflow_runs":[` + runJSON + `]}`,
		"/repos/acme/widgets/actions/runs/42":                   runJSON,
		"/repos/acme/widgets/actions/runs/42/attempts/2/jobs": `{"jobs":[
			{"id":7,"conclusion":"success"},
			{"id":8,"conclusion":"failure","started_at":"2026-12-24T01:01:00Z","completed_at":"2026-12-24T01:05:00Z"}]}`,
		"/repos/acme/widgets/check-runs/8/annotations": `[{"annotation_level":"warning","message":"old"},
			{"annotation_level":"failure","message":"You've hit your limit"}]`,
		"/repos/acme/widgets/actions/runs/42/rerun-failed-jobs": `{}`,
	})
	want := Run{Owner: "acme", Repo: "widgets", ID: 42, Attempt: 2, Status: "completed", Conclusion: "failure",
		StartedAt: time.Date(2026, 12, 24, 1, 0, 0, 0, time.UTC), HeadRepo: "Acme/widgets"}

	runs, etag, err := w.FailedRuns(ctx, "acme", "widgets", "claude.yml", "")
	if err != nil || len(runs) != 1 || runs[0] != want || !runs[0].Own() || etag == "" {
		t.Fatalf("%+v %q %v", runs, etag, err)
	}
	if _, again, err := w.FailedRuns(ctx, "acme", "widgets", "claude.yml", etag); !errors.Is(err, ErrNotModified) || again != etag {
		t.Errorf("the same list: %q %v", again, err)
	}
	if run, err := w.ReadRun(ctx, "acme", "widgets", 42); err != nil || run != want {
		t.Errorf("%+v %v", run, err)
	}
	failures, err := w.Failures(ctx, want)
	if err != nil || len(failures) != 1 || failures[0].Message != "You've hit your limit" ||
		failures[0].Started.Minute() != 1 || failures[0].Ended.Minute() != 5 {
		t.Errorf("%+v %v", failures, err)
	}
	if err := w.Rerun(ctx, want); err != nil {
		t.Error(err)
	}
	const list = `GET /repos/acme/widgets/actions/workflows/claude.yml/runs?status=failure&per_page=20 {"actions":"read"}`
	if want := []string{list, list,
		`GET /repos/acme/widgets/actions/runs/42 {"actions":"read"}`,
		`GET /repos/acme/widgets/actions/runs/42/attempts/2/jobs?per_page=100 {"actions":"read","checks":"read"}`,
		`GET /repos/acme/widgets/check-runs/8/annotations?per_page=100 {"actions":"read","checks":"read"}`,
		`POST /repos/acme/widgets/actions/runs/42/rerun-failed-jobs {"actions":"write"}`,
	}; !slices.Equal(*calls, want) {
		t.Errorf("asked %q", *calls)
	}
	if _, err := w.ReadRun(ctx, "acme", "widgets", 43); !errors.Is(err, ErrNotFound) {
		t.Errorf("a run that is gone: %v", err)
	}
	if (Run{Owner: "acme", Repo: "widgets"}).Own() {
		t.Error("a run with no head repository is taken for the repository's own")
	}
}

func TestTheListKeepsItsTokenWhileItWorks(t *testing.T) {
	var minted int
	status, now := 200, time.Date(2026, 12, 24, 1, 0, 0, 0, time.UTC)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" {
			minted++
			w.WriteHeader(201)
			_, _ = io.WriteString(w, `{"token":"`+ghToken+`","permissions":{"actions":"read"},"repositories":[{"name":"widgets"}]}`)
			return
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(srv.Close)
	w, err := New(Config{AppID: appID, InstallationID: installationID, PrivateKey: testKey(t), BaseURL: srv.URL,
		Logger: slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)), Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	list := func(want int) {
		t.Helper()
		_, _, _ = w.FailedRuns(context.Background(), "acme", "widgets", "claude.yml", "")
		if minted != want {
			t.Errorf("minted %d tokens, want %d", minted, want)
		}
	}
	list(1)
	list(1)
	now = now.Add(listTokenLife)
	list(2)
	status = 401
	list(2)
	list(3)
}

func TestASlowMintHoldsBackOnlyItsOwnRepository(t *testing.T) {
	asked, answer := make(chan struct{}, 2), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			_, _ = io.WriteString(w, `{}`)
			return
		}
		var ask struct {
			Repositories []string `json:"repositories"`
		}
		_ = json.NewDecoder(r.Body).Decode(&ask)
		if slices.Equal(ask.Repositories, []string{"slow"}) {
			asked <- struct{}{}
			<-answer
		}
		w.WriteHeader(201)
		_ = json.NewEncoder(w).Encode(map[string]any{"token": ghToken, "permissions": map[string]string{"actions": "read"},
			"repositories": []map[string]any{{"name": ask.Repositories[0]}}})
	}))
	t.Cleanup(srv.Close)
	release := sync.OnceFunc(func() { close(answer) })
	t.Cleanup(release)
	w, err := New(Config{AppID: appID, InstallationID: installationID, PrivateKey: testKey(t), BaseURL: srv.URL,
		Logger: slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))})
	if err != nil {
		t.Fatal(err)
	}
	list := func(repo string) <-chan error {
		done := make(chan error, 1)
		go func() {
			_, _, err := w.FailedRuns(context.Background(), "acme", repo, "claude.yml", "")
			done <- err
		}()
		return done
	}
	slow := []<-chan error{list("slow"), list("slow")}
	<-asked
	select {
	case err := <-list("widgets"):
		if err != nil {
			t.Error(err)
		}
	case <-time.After(10 * time.Second):
		t.Error("another repository's list waited for the slow mint")
	}
	release()
	for _, done := range slow {
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
	if len(asked) != 0 {
		t.Error("two lists of one repository minted two tokens")
	}
}

func TestAnEndedTokenDoesNotTakeItsSuccessorWithIt(t *testing.T) {
	l := &listToken{token: "new", until: time.Unix(1, 0)}
	l.drop("old")
	if l.token != "new" || l.until.IsZero() {
		t.Errorf("dropped %q for another", l.token)
	}
	l.drop("new")
	if l.token != "" || !l.until.IsZero() {
		t.Errorf("kept %q", l.token)
	}
}

func TestFinal(t *testing.T) {
	answer := func(status int, msg string) error { return &statusError{status, msg} }
	for err, want := range map[error]bool{
		answer(403, "Resource not accessible by integration"):   true,
		errors.Join(ErrNotFound, answer(404, "Not Found")):      true,
		notInstalled(answer(422, "no such repository")):         true,
		answer(403, "You have exceeded a secondary rate limit"): false,
		answer(429, "too many"):                                 false,
		answer(408, "time-out"):                                 false,
		answer(502, "Server Error"):                             false,
		errors.New("connection reset"):                          false,
	} {
		if got := Final(err); got != want {
			t.Errorf("%v: %v, want %v", err, got, want)
		}
	}
}
