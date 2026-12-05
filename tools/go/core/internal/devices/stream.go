package devices

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// A stream call (#8778, design docs/superpowers/specs/2026-12-05-receive-by-rfid-design.md
// Ruling D1): an nfc.read with args {stream: true, title?} reads one tag after another until
// the person ends it on the phone, up to StreamMaxTimeout. The device posts each tag's read to
// POST /api/v1/devices/call-read?call=, which keeps it as a device_reads row with its seq and
// asks the call's consumer (Store.Stream) what the phone says. A choice the consumer asks for
// comes back on POST /api/v1/devices/call-answer?call=. The device ends the call with the
// result {reads: n}; at its deadline the call ends done when it has a read (expire).

const (
	// titleMax is the most runes a stream's title has.
	titleMax = 80
	// sayMax is the most runes of each text a reply holds.
	sayMax = 200
	// askIDMax is the most characters of an ask's id.
	askIDMax = 100
	// optionsMin and optionsMax bound an ask's options.
	optionsMin, optionsMax = 2, 4
	// streamReadsMax bounds the reads a device's result may count.
	streamReadsMax = 100000
)

// Stream is the consumer of stream calls' reads: the receive scan (internal/receiving). Owns
// says whether it takes the call; a call it does not own answers each read "Read".
type Stream interface {
	Owns(ctx context.Context, callID string) (bool, error)
	// Read is what the phone says after the read, which is already a device_reads row.
	Read(ctx context.Context, call Call, read Read) (Reply, error)
	// Answer is the person's choice of option (from 0) for the ask askID of the read readID.
	Answer(ctx context.Context, call Call, readID, askID string, option int) error
}

// Reply is what the phone shows after a read: a text, and at most one choice.
type Reply struct {
	Say Say  `json:"say"`
	Ask *Ask `json:"ask,omitempty"`
}

// Say is a reply's text (1 to 200 runes) and its detail (at most 200 runes).
type Say struct {
	Text   string `json:"text"`
	Detail string `json:"detail,omitempty"`
}

// Ask is a choice the phone shows: its id, its question (1 to 200 runes) and 2 to 4 options
// (each 1 to 200 runes).
type Ask struct {
	ID       string   `json:"id"`
	Question string   `json:"question"`
	Options  []string `json:"options"`
}

// readSaid is the reply to a read no consumer owns.
var readSaid = Reply{Say: Say{Text: "Read"}}

// check refuses a reply the phone cannot show.
func (r Reply) check() error {
	runes := func(s string, least int) bool {
		n := utf8.RuneCountInString(s)
		return n >= least && n <= sayMax
	}
	if !runes(r.Say.Text, 1) || !runes(r.Say.Detail, 0) {
		return errors.New("devices: a reply's text is 1 to 200 runes, and its detail at most 200")
	}
	if r.Ask == nil {
		return nil
	}
	if r.Ask.ID == "" || len(r.Ask.ID) > askIDMax || !runes(r.Ask.Question, 1) ||
		len(r.Ask.Options) < optionsMin || len(r.Ask.Options) > optionsMax {
		return errors.New("devices: an ask has an id, a question and 2 to 4 options")
	}
	for _, o := range r.Ask.Options {
		if !runes(o, 1) {
			return errors.New("devices: an ask's option is 1 to 200 runes")
		}
	}
	return nil
}

// streamArgs are a stream call's args, as checkArgs writes them.
type streamArgs struct {
	Stream bool   `json:"stream"`
	Title  string `json:"title,omitempty"`
}

