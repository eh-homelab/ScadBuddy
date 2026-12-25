package fleet

// fleetd's routes for a shell (#11495): its recorder (`fleetd shell`, tools/go/fleetd/internal/shell)
// takes the shell once, then sends the recording as it grows. Each send names its offset, so one
// sent again after a lost answer is stored once, and each answer says whether a person stopped the
// shell. The bytes are asciicast v3 lines, which core stores as they come and never reads: whoever
// plays them takes them as untrusted text.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/metric/noop"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	castMediaType = "application/x-asciicast"
	// shellTextMax is the most bytes of a recording one send carries: fleetd's chunkMax is half.
	shellTextMax = 512 << 10
	// shellSendMax bounds a send's JSON: a recording's escapes are escaped again.
	shellSendMax = 2*shellTextMax + 4<<10
	// mergeParts is how many small parts at a recording's end are merged into one blob. A shell
	// with steady output sends a small part each second.
	mergeParts = 60
	// smallPart is the size under which a part is merged.
	smallPart = 128 << 10
)

var noMeter = noop.NewMeterProvider().Meter("")

// Routes are the recorder's routes, under /api/v1/internal/crud/fleet-rotator. Each is bound to the
// caller's machine.
func (s *Shells) Routes() []crud.Route {
	return []crud.Route{
		{Method: "POST", Path: "/machines/{machine_id}/shells/{shell_id}/start", Handle: s.start, MaxBody: smallBodyMax},
		{Method: "POST", Path: "/machines/{machine_id}/shells/{shell_id}/recording", Handle: s.record, MaxBody: shellSendMax},
	}
}

func shellParams(p crud.Params) (machine, id string, err error) {
	if machine, err = p.Match("machine_id", machinePattern); err != nil {
		return "", "", err
	}
	id, err = p.UUID("shell_id")
	return machine, id, err
}

// start gives the shell to its recorder, once: {command, record_input}. A shell that started, ended
// or waited longer than shellStartWithin is 409 shell-started. The setting and the opener's person
// check are read again, so a shell never starts after either went away.
func (s *Shells) start(r *http.Request, p crud.Params) (any, error) {
	machine, id, err := shellParams(p)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "cols", "rows")
	if err != nil {
		return nil, err
	}
	b.IntRange("cols", 1, terminalSizeMax)
	b.IntRange("rows", 1, terminalSizeMax)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var command *string
	var input bool
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		var by string
		err := tx.QueryRow(ctx, `SELECT opened_by FROM fleet_shells WHERE id = $1 AND machine_id = $2 AND deleted_at IS NULL FOR UPDATE`,
			id, machine).Scan(&by)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknownShell()
		}
		if err != nil {
			return err
		}
		if err := mayCommandLocking(ctx, tx, machine, by, TmuxShellSetting, false); err != nil {
			return err
		}
		err = tx.QueryRow(ctx, `UPDATE fleet_shells SET started_at = now(), seen_at = now()
			WHERE id = $1 AND started_at IS NULL AND ended_at IS NULL AND opened_at >= now() - $2::interval
			RETURNING command, record_input`, id, seconds(shellStartWithin)).Scan(&command, &input)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusConflict, "that shell started already, or may no longer start", "shell-started")
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	s.instruments().started.Add(ctx, 1)
	shellTold(ctx, s.Pool, id, machine, "started")
	out := map[string]any{"command": "", "record_input": input}
	if command != nil {
		out["command"] = *command
	}
	return out, nil
}

// sent is one send of a recorder.
type sent struct {
	offset, missing int64
	text            []byte
	sha             string
	end             bool
	code            int64
	reason          string
}

func readSent(r *http.Request) (sent, error) {
	b, err := crud.ReadBody(r, "offset", "text", "missing", "end")
	if err != nil {
		return sent{}, err
	}
	c := sent{offset: b.IntRange("offset", 0, offsetMax), missing: b.IntOr("missing", 0, 0, offsetMax),
		text: []byte(b.Text("text", 0, shellTextMax))}
	if n := len(c.text); n > shellTextMax || n > 0 && c.text[n-1] != '\n' {
		b.Fail([]string{"text"}, fmt.Sprintf("a part is whole lines, at most %d bytes", shellTextMax))
	}
	if e := b.Object("end", "exit_code", "reason"); e != nil {
		c.end = true
		c.code, c.reason = e.IntRange("exit_code", 0, 255), e.Choice("reason", "exited", "stopped", "closed")
		e.Done()
	}
	sum := sha256.Sum256(c.text)
	c.sha = hex.EncodeToString(sum[:])
	return c, b.Err()
}

