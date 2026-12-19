package tagreads

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"unicode/utf8"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bambutag"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// dumpMax bounds a device's tag_dump blob as this route reads it: a MIFARE Classic 4K's 256
// blocks as JSON are about 13 KiB.
const dumpMax = 64 << 10

// inlineFields are the fields of a read that a read_id comes in place of.
var inlineFields = []string{"uid", "tag_type", "records", "mifare_blocks"}

// deviceDump is a device read's tag_dump blob (devices.checkDump has its shape).
type deviceDump struct {
	UID     string            `json:"uid"`
	Tech    string            `json:"tech"`
	Blocks  []wireBlock       `json:"blocks"`
	Records []json.RawMessage `json:"records"`
}

// fromDevice puts a paired device's read in fields in place of read_id (#8244): the dump's
// UID, its tech as tag_type, and its blocks as mifare_blocks, or its records when it holds
// no block. The read is then decoded as an inline read is. It answers the read's id and its
// blob's key, which the history row holds (#8251). A person may name only a read of a device
// they own; a delegate service names the person it reads for in on_behalf_of and may name only
// a read it made for that person on that person's device (Devices.DelegatedRead, #9079). Any
// other read is a 404, as a read that is not there.
func (s *Reads) fromDevice(r *http.Request, fields map[string]json.RawMessage) (id, blobKey string, _ *httpx.Problem) {
	load, p := s.readLoader(r, fields)
	if p != nil {
		return "", "", p
	}
	return s.deviceFields(r.Context(), fields, load)
}

// readLoader is how fromDevice loads the read: Devices.OwnRead for a person, or for a service
// Devices.DelegatedRead for the person the body names in on_behalf_of, which it takes out of
// fields. Only a service may name one.
func (s *Reads) readLoader(r *http.Request, fields map[string]json.RawMessage) (
	func(context.Context, string) (devices.Read, error), *httpx.Problem) {
	c := auth.CallerOf(r.Context())
	raw, named := fields["on_behalf_of"]
	delete(fields, "on_behalf_of")
	if c.Kind != auth.KindService {
		if named && !isNull(raw) {
			return nil, deviceRefusal("on_behalf_of", "only a service acts on another's behalf")
		}
		return s.Devices.OwnRead, nil
	}
	var who string
	if json.Unmarshal(raw, &who) != nil || who == "" || len(who) > onBehalfOfMax {
		return nil, deviceRefusal("on_behalf_of", "a service names the person it reads for in on_behalf_of")
	}
	return func(ctx context.Context, id string) (devices.Read, error) {
		return s.Devices.DelegatedRead(ctx, c, who, id)
	}, nil
}

// onBehalfOfMax bounds on_behalf_of, as the device routes bound it (devices callerOf).
const onBehalfOfMax = 200

// deviceRefusal is a 422 of the body's field loc, with the code device_read_invalid.
func deviceRefusal(loc, msg string) *httpx.Problem {
	p := httpx.Invalid(httpx.Issue{Loc: []string{"body", loc}, Msg: msg})
	p.Extensions = append(p.Extensions, httpx.Field{Key: "code", Value: "device_read_invalid"})
	return p
}

// ErrNotMifare is a device read that is not a MIFARE Classic 1K read (another tech, a
// 7-byte UID, no block): RecordDeviceRead records nothing of it.
var ErrNotMifare = errors.New("tagreads: the device read is not a MIFARE Classic 1K read")

// RecordDeviceRead records a paired device's read for a Go consumer that has checked the
// read's call itself (the receive scan, #8778): fromDevice's fields over Devices.ReadOf, with
// no owner check, then RecordMifare's path, the history row naming the device read and its
// blob. actor is who the history row names, source one of phone, app, agent or ams. A read
// that is not a MIFARE Classic 1K read is ErrNotMifare; a refusal is an *httpx.Problem. The
// same read recorded again answers its first history row (insertRead).
func (s *Reads) RecordDeviceRead(ctx context.Context, readID, actor, source string) (Recorded, error) {
	if !sources[source] {
		return Recorded{}, problem(http.StatusInternalServerError, "bad_source", "no read source "+source)
	}
	raw, _ := json.Marshal(readID)
	fields := map[string]json.RawMessage{"read_id": raw}
	id, blob, p := s.deviceFields(ctx, fields, s.Devices.ReadOf)
	if p != nil {
		return Recorded{}, p
	}
	if isNull(fields["mifare_blocks"]) {
		return Recorded{}, ErrNotMifare
	}
	rd, p := parse(fields)
	if p != nil {
		return Recorded{}, p
	}
	return s.recordMifare(ctx, rd, scanFacts{deviceRead: id, deviceBlob: blob}, actor, source, false)
}

