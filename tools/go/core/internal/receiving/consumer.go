package receiving

import (
	"context"
	"errors"
	"net/http"
	"slices"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/tagreads"
)

// The stream consumer (devices.Stream): a receive scan's reads, each answered to the phone
// with what it came to and the tally (Rulings D3, D5).

var _ devices.Stream = (*Store)(nil)

// Owns says whether a receive scan names the call. Before the API has applied Migration it
// owns none, so every other stream call is served as before.
func (s *Store) Owns(ctx context.Context, callID string) (bool, error) {
	if ok, err := s.ready(ctx); err != nil || !ok {
		return false, err
	}
	var owns bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM receive_scans WHERE call_id = $1::uuid)`, callID).
		Scan(&owns)
	return owns, err
}

// scanOfCall is the scan of the call.
func (s *Store) scanOfCall(ctx context.Context, callID string) (scanRow, error) {
	return scanScan(s.Pool.QueryRow(ctx, scanSelect+` WHERE call_id = $1::uuid`, callID))
}

// Read is the phone's reply to one read of the scan's call. The read is recorded through
// tagreads (the scan's starter as its actor, source app), then: a read that is not a MIFARE
// Classic 1K read, or whose block 1 or block 9 holds nothing, is not_bambu; a Bambu read
// without block 1 or block 9 is partial ("Tap it again"); both are counted on the scan and
// keep no row. A tray UID the invoice has a read of is a repeat, counted, with no new row.
// Any other read is a receive_reads row with its lines: received_before when its spool is on
// an invoice line already, no_line when no line has its variant, else matched, with the ask
// AskFor gives. A read the scan kept already (the phone's retry, plan Ruling T1-4), also by a
// post that ran beside this one, is answered as it was kept. A retry of a read that keeps no
// row counts nothing again (countOnce), and tagreads records one tag read per device read.
func (s *Store) Read(ctx context.Context, call devices.Call, read devices.Read) (devices.Reply, error) {
	sc, err := s.scanOfCall(ctx, call.ID)
	if err != nil {
		return devices.Reply{}, err
	}
	if reply, ok, err := s.kept(ctx, sc, read.ID); err != nil || ok {
		return reply, err
	}
	rec, err := s.Reads.RecordDeviceRead(ctx, read.ID, sc.startedBy, "app")
	var p *httpx.Problem
	switch {
	case errors.Is(err, tagreads.ErrNotMifare):
		return s.counted(ctx, sc, read.ID, NotBambu)
	case errors.As(err, &p) && p.Status == http.StatusUnprocessableEntity:
		// The dump's blocks do not make a whole read (a block cut short, block 0 of another UID).
		return s.counted(ctx, sc, read.ID, Partial)
	case err != nil:
		return devices.Reply{}, err
	}
	tag := rec.Bambu
	if slices.Contains(tag.MissingBlocks, 1) || slices.Contains(tag.MissingBlocks, 9) {
		return s.counted(ctx, sc, read.ID, Partial)
	}
	tray, variant := "", ""
	if tag.TrayUID != nil {
		tray = tagreads.CleanTray(*tag.TrayUID)
	}
	if tag.VariantID != nil {
		variant = *tag.VariantID
	}
	if tray == "" || variant == "" {
		return s.counted(ctx, sc, read.ID, NotBambu)
	}
	return s.keep(ctx, sc, read, rec, tray)
}

// counters are the scan's counts of the reads that keep no row.
var counters = map[Outcome]string{Repeat: "repeats", Partial: "partials", NotBambu: "not_bambu"}

// countCaller is the caller of countOnce's crud_requests rows, whose key is a device read's id.
const countCaller = "receive-scans"

// countOnce counts the device read readID on the scan's counter for o, once: its first post
// writes the read's crud_requests row (caller countCaller) and counts it, and a retry of the
// read finds that row and counts nothing (plan Ruling T1-4, #9879). A concurrent retry waits
// on the row's key until the first post's transaction ends. The API prunes the row after
// backend/scadbuddy/crud/idempotency.py RETENTION, past the end of the read's call
// (devices.StreamMaxTimeout), after which no post of the read reaches the consumer.
func countOnce(ctx context.Context, tx pgx.Tx, scanID, readID string, o Outcome) error {
	tag, err := tx.Exec(ctx, `INSERT INTO crud_requests (caller, key, route, body_sha256, status, body)
		VALUES ($1, $2, $3, '', 200, jsonb_build_object('scan_id', $4::text, 'outcome', $5::text))
		ON CONFLICT (caller, key) DO NOTHING`, countCaller, readID, "receive-scans/read", scanID, string(o))
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	// The column comes from counters, never from a request.
	_, err = tx.Exec(ctx, `UPDATE receive_scans SET `+counters[o]+` = `+counters[o]+` + 1 WHERE id = $1::uuid`, scanID)
	return err
}

// counted counts a read that keeps no row (countOnce), and answers it with the tally.
func (s *Store) counted(ctx context.Context, sc scanRow, readID string, o Outcome) (devices.Reply, error) {
	var reply devices.Reply
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := countOnce(ctx, tx, sc.id, readID, o); err != nil {
			return err
		}
		lines, err := s.linesOf(ctx, tx, sc)
		if err != nil {
			return err
		}
		matched, expected, err := tally(ctx, tx, sc.invoiceID, lines)
		reply.Say = SayFor(o, nil, matched, expected)
		return err
	})
	return reply, err
}

// linesOf are the lines of the scan's invoice, as its mode matches them.
func (s *Store) linesOf(ctx context.Context, tx pgx.Tx, sc scanRow) ([]Line, error) {
	d, err := invoiceOf(ctx, tx, sc.invoiceID)
	if err != nil {
		return nil, err
	}
	return linesFor(d, sc.mode), nil
}

// tally is the invoice's tally over every read it has.
func tally(ctx context.Context, tx pgx.Tx, invoiceID string, lines []Line) (matched, expected int, err error) {
	reads, err := readsOf(ctx, tx, invoiceID)
	if err != nil {
		return 0, 0, err
	}
	matched, expected = Tally(lines, assigned(reads))
	return matched, expected, nil
}

// keptOutcome is what a kept read came to: received_before, no_line or matched.
func keptOutcome(holder *holderView, positions []int) Outcome {
	switch {
	case holder != nil && holder.Received:
		return ReceivedBefore
	case len(positions) == 0:
		return NoLine
	}
	return Matched
}

// replyFor is the phone's reply to a read kept with positions and choice.
func replyFor(o Outcome, read string, lines []Line, positions []int, choice *int, matched, expected int) devices.Reply {
	reply := devices.Reply{Say: SayFor(o, positions, matched, expected)}
	if o == Matched && choice == nil {
		reply.Ask = AskFor(read, lines, positions)
	}
	return reply
}

// holderOf is the spool bound to the tag of the UID, nil for none.
func holderOf(ctx context.Context, tx pgx.Tx, uid string) (*holderView, error) {
	var h holderView
	err := tx.QueryRow(ctx, holderSQL+` WHERE u.uid = $1`, uid).Scan(&h.SpoolID, &h.ItemID, &h.Costed, &h.Archived, &h.Received)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &h, nil
}

// kept is the reply to a read the scan kept already, ok false when it kept none.
func (s *Store) kept(ctx context.Context, sc scanRow, readID string) (reply devices.Reply, ok bool, err error) {
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		reply, ok, err = s.keptIn(ctx, tx, sc, readID)
		return err
	})
	return reply, ok, err
}

// keptIn is kept in tx.
func (s *Store) keptIn(ctx context.Context, tx pgx.Tx, sc scanRow, readID string) (devices.Reply, bool, error) {
	var positions []int
	var choice *int
	var uid string
	err := tx.QueryRow(ctx, `SELECT lines, choice, tag_uid FROM receive_reads WHERE device_read_id = $1::uuid
		AND scan_id = $2::uuid`, readID, sc.id).Scan(&positions, &choice, &uid)
	if errors.Is(err, pgx.ErrNoRows) {
		return devices.Reply{}, false, nil
	}
	if err != nil {
		return devices.Reply{}, false, err
	}
	lines, err := s.linesOf(ctx, tx, sc)
	if err != nil {
		return devices.Reply{}, false, err
	}
	holder, err := holderOf(ctx, tx, uid)
	if err != nil {
		return devices.Reply{}, false, err
	}
	matched, expected, err := tally(ctx, tx, sc.invoiceID, lines)
	if err != nil {
		return devices.Reply{}, false, err
	}
	return replyFor(keptOutcome(holder, positions), readID, lines, positions, choice, matched, expected), true, nil
}

// keep writes the read's row, or counts a repeat of its tray UID, and answers it.
func (s *Store) keep(ctx context.Context, sc scanRow, read devices.Read, rec tagreads.Recorded, tray string) (devices.Reply, error) {
	tag := rec.Bambu
	uid := tagreads.CleanUID(tag.UID)
	var reply devices.Reply
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		// The scan's row first: the reads of an invoice take their seq one at a time.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM receive_scans WHERE id = $1::uuid FOR UPDATE`, sc.id); err != nil {
			return err
		}
		// Under the lock, a post of this read that ran meanwhile (the phone's retry while its
		// first post still ran) has kept it: it is answered as kept, never as a repeat (T1-4).
		if again, ok, err := s.keptIn(ctx, tx, sc, read.ID); err != nil || ok {
			reply = again
			return err
		}
		lines, err := s.linesOf(ctx, tx, sc)
		if err != nil {
			return err
		}
		positions := Lines(tag, lines)
		if positions == nil {
			positions = []int{}
		}
		text := func(s string) any {
			if s == "" {
				return nil
			}
			return s
		}
		var id string
		err = tx.QueryRow(ctx, `INSERT INTO receive_reads (invoice_id, scan_id, seq, tray_uid, tag_uid, tag_id, tag_read_id,
				device_read_id, variant_id, colour, lines)
			VALUES ($1::uuid, $2::uuid, (SELECT coalesce(max(seq), 0) + 1 FROM receive_reads WHERE invoice_id = $1::uuid),
				$3, $4, $5::uuid, $6::uuid, $7::uuid, $8, $9, $10::integer[])
			ON CONFLICT (invoice_id, tray_uid) DO NOTHING RETURNING id::text`,
			sc.invoiceID, sc.id, tray, uid, text(rec.TagID), text(rec.ReadID), read.ID, *tag.VariantID, tag.Color,
			positions).Scan(&id)
		outcome := Matched
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			outcome = Repeat
			if err := tx.QueryRow(ctx, `SELECT lines FROM receive_reads WHERE invoice_id = $1::uuid AND tray_uid = $2`,
				sc.invoiceID, tray).Scan(&positions); err != nil {
				return err
			}
			if err := countOnce(ctx, tx, sc.id, read.ID, Repeat); err != nil {
				return err
			}
		case err != nil:
			return err
		default:
			holder, err := holderOf(ctx, tx, uid)
			if err != nil {
				return err
			}
			outcome = keptOutcome(holder, positions)
		}
		matched, expected, err := tally(ctx, tx, sc.invoiceID, lines)
		reply = replyFor(outcome, read.ID, lines, positions, nil, matched, expected)
		return err
	})
	return reply, err
}

// Answer is the person's choice on the phone: the option of the ask AskFor gave for the read,
// kept as the read's choice, the position of the line that option names. An answer to an ask
// the read no longer has (its lines changed) is dropped.
func (s *Store) Answer(ctx context.Context, call devices.Call, readID, ask string, option int) error {
	sc, err := s.scanOfCall(ctx, call.ID)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var id string
		var positions []int
		err := tx.QueryRow(ctx, `SELECT id::text, lines FROM receive_reads WHERE device_read_id = $1::uuid
			AND scan_id = $2::uuid FOR UPDATE`, readID, sc.id).Scan(&id, &positions)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		lines, err := s.linesOf(ctx, tx, sc)
		if err != nil {
			return err
		}
		asked := AskFor(readID, lines, positions)
		if asked == nil || asked.ID != ask || option < 0 || option >= len(positions) {
			return nil
		}
		_, err = tx.Exec(ctx, `UPDATE receive_reads SET choice = $2 WHERE id = $1::uuid`, id, positions[option])
		return err
	})
}