// record stores a part of the recording at {offset}, or only marks the shell heard when {text} is
// empty, and answers {bytes, stop}: what core holds, and whether a person asked for the shell to
// end. {missing} counts the terminal bytes the recorder left out so far, and {end} says how the
// shell ended. A part core holds is answered as stored; other bytes at its offset are 409
// shell-offset. A shell the sweep ended as lost runs again.
func (s *Shells) record(r *http.Request, p crud.Params) (any, error) {
	machine, id, err := shellParams(p)
	if err != nil {
		return nil, err
	}
	c, err := readSent(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	out, ended, err := s.keep(ctx, r, machine, id, c)
	if err != nil {
		s.instruments().refused.Add(ctx, 1, metric.WithAttributes(attribute.String("reason", refusalOf(err))))
		return nil, err
	}
	if ended != nil {
		s.ended(ctx, id, machine, *ended)
	}
	if err := s.merge(ctx, id, c.end); err != nil {
		// The parts stay as they are, and play the same.
		slog.WarnContext(ctx, "a shell's parts were not merged", "shell", id, "error", err.Error())
	}
	return out, nil
}

// refusalOf is err's reason code for a metric, or error.
func refusalOf(err error) string {
	var p *httpx.Problem
	if errors.As(err, &p) {
		for _, f := range p.Extensions {
			if v, ok := f.Value.(string); ok && f.Key == "reason" {
				return v
			}
		}
	}
	return "error"
}

// shellEnd is how a shell ended, for its metrics.
type shellEnd struct {
	outcome string
	ran     time.Duration
}

func (s *Shells) ended(ctx context.Context, id, machine string, e shellEnd) {
	outcome := metric.WithAttributes(attribute.String("outcome", e.outcome))
	s.instruments().ended.Add(ctx, 1, outcome)
	s.instruments().duration.Record(ctx, e.ran.Seconds(), outcome)
	shellTold(ctx, s.Pool, id, machine, "ended")
}

// keep is record's transaction. The part's blob is put before the row that names it, outside any
// transaction: a send cut short leaves a blob that the same send, sent again, replaces.
func (s *Shells) keep(ctx context.Context, r *http.Request, machine, id string, c sent) (map[string]any, *shellEnd, error) {
	stored := false
	if len(c.text) > 0 {
		var err error
		if stored, err = s.place(ctx, r, machine, id, c); err != nil {
			return nil, nil, err
		}
	}
	var (
		held, missing int64
		asked, ended  *time.Time
		started       time.Time
		reason        *string
		end           *shellEnd
	)
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `SELECT bytes, missing_bytes, stop_asked_at, ended_at, end_reason, started_at FROM fleet_shells
			WHERE id = $1 AND machine_id = $2 AND started_at IS NOT NULL AND deleted_at IS NULL FOR UPDATE`, id, machine).
			Scan(&held, &missing, &asked, &ended, &reason, &started)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknownShell()
		}
		if err != nil {
			return err
		}
		if len(c.text) == 0 {
			if err := OwnMachine(ctx, tx, r, machine); err != nil {
				return err
			}
		}
		if !stored && len(c.text) > 0 {
			if held != c.offset {
				return shellOffset(held)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO fleet_shell_chunks (shell_id, byte_offset, size, sha256, key)
				VALUES ($1, $2, $3, $4, $5)`, id, c.offset, len(c.text), c.sha, partName(id, c.offset, int64(len(c.text)), c.sha)); err != nil {
				return err
			}
			held += int64(len(c.text))
		}
		over := ended != nil && (reason == nil || *reason != "lost")
		if over {
			if !stored && len(c.text) > 0 {
				return shellEnded()
			}
			return nil
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_shells SET bytes = $2, missing_bytes = greatest(missing_bytes, $3), seen_at = now(),
			ended_at = CASE WHEN $4 THEN now() END, end_reason = CASE WHEN $4 THEN $5 END, exit_code = CASE WHEN $4 THEN $6::int END
			WHERE id = $1`, id, held, c.missing, c.end, c.reason, c.code); err != nil {
			return err
		}
		if ended != nil && !c.end {
			// A shell that was lost runs again, so it is back in use: that clears its archive mark.
			if ready, err := archiveAsks(ctx, tx); err != nil {
				return err
			} else if ready {
				if _, err := tx.Exec(ctx, `UPDATE fleet_shells SET archived_at = NULL, archived_by = NULL
					WHERE id = $1 AND archived_at IS NOT NULL`, id); err != nil {
					return err
				}
			}
		}
		if c.end {
			end = &shellEnd{outcome: outcomeOf(c), ran: time.Since(started)}
		}
		return nil
	})
	if err != nil {
		var refused *httpx.Problem
		if !stored && len(c.text) > 0 && errors.As(err, &refused) && refused.Status == http.StatusNotFound {
			// The shell was deleted since place: its delete may have listed the blobs before this one.
			name := partName(id, c.offset, int64(len(c.text)), c.sha)
			if _, _, gone := s.Blobs.DeleteNamed(ctx, name); gone != nil {
				slog.WarnContext(ctx, "a part of a deleted shell's recording stays", "key", name, "error", gone.Error())
			}
		}
		return nil, nil, err
	}
	m := s.instruments()
	if !stored {
		m.bytes.Add(ctx, int64(len(c.text)))
	}
	if c.missing > missing {
		m.missing.Add(ctx, c.missing-missing)
	}
	return map[string]any{"bytes": held, "stop": asked != nil && !c.end}, end, nil
}