// deviceFields is fromDevice with the read loaded by load.
func (s *Reads) deviceFields(ctx context.Context, fields map[string]json.RawMessage,
	load func(context.Context, string) (devices.Read, error)) (id, blobKey string, _ *httpx.Problem) {
	refuse := func(loc, msg string) (string, string, *httpx.Problem) {
		return "", "", deviceRefusal(loc, msg)
	}
	for _, k := range inlineFields {
		// A null field, or an empty records, is the Python model's default, which a generated
		// client may send.
		if v, ok := fields[k]; ok && !isNull(v) && !(k == "records" && string(bytes.TrimSpace(v)) == "[]") {
			return refuse(k, "read_id comes in place of the read's own fields")
		}
	}
	if err := json.Unmarshal(fields["read_id"], &id); err != nil || id == "" {
		return refuse("read_id", "read_id is a device read's id")
	}
	rd, err := load(ctx, id)
	var p *httpx.Problem
	if errors.As(err, &p) && p.Status == http.StatusNotFound {
		// The tag routes' refusals carry a code (problem).
		return "", "", problem(http.StatusNotFound, "read_not_found", "That read is not there.")
	}
	if err != nil {
		return "", "", asProblem(ctx, err)
	}
	if rd.Kind != "nfc" {
		return refuse("read_id", "this device read is a photo, not a tag")
	}
	body, err := s.readDump(ctx, rd.BlobKey)
	if err != nil {
		return "", "", asProblem(ctx, err)
	}
	var d deviceDump
	if err := json.Unmarshal(body, &d); err != nil {
		return "", "", problem(http.StatusUnprocessableEntity, invalidCode, "the device read's dump is not a tag dump")
	}
	delete(fields, "read_id")
	fields["uid"], _ = json.Marshal(d.UID)
	if tech := d.Tech; tech != "" {
		// A device's tech may be up to 40 bytes; tag_type holds 32. The cut keeps whole runes.
		for len(tech) > tagTypeMax {
			_, size := utf8.DecodeLastRuneInString(tech)
			tech = tech[:len(tech)-size]
		}
		fields["tag_type"], _ = json.Marshal(tech)
	}
	if classic1K(d) {
		fields["mifare_blocks"], _ = json.Marshal(d.Blocks)
	} else {
		// No MIFARE Classic 1K read (no block, a UID that is not 4 bytes, or a 4K's blocks):
		// a UID-only read with the dump's records, as the page's fallback posts it.
		records := d.Records
		if records == nil {
			records = []json.RawMessage{}
		}
		fields["records"], _ = json.Marshal(records)
	}
	return rd.ID, rd.BlobKey, nil
}

// classic1K says whether d is a MIFARE Classic 1K read that parse takes: a 4-byte UID and
// blocks 0 to 63 only.
func classic1K(d deviceDump) bool {
	if len(d.Blocks) == 0 || len(hexDigits(d.UID)) != 8 {
		return false
	}
	for _, b := range d.Blocks {
		if b.Index == nil || *b.Index >= bambutag.BlockCount {
			return false
		}
	}
	return true
}

// readDump is the bytes of the tag_dump blob key.
func (s *Reads) readDump(ctx context.Context, key string) ([]byte, error) {
	stream, ref, err := s.Blobs.OpenKey(ctx, key)
	switch {
	case errors.Is(err, blobstore.ErrBlobNotFound):
		return nil, problem(http.StatusNotFound, "dump_not_found", "the device read's dump is not in the store")
	case errors.Is(err, blobstore.ErrNotConfigured):
		return nil, problem(http.StatusServiceUnavailable, "not_configured", "device reads need store_backend s3")
	case err != nil:
		return nil, err
	}
	defer stream.Close()
	if ref.Kind != dumpKind || ref.Size > dumpMax {
		return nil, problem(http.StatusUnprocessableEntity, invalidCode, "the device read's blob is not a tag dump")
	}
	return io.ReadAll(io.LimitReader(stream, dumpMax+1))
}

// asProblem is err as a problem: a refusal as it is, any other error logged and a 500.
func asProblem(ctx context.Context, err error) *httpx.Problem {
	var p *httpx.Problem
	if errors.As(err, &p) {
		return p
	}
	slog.ErrorContext(ctx, "a device read could not be loaded", "error", err)
	return &httpx.Problem{Status: http.StatusInternalServerError, Detail: "the device read could not be loaded"}
}
