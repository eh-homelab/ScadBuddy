package ghsecrets

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Runs of a secret's workflows (#8013): the failed ones, what their failed jobs said, and a
// re-run of their failed jobs. Each call mints its own token, for the one repository and with only
// the permissions it needs.

// ErrNotModified says that a list is as it was when GitHub gave its ETag.
var ErrNotModified = errors.New("ghsecrets: not modified")

// runsPage is how many of a workflow's newest failed runs one FailedRuns reads.
const runsPage = 20

// Run is a GitHub Actions workflow run at its latest attempt.
type Run struct {
	Owner, Repo string
	ID          int64
	Attempt     int
	// Status is "completed" once the attempt ended, and Conclusion what it came to.
	Status, Conclusion string
	// StartedAt is when the attempt started.
	StartedAt time.Time
	// HeadRepo is the full name of the repository the run's code is from: a fork's for a pull
	// request from one.
	HeadRepo string
}

// Own is whether the run's code is the repository's own, not a fork's.
func (r Run) Own() bool { return strings.EqualFold(r.HeadRepo, r.Owner+"/"+r.Repo) }

type runAnswer struct {
	ID         int64     `json:"id"`
	Attempt    int       `json:"run_attempt"`
	Status     string    `json:"status"`
	Conclusion string    `json:"conclusion"`
	StartedAt  time.Time `json:"run_started_at"`
	HeadRepo   struct {
		FullName string `json:"full_name"`
	} `json:"head_repository"`
}

func (a runAnswer) run(owner, repo string) Run {
	return Run{Owner: owner, Repo: repo, ID: a.ID, Attempt: a.Attempt, Status: a.Status, Conclusion: a.Conclusion,
		StartedAt: a.StartedAt, HeadRepo: a.HeadRepo.FullName}
}

func repoPath(owner, repo string) string {
	return "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo)
}

// listTokenLife is how long FailedRuns keeps a token: GitHub's end after an hour.
const listTokenLife = 50 * time.Minute

// listToken is one repository's token. Its mu is held while the token is minted, so that a
// repository's callers share one mint and no other repository waits for it.
type listToken struct {
	mu    sync.Mutex
	token string
	until time.Time
}

// drop forgets token, unless another has taken its place.
func (l *listToken) drop(token string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.token == token {
		l.token, l.until = "", time.Time{}
	}
}

// listOf is repo's entry in lists.
func (w *Writer) listOf(repo string) *listToken {
	w.listsMu.Lock()
	defer w.listsMu.Unlock()
	if w.lists == nil {
		w.lists = map[string]*listToken{}
	}
	held := w.lists[repo]
	if held == nil {
		held = &listToken{}
		w.lists[repo] = held
	}
	return held
}

// listToken is the token that lists repo's runs, `actions: read` alone. It is kept, since GitHub's
// answers vary by the Authorization header: another token's ETag may never match.
func (w *Writer) listToken(ctx context.Context, repo string) (string, error) {
	held := w.listOf(repo)
	held.mu.Lock()
	defer held.mu.Unlock()
	if w.cfg.Now().Before(held.until) {
		return held.token, nil
	}
	until := w.cfg.Now().Add(listTokenLife)
	token, err := w.mint(ctx, repo, map[string]string{"actions": "read"})
	if err != nil {
		return "", err
	}
	held.token, held.until = token, until
	return token, nil
}

// FailedRuns lists the newest failed runs of a workflow (its file's name). etag is the one the last
// call answered: a list that has not changed since is ErrNotModified.
// https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow
func (w *Writer) FailedRuns(ctx context.Context, owner, repo, file, etag string) ([]Run, string, error) {
	token, err := w.listToken(ctx, repo)
	if err != nil {
		return nil, "", err
	}
	var answer struct {
		Runs []runAnswer `json:"workflow_runs"`
	}
	etag, err = w.send(ctx, token, http.MethodGet, fmt.Sprintf("%s/actions/workflows/%s/runs?status=failure&per_page=%d",
		repoPath(owner, repo), url.PathEscape(file), runsPage), etag, nil, &answer, http.StatusOK)
	if err != nil {
		if !errors.Is(err, ErrNotModified) {
			w.listOf(repo).drop(token) // GitHub may have ended it
		}
		return nil, etag, err
	}
	runs := make([]Run, len(answer.Runs))
	for i, a := range answer.Runs {
		runs[i] = a.run(owner, repo)
	}
	return runs, etag, nil
}