func outcomeOf(c sent) string {
	switch {
	case c.reason != "exited":
		return c.reason
	case c.code != 0:
		return "error"
	}
	return "ok"
}

func shellEnded() error {
	return httpx.WithReason(http.StatusConflict, "that shell has ended", "shell-ended")
}

func shellOffset(held int64) error {
	return httpx.WithReason(http.StatusConflict,
		fmt.Sprintf("core holds %d bytes of that recording, and other bytes at that offset", held), "shell-offset")
}

// partName is a part's readable key. The size is in it, so a merged part never has the name of the
// first part it holds, and the start of its SHA-256, so two sends of other bytes never share one.
func partName(id string, offset, size int64, sha string) string {
	return fmt.Sprintf("%s%020d-%d-%.16s.cast", shellPrefix(id), offset, size, sha)
}

// place puts the part's blob, unless core holds the part already: stored is then true. The caller's
// machine and the offset are checked first, so nothing is put for a send that will be refused.
func (s *Shells) place(ctx context.Context, r *http.Request, machine, id string, c sent) (stored bool, err error) {
	size := int64(len(c.text))
	var held int64
	// The part that holds the sent bytes' place, when core is past it. The recorder sends one part
	// at a time, so a part sent again is the last one, or is in the blob it was merged into since.
	var over shellPart
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		var ended bool
		err := tx.QueryRow(ctx, `SELECT bytes, ended_at IS NOT NULL AND end_reason IS DISTINCT FROM 'lost' FROM fleet_shells
			WHERE id = $1 AND machine_id = $2 AND started_at IS NOT NULL AND deleted_at IS NULL`, id, machine).Scan(&held, &ended)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknownShell()
		}
		if err == nil && held == c.offset && ended {
			return shellEnded()
		}
		if err != nil || held == c.offset {
			return err
		}
		err = tx.QueryRow(ctx, `SELECT byte_offset, key FROM fleet_shell_chunks
			WHERE shell_id = $1 AND byte_offset <= $2 AND byte_offset + size >= $2 + $3`, id, c.offset, size).Scan(&over.offset, &over.key)
		if errors.Is(err, pgx.ErrNoRows) {
			return shellOffset(held)
		}
		return err
	})
	if err != nil {
		return false, err
	}
	if held != c.offset {
		blobs, err := s.Blobs.Reader(ctx, []string{over.key})
		if err != nil {
			return false, err
		}
		body, err := blobs.Open(ctx, over.key)
		if err != nil {
			return false, err
		}
		defer body.Close()
		had := make([]byte, size)
		if _, err := io.CopyN(io.Discard, body, c.offset-over.offset); err != nil {
			return false, err
		}
		if _, err := io.ReadFull(body, had); err != nil {
			return false, err
		}
		if !bytes.Equal(had, c.text) {
			return false, shellOffset(held)
		}
		return true, nil
	}
	_, err = s.Blobs.PutNamed(ctx, blobstore.ShellKinds, blobstore.ShellKind, castMediaType, partName(id, c.offset, size, c.sha), c.text)
	return false, err
}