// streamArgsOf is nfc.read's args {stream: true, title?}, normalised, or the 422 bad_args of
// any other value: stream is true, and the title 1 to 80 runes with no control character.
func streamArgsOf(fields map[string]json.RawMessage) (json.RawMessage, error) {
	var out streamArgs
	if raw, ok := fields["stream"]; !ok || json.Unmarshal(raw, &out.Stream) != nil || !out.Stream {
		return nil, argsIssue("nfc.read takes {} or {stream: true, title?}", "stream")
	}
	if raw, ok := fields["title"]; ok {
		n := 0
		if json.Unmarshal(raw, &out.Title) == nil {
			n = utf8.RuneCountInString(out.Title)
		}
		for _, r := range out.Title {
			if unicode.IsControl(r) {
				n = 0
			}
		}
		if n < 1 || n > titleMax {
			return nil, argsIssue("a title of 1 to 80 characters with no control character", "title")
		}
	}
	return json.Marshal(out)
}

// isStream says whether a call of method with args (as checkArgs wrote them) is a stream call.
func isStream(method string, args json.RawMessage) bool {
	var a streamArgs
	return method == "nfc.read" && json.Unmarshal(args, &a) == nil && a.Stream
}

// streamReads is how many reads the stream call id has kept.
func streamReads(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, id string) (int, error) {
	var n int
	err := q.QueryRow(ctx, `SELECT count(*) FROM device_reads WHERE call_id = $1::uuid AND seq IS NOT NULL`, id).Scan(&n)
	return n, err
}

func notAStream() error {
	return invalid("not_a_stream", "That call is not a stream: it takes its one read in its result.")
}

func streamFailed() error {
	return httpx.WithReason(http.StatusBadGateway, "The read is kept, but what it means could not be worked out.",
		"stream_failed")
}

// publishStreamDone publishes device.call_done for a stream call that ended with reads.
func (s *Store) publishStreamDone(ctx context.Context, call, device string, reads int) {
	bus.Publish(ctx, s.Pool, "device.call_done", httpx.Field{Key: "call", Value: call},
		httpx.Field{Key: "device", Value: device}, httpx.Field{Key: "reads", Value: reads},
		httpx.Field{Key: "topics", Value: []string{"device:" + device, "device:call:" + call}},
		httpx.Field{Key: "retention_seconds", Value: Retention})
}

// streamCall is the device's open stream call, locked in tx.
func (s *Store) streamCall(ctx context.Context, tx pgx.Tx, id string, d Device) (*Call, error) {
	call, err := s.openCall(ctx, tx, id, d)
	if err != nil {
		return nil, err
	}
	if !isStream(call.Method, call.Args) {
		return nil, notAStream()
	}
	return call, nil
}

// readReply is call-read's answer.
type readReply struct {
	ReadID string `json:"read_id"`
	Reply
}

