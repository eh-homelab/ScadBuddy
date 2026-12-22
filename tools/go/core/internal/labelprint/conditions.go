package labelprint

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// The conditions of the label queues and printers that a person must act on (#9037): read
// from CUPS by the poll (watch.go), kept as the current set in label_print_conditions, one row
// per server, queue and kind, and listed by GET /api/v1/label-printing/conditions for "Needs
// you". The table's triggers publish needs_you.changed of source NeedsYouSource when the set
// changes.

// The kinds of a condition.
const (
	// KindQueueStopped is a queue whose printer-state is stopped (RFC 8011 section 5.4.11).
	KindQueueStopped = "queue_stopped"
	// KindQueueNotAccepting is a queue whose printer-is-accepting-jobs is false (section 5.4.23).
	KindQueueNotAccepting = "queue_not_accepting"
	// KindPaused, KindMediaEmpty, KindMediaNeeded, KindCoverOpen and KindDoorOpen are the
	// printer-state-reasons 'paused', 'media-empty', 'media-needed', 'cover-open' and
	// 'door-open' (section 5.4.12).
	KindPaused      = "paused"
	KindMediaEmpty  = "media_empty"
	KindMediaNeeded = "media_needed"
	KindCoverOpen   = "cover_open"
	KindDoorOpen    = "door_open"
	// KindPrinterError is any other reason of severity error; its detail names the reasons.
	KindPrinterError = "printer_error"
	// KindJobWaiting is a job that is not completed and older than the wait threshold; its
	// detail is the oldest such job's id, and its since when that job was made.
	KindJobWaiting = "job_waiting"
)

// NeedsYouSource is the needs_you.changed source of the conditions (bus.NeedsYouSources).
const NeedsYouSource = "label_printers"

// The wait threshold, the stored setting WaitSetting in minutes.
const (
	// WaitSetting names the stored setting: how many minutes a job may wait before it is a
	// condition. No row, or JSON null, is DefaultWait.
	WaitSetting = "filament_label_job_wait_minutes"
	// DefaultWait is the threshold when none is stored.
	DefaultWait = 10 * time.Minute
	// maxWaitMinutes is the most minutes the setting takes (Python's SettingsPatch bound).
	maxWaitMinutes = 1440
)

// reasonKinds are the reasons a person acts on, by keyword without its suffix.
var reasonKinds = map[string]string{
	"paused":       KindPaused,
	"media-empty":  KindMediaEmpty,
	"media-needed": KindMediaNeeded,
	"cover-open":   KindCoverOpen,
	"door-open":    KindDoorOpen,
}

// Condition is one condition of a queue. Since is when it began: for a job, when the job was
// made; for any other kind, when a poll first saw it, which the store keeps while it lasts.
type Condition struct {
	Queue  string    `json:"queue"`
	Kind   string    `json:"kind"`
	Detail string    `json:"detail"`
	Since  time.Time `json:"since"`
}

// splitReason is a printer-state-reasons keyword without its severity suffix, and that
// suffix ("report", "warning", "error", or "" for none), as RFC 8011 section 5.4.12 defines
// them.
// https://www.rfc-editor.org/rfc/rfc8011#section-5.4.12
func splitReason(reason string) (keyword, severity string) {
	for _, s := range []string{"report", "warning", "error"} {
		if k, ok := strings.CutSuffix(reason, "-"+s); ok {
			return k, s
		}
	}
	return reason, ""
}

// Conditions are the conditions of the queues and jobs at now, sorted by queue and kind. A
// reason counts only with the suffix -error or with none; -report and -warning are left out,
// and so is 'none'. A reason with no suffix that is not one of reasonKinds is left out too. A
// job counts when it was made at least wait before now; the oldest such job of each queue is
// its job_waiting condition.
func Conditions(queues []Queue, jobs []WaitingJob, now time.Time, wait time.Duration) []Condition {
	var out []Condition
	for _, q := range queues {
		if q.State == "stopped" {
			out = append(out, Condition{Queue: q.Name, Kind: KindQueueStopped, Detail: clip(q.StateMessage), Since: now})
		}
		if !q.Accepting {
			out = append(out, Condition{Queue: q.Name, Kind: KindQueueNotAccepting, Since: now})
		}
		seen := map[string]bool{}
		var errs []string
		for _, r := range q.StateReasons {
			keyword, severity := splitReason(r)
			if keyword == "none" || severity == "report" || severity == "warning" {
				continue
			}
			kind, known := reasonKinds[keyword]
			switch {
			case known && !seen[kind]:
				seen[kind] = true
				out = append(out, Condition{Queue: q.Name, Kind: kind, Since: now})
			case !known && severity == "error" && !slices.Contains(errs, keyword):
				errs = append(errs, keyword)
			}
		}
		if len(errs) > 0 {
			slices.Sort(errs)
			out = append(out, Condition{Queue: q.Name, Kind: KindPrinterError, Detail: clip(strings.Join(errs, ", ")), Since: now})
		}
	}
	oldest := map[string]WaitingJob{}
	for _, j := range jobs {
		if j.Created.IsZero() || now.Sub(j.Created) < wait {
			continue
		}
		if o, ok := oldest[j.Queue]; !ok || j.Created.Before(o.Created) || (j.Created.Equal(o.Created) && j.ID < o.ID) {
			oldest[j.Queue] = j
		}
	}
	for queue, j := range oldest {
		out = append(out, Condition{Queue: queue, Kind: KindJobWaiting, Detail: strconv.Itoa(int(j.ID)), Since: j.Created})
	}
	slices.SortFunc(out, func(a, b Condition) int {
		if c := strings.Compare(a.Queue, b.Queue); c != 0 {
			return c
		}
		return strings.Compare(a.Kind, b.Kind)
	})
	return out
}