// merge makes one blob of the small parts at the recording's end, once there are mergeParts of
// them, or two when the shell ended (all): a long recording is then few objects. The merged blob is put first, then
// the rows change in one statement, then the small blobs go. A merge cut short leaves blobs that
// no part names, which deleteShell finds by their prefix.
func (s *Shells) merge(ctx context.Context, id string, all bool) error {
	parts, err := shellParts(ctx, s.Pool, id)
	if err != nil {
		return err
	}
	from, size := len(parts), int64(0)
	for from > 0 && parts[from-1].size < smallPart && size+parts[from-1].size <= blobstore.ShellPartMax {
		from--
		size += parts[from].size
	}
	small := parts[from:]
	if least := map[bool]int{false: mergeParts, true: 2}[all]; len(small) < least {
		return nil
	}
	keys := make([]string, len(small))
	for i, p := range small {
		keys[i] = p.key
	}
	blobs, err := s.Blobs.Reader(ctx, keys)
	if err != nil {
		return err
	}
	var body bytes.Buffer
	for _, key := range keys {
		part, err := blobs.Open(ctx, key)
		if err != nil {
			return err
		}
		_, err = io.Copy(&body, part)
		part.Close()
		if err != nil {
			return err
		}
	}
	if int64(body.Len()) != size {
		return fmt.Errorf("the parts hold %d bytes, not %d", body.Len(), size)
	}
	sum := sha256.Sum256(body.Bytes())
	name := partName(id, small[0].offset, size, hex.EncodeToString(sum[:]))
	if _, err := s.Blobs.PutNamed(ctx, blobstore.ShellKinds, blobstore.ShellKind, castMediaType, name, body.Bytes()); err != nil {
		return err
	}
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		// The shell's row orders this with a delete and with another merge.
		if tag, err := tx.Exec(ctx, `SELECT 1 FROM fleet_shells WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, id); err != nil {
			return err
		} else if tag.RowsAffected() == 0 {
			return unknownShell()
		}
		tag, err := tx.Exec(ctx, `DELETE FROM fleet_shell_chunks WHERE shell_id = $1 AND key = ANY($2)`, id, keys)
		if err != nil {
			return err
		}
		if int(tag.RowsAffected()) != len(keys) {
			return errors.New("the parts changed meanwhile")
		}
		_, err = tx.Exec(ctx, `INSERT INTO fleet_shell_chunks (shell_id, byte_offset, size, sha256, key) VALUES ($1, $2, $3, $4, $5)`,
			id, small[0].offset, size, hex.EncodeToString(sum[:]), name)
		return err
	})
	if err != nil {
		return err
	}
	for _, key := range keys {
		if _, _, err := s.Blobs.DeleteNamed(ctx, key); err != nil {
			return err
		}
	}
	return nil
}

// ObserveShells registers the gauge scadbuddy.fleet.shells.running: the shells that run now and are
// heard, or are not (state unreachable), by machine (its host name).
func ObserveShells(mp metric.MeterProvider, pool *pgxpool.Pool) error {
	if mp == nil {
		return nil
	}
	m := mp.Meter("github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet")
	gauge, err := m.Int64ObservableGauge("scadbuddy.fleet.shells.running", metric.WithUnit("{shell}"),
		metric.WithDescription("Recorded shells that have started and not ended, by machine and state: running or unreachable (not heard for 2 minutes)."))
	if err != nil {
		return err
	}
	_, err = m.RegisterCallback(func(ctx context.Context, o metric.Observer) error {
		if ready, err := shellsReady(ctx, pool); err != nil || !ready {
			return err
		}
		ctx, cancel := context.WithTimeout(ctx, endedReadTimeout)
		defer cancel()
		rows, err := pool.Query(ctx, `SELECT m.hostname, coalesce(sum((s.seen_at >= now() - $1::interval)::int), 0),
				coalesce(sum((s.seen_at < now() - $1::interval)::int), 0)
			FROM fleet_machines m LEFT JOIN fleet_shells s ON s.machine_id = m.id AND s.started_at IS NOT NULL AND s.ended_at IS NULL
			GROUP BY m.hostname`, seconds(shellSilentAfter))
		if err != nil {
			return err
		}
		var host string
		var running, silent int64
		_, err = pgx.ForEachRow(rows, []any{&host, &running, &silent}, func() error {
			o.ObserveInt64(gauge, running, metric.WithAttributes(attribute.String("machine", host), attribute.String("state", "running")))
			o.ObserveInt64(gauge, silent, metric.WithAttributes(attribute.String("machine", host), attribute.String("state", "unreachable")))
			return nil
		})
		return err
	}, gauge)
	return err
}