// ReadRun reads a run at its latest attempt.
func (w *Writer) ReadRun(ctx context.Context, owner, repo string, id int64) (Run, error) {
	token, err := w.mint(ctx, repo, map[string]string{"actions": "read"})
	if err != nil {
		return Run{}, err
	}
	var a runAnswer
	if err := w.do(ctx, token, http.MethodGet, fmt.Sprintf("%s/actions/runs/%d", repoPath(owner, repo), id), nil, &a,
		http.StatusOK); err != nil {
		return Run{}, err
	}
	return a.run(owner, repo), nil
}

// Failure is one error that a failed job of a run reported.
type Failure struct {
	// Started and Ended are the job's.
	Started, Ended time.Time
	Message        string
}

// Failures reads the errors that the failed jobs of the run's attempt reported: the failure
// annotations of each job's check run, which hold every `::error::` line of its log. The log itself
// is not read: GitHub answers it with a redirect to a storage host, and it holds whatever the job
// printed, such as a pull request's diff.
// https://docs.github.com/en/rest/checks/runs#list-check-run-annotations
func (w *Writer) Failures(ctx context.Context, r Run) ([]Failure, error) {
	token, err := w.mint(ctx, r.Repo, map[string]string{"actions": "read", "checks": "read"})
	if err != nil {
		return nil, err
	}
	base := repoPath(r.Owner, r.Repo)
	var jobs struct {
		Jobs []struct {
			ID          int64     `json:"id"`
			Conclusion  string    `json:"conclusion"`
			StartedAt   time.Time `json:"started_at"`
			CompletedAt time.Time `json:"completed_at"`
		} `json:"jobs"`
	}
	if err := w.do(ctx, token, http.MethodGet, fmt.Sprintf("%s/actions/runs/%d/attempts/%d/jobs?per_page=100", base, r.ID, r.Attempt),
		nil, &jobs, http.StatusOK); err != nil {
		return nil, err
	}
	var out []Failure
	for _, j := range jobs.Jobs {
		if j.Conclusion != "failure" {
			continue
		}
		var notes []struct {
			Level   string `json:"annotation_level"`
			Message string `json:"message"`
		}
		if err := w.do(ctx, token, http.MethodGet, fmt.Sprintf("%s/check-runs/%d/annotations?per_page=100", base, j.ID),
			nil, &notes, http.StatusOK); err != nil {
			return nil, err
		}
		for _, n := range notes {
			if n.Level == "failure" {
				out = append(out, Failure{Started: j.StartedAt, Ended: j.CompletedAt, Message: n.Message})
			}
		}
	}
	return out, nil
}

// Rerun re-runs the failed jobs of a run, and the jobs that need them, as its next attempt.
// https://docs.github.com/en/rest/actions/workflow-runs#re-run-failed-jobs-from-a-workflow-run
func (w *Writer) Rerun(ctx context.Context, r Run) error {
	token, err := w.mint(ctx, r.Repo, map[string]string{"actions": "write"})
	if err != nil {
		return err
	}
	if err := w.do(ctx, token, http.MethodPost, fmt.Sprintf("%s/actions/runs/%d/rerun-failed-jobs", repoPath(r.Owner, r.Repo), r.ID),
		nil, nil, http.StatusCreated); err != nil {
		return err
	}
	w.log.InfoContext(ctx, "github run re-run", "owner", r.Owner, "repo", r.Repo, "run", r.ID, "attempt", r.Attempt)
	return nil
}