// clip is s cut to messageLimit characters.
func clip(s string) string {
	if r := []rune(s); len(r) > messageLimit {
		return string(r[:messageLimit])
	}
	return s
}

// ReplaceConditions makes conds the set of server's conditions, in one transaction under an
// advisory lock of the server, and says whether the set changed. A condition that continues
// keeps its since, except a job_waiting whose job is another one; each row's updated_at is
// now. A row is written only where it changes, and the table's triggers publish
// needs_you.changed once per transaction for an insert, a delete, or a change of detail or
// since: a poll that finds the set as it was publishes nothing.
func ReplaceConditions(ctx context.Context, pool *pgxpool.Pool, server string, now time.Time, conds []Condition) (bool, error) {
	now = now.UTC().Truncate(time.Microsecond)
	tx, err := pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
		"label_print_conditions:"+server); err != nil {
		return false, err
	}
	type key struct{ queue, kind string }
	type stored struct {
		detail string
		since  time.Time
	}
	rows, err := tx.Query(ctx, `SELECT queue, kind, detail, since FROM label_print_conditions WHERE server = $1`, server)
	if err != nil {
		return false, err
	}
	old := map[key]stored{}
	for rows.Next() {
		var k key
		var s stored
		if err := rows.Scan(&k.queue, &k.kind, &s.detail, &s.since); err != nil {
			rows.Close()
			return false, err
		}
		old[k] = s
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return false, err
	}
	changed := false
	for _, c := range conds {
		k := key{c.Queue, c.Kind}
		since := c.Since.UTC().Truncate(time.Microsecond)
		if since.IsZero() {
			since = now
		}
		was, ok := old[k]
		if !ok {
			changed = true
			if _, err := tx.Exec(ctx, `INSERT INTO label_print_conditions (server, queue, kind, detail, since, updated_at)
				VALUES ($1, $2, $3, $4, $5, $6)`, server, c.Queue, c.Kind, c.Detail, since, now); err != nil {
				return false, err
			}
			continue
		}
		delete(old, k)
		if c.Kind != KindJobWaiting || c.Detail == was.detail {
			since = was.since
		}
		if c.Detail != was.detail || !since.Equal(was.since) {
			changed = true
		}
		if _, err := tx.Exec(ctx, `UPDATE label_print_conditions SET detail = $4, since = $5, updated_at = $6
			WHERE server = $1 AND queue = $2 AND kind = $3`, server, c.Queue, c.Kind, c.Detail, since, now); err != nil {
			return false, err
		}
	}
	for k := range old {
		changed = true
		if _, err := tx.Exec(ctx, `DELETE FROM label_print_conditions WHERE server = $1 AND queue = $2 AND kind = $3`,
			server, k.queue, k.kind); err != nil {
			return false, err
		}
	}
	return changed, tx.Commit(ctx)
}

// ListConditions are the open conditions of every server, the oldest first.
func ListConditions(ctx context.Context, pool *pgxpool.Pool) ([]Condition, error) {
	rows, err := pool.Query(ctx, `SELECT queue, kind, detail, since FROM label_print_conditions
		ORDER BY since, queue, kind, server`)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Condition, error) {
		var c Condition
		err := row.Scan(&c.Queue, &c.Kind, &c.Detail, &c.Since)
		c.Since = c.Since.UTC()
		return c, err
	})
	if out == nil {
		out = []Condition{}
	}
	return out, err
}

// jobWait is the wait threshold: the stored WaitSetting, a whole number of minutes from 1 to
// maxWaitMinutes, else DefaultWait. A stored value out of that rule is logged and read as
// DefaultWait.
func (s *Service) jobWait(ctx context.Context) (time.Duration, error) {
	raw, err := s.setting(ctx, WaitSetting)
	if err != nil || raw == nil {
		return DefaultWait, err
	}
	var minutes *float64
	if err := json.Unmarshal(raw, &minutes); err != nil || minutes != nil &&
		(*minutes != float64(int(*minutes)) || *minutes < 1 || *minutes > maxWaitMinutes) {
		slog.WarnContext(ctx, "the stored label job wait is not a whole number of minutes from 1 to "+
			strconv.Itoa(maxWaitMinutes)+"; it reads as the default", "setting", WaitSetting,
			"default", DefaultWait.String())
		return DefaultWait, nil
	}
	if minutes == nil {
		return DefaultWait, nil
	}
	return time.Duration(*minutes) * time.Minute, nil
}

// Poll reads the server's queues and unfinished jobs, and makes their conditions the stored
// set of server (the row key of the server in the stored setting, StoredServer). It says how
// many conditions there are and whether the set changed. A failed read writes nothing, so the
// stored set stays as it was.
func (s *Service) Poll(ctx context.Context, server string, now time.Time) (int, bool, error) {
	c, err := s.client(ctx)
	if err != nil {
		return 0, false, err
	}
	c.Now = func() time.Time { return now }
	queues, err := c.Queues(ctx)
	if err != nil {
		return 0, false, fmt.Errorf("the queues: %w", err)
	}
	jobs, err := c.NotCompleted(ctx)
	if err != nil {
		return 0, false, fmt.Errorf("the jobs: %w", err)
	}
	wait, err := s.jobWait(ctx)
	if err != nil {
		return 0, false, err
	}
	conds := Conditions(queues, jobs, now, wait)
	changed, err := ReplaceConditions(ctx, s.Pool, server, now, conds)
	return len(conds), changed, err
}

func (s *Service) serveConditions(w http.ResponseWriter, r *http.Request) {
	conds, err := ListConditions(r.Context(), s.Pool)
	if err != nil {
		fail(w, r, err)
		return
	}
	if err := httpx.WriteJSON(w, map[string]any{"conditions": conds}); err != nil {
		fail(w, r, err)
	}
}