// callRead is POST /api/v1/devices/call-read?call=: one tag's read of the device's open stream
// call, {read: {blob_key, uid, tech?, complete?, missing_blocks?}} as the done result's read.
// It keeps the read as a device_reads row with the call's next seq, publishes device.tag_read
// on the call's topics, and answers {read_id, say, ask?}: the consumer's reply when it owns the
// call, else {say: {text: "Read"}}. A consumer that fails is 502 stream_failed, and the read
// stays.
//
// A post is idempotent on its blob_key within the call (plan Ruling T1-4): a blob key the call
// already has a read of answers that read again, with no new row and no second
// device.tag_read, and the consumer is asked again. The key is the SHA-256 of the dump, so the
// phone's retry after a 502 or a lost reply needs no key of its own.
//
// A blob this call's device did not upload is 422 foreign_blob for that read only (plan Ruling
// T1-5): the stream stays open, unlike result, where the call ends error.
func (s *Store) callRead(r *http.Request, d Device) (any, error) {
	ctx := r.Context()
	id, err := crud.QueryUUID(r, "call", false)
	if err != nil {
		return nil, err
	}
	_, _ = s.expire(ctx, *id)
	b, err := crud.ReadBody(r, "read")
	if err != nil {
		return nil, err
	}
	now := s.now()
	var (
		call   *Call
		in     *readIn
		readID string
	)
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if call, err = s.streamCall(ctx, tx, *id, d); err != nil {
			return err
		}
		in = readOf(b, call.Method)
		if err := b.Err(); err != nil {
			return err
		}
		// The call's row is locked (openCall), so no other post of this call runs between this
		// read and the insert.
		err := tx.QueryRow(ctx, `SELECT id::text FROM device_reads WHERE call_id = $1::uuid AND seq IS NOT NULL AND blob_key = $2
			ORDER BY seq LIMIT 1`, call.ID, in.key).Scan(&readID)
		if err == nil {
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		readID, err = s.insertRead(ctx, tx, d, call, in, true, now)
		if errors.Is(err, errForeignBlob) {
			return foreignBlob(kindOf(call.Method))
		}
		if err != nil {
			return err
		}
		// Published while the call is locked open, so no tag_read follows the call's end.
		_, err = bus.PublishIn(ctx, tx, "device.tag_read", httpx.Field{Key: "call", Value: call.ID},
			httpx.Field{Key: "device", Value: d.ID}, httpx.Field{Key: "read_id", Value: readID},
			httpx.Field{Key: "uid", Value: in.uid},
			httpx.Field{Key: "topics", Value: []string{"device:" + d.ID, "device:call:" + call.ID}},
			httpx.Field{Key: "retention_seconds", Value: Retention})
		return err
	})
	if err != nil {
		return nil, err
	}
	read, err := s.ReadOf(ctx, readID)
	if err != nil {
		return nil, err
	}
	reply, err := s.consume(ctx, *call, read)
	if err != nil {
		logFailed(ctx, "a stream call's consumer failed on a read", err)
		return nil, streamFailed()
	}
	return readReply{ReadID: readID, Reply: reply}, nil
}

// consume is the reply of the call's consumer to read, or "Read" when no consumer owns the call.
func (s *Store) consume(ctx context.Context, call Call, read Read) (Reply, error) {
	if s.Stream == nil {
		return readSaid, nil
	}
	owns, err := s.Stream.Owns(ctx, call.ID)
	if err != nil || !owns {
		return readSaid, err
	}
	reply, err := s.Stream.Read(ctx, call, read)
	if err != nil {
		return Reply{}, err
	}
	return reply, reply.check()
}

// callAnswer is POST /api/v1/devices/call-answer?call=: the person's choice on the phone,
// {read_id, ask_id, option}, for an ask the consumer's reply to that read held. It answers 204
// once the consumer has it. 409 call_closed once the call has ended, 404 read_not_found for a
// read that is not this call's, 502 stream_failed when the consumer fails.
func (s *Store) callAnswer(r *http.Request, d Device) (any, error) {
	ctx := r.Context()
	id, err := crud.QueryUUID(r, "call", false)
	if err != nil {
		return nil, err
	}
	_, _ = s.expire(ctx, *id)
	b, err := crud.ReadBody(r, "read_id", "ask_id", "option")
	if err != nil {
		return nil, err
	}
	readID := b.Text("read_id", 1, 36)
	askID := b.Text("ask_id", 1, askIDMax)
	option := b.IntRange("option", 0, optionsMax-1)
	if err := b.Err(); err != nil {
		return nil, err
	}
	var call *Call
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if call, err = s.streamCall(ctx, tx, *id, d); err != nil {
			return err
		}
		found := false
		if crud.IsUUID(readID) {
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM device_reads WHERE id = $1::uuid
				AND call_id = $2::uuid)`, readID, call.ID).Scan(&found); err != nil {
				return err
			}
		}
		if !found {
			return notFound("read")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if s.Stream != nil {
		owns, err := s.Stream.Owns(ctx, call.ID)
		if err == nil && owns {
			err = s.Stream.Answer(ctx, *call, readID, askID, int(option))
		}
		if err != nil {
			logFailed(ctx, "a stream call's consumer failed on an answer", err)
			return nil, streamFailed()
		}
	}
	return &crud.Reply{Status: http.StatusNoContent}, nil
}
