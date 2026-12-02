package tagreads

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// The read history (#8271, spec G4): a tag's filament_tag_reads rows, newest first, and one
// read with its decoded fields, its photo and its raw dump.
const (
	// TagReadsPath lists a tag's reads.
	TagReadsPath = "/api/v1/filament/tags/{id}/reads"
	// ReadPath is one read.
	ReadPath = "/api/v1/filament/tag-reads/{id}"
	// ReadImagePath is a read's photo, for an <img>.
	ReadImagePath = ReadPath + "/image"
	// ReadDumpPath is a read's raw dump, the tag_dump blob its dump_key names.
	ReadDumpPath = ReadPath + "/dump"

	readsDefault = 50
	readsMax     = 200
)

// History are the read history's public routes.
func (s *Reads) History() []auth.Public {
	route := func(path string, handle func(*http.Request) (any, error), scriptless bool) auth.Public {
		return auth.Public{
			Pattern: "GET " + path,
			Route:   auth.Route{Class: "api", Template: path, Scriptless: scriptless},
			Handler: crud.Serve(handle, 0),
		}
	}
	return []auth.Public{
		route(TagReadsPath, s.listReads, false),
		route(ReadPath, s.getRead, false),
		route(ReadImagePath, s.readImage, true),
		route(ReadDumpPath, s.readDumpOf, false),
	}
}

// tagRead is one row of filament_tag_reads as the routes answer it. A read's photo and place
// show only to its own actor (mayView); for any other caller both are null and withheld is
// true. The list leaves decoded out.
type tagRead struct {
	ID           string          `json:"id"`
	TagID        string          `json:"tag_id"`
	At           crud.Time       `json:"at"`
	Source       string          `json:"source"`
	Actor        *string         `json:"actor"`
	UID          *string         `json:"uid"`
	TrayUUID     *string         `json:"tray_uuid"`
	TagType      *string         `json:"tag_type"`
	Records      json.RawMessage `json:"records"`
	DumpKey      *string         `json:"dump_key"`
	Decoded      json.RawMessage `json:"decoded,omitempty"`
	Image        *image          `json:"image"`
	Location     *readPlace      `json:"location"`
	Withheld     bool            `json:"withheld"`
	DeviceReadID *string         `json:"device_read_id"`
	PrinterID    *string         `json:"printer_id"`
	AmsID        *int32          `json:"ams_id"`
	TrayID       *int32          `json:"tray_id"`
	JobID        *string         `json:"job_id"`
}

// oneTagRead is the answer of the one-read route: the read, its tag's kind, whether it is
// Bambu and the spool that holds its tag.
type oneTagRead struct {
	tagRead
	TagKind string      `json:"tag_kind"`
	Bambu   bool        `json:"bambu"`
	Spool   *boundSpool `json:"spool"`
}

// boundSpool is the spool that holds a read's tag: the tag's open binding.
type boundSpool struct {
	ID     string `json:"id"`
	Number int64  `json:"number"`
}

// readPlace is where a read was made.
type readPlace struct {
	Lat       float64   `json:"lat"`
	Lon       float64   `json:"lon"`
	AccuracyM *float64  `json:"accuracy_m"`
	At        crud.Time `json:"at"`
}

// readColumns are a tagRead's columns, in scanRead's order.
const readColumns = `id::text, tag_id::text, at, source, actor, uid, tray_uuid, tag_type, records::text, dump_key,
 decoded::text, image_key, image_media_type, location_lat, location_lon, location_accuracy_m, location_at,
 device_read_id::text, printer_id::text, ams_id, tray_id, job_id::text`

// scanRead reads one row of readColumns, as caller may see it.
func scanRead(row pgx.Row, caller auth.Caller) (tagRead, error) {
	var (
		out                tagRead
		at                 time.Time
		records, decoded   *string
		imageKey, imageTyp *string
		lat, lon, accuracy *float64
		placeAt            *time.Time
	)
	err := row.Scan(&out.ID, &out.TagID, &at, &out.Source, &out.Actor, &out.UID, &out.TrayUUID, &out.TagType,
		&records, &out.DumpKey, &decoded, &imageKey, &imageTyp, &lat, &lon, &accuracy, &placeAt,
		&out.DeviceReadID, &out.PrinterID, &out.AmsID, &out.TrayID, &out.JobID)
	if err != nil {
		return tagRead{}, err
	}
	out.At = crud.Time(at)
	out.Records = rawOrNull(records)
	if decoded != nil {
		out.Decoded = json.RawMessage(*decoded)
	}
	private := imageKey != nil || lat != nil
	if private && !mayView(caller, out.Actor) {
		out.Withheld = true
		return out, nil
	}
	if imageKey != nil && imageTyp != nil {
		out.Image = &image{Key: *imageKey, MediaType: *imageTyp}
	}
	if lat != nil && lon != nil && placeAt != nil {
		out.Location = &readPlace{Lat: *lat, Lon: *lon, AccuracyM: accuracy, At: crud.Time(*placeAt)}
	}
	return out, nil
}

func rawOrNull(s *string) json.RawMessage {
	if s == nil {
		return json.RawMessage("null")
	}
	return json.RawMessage(*s)
}

// mayView says whether caller sees the photo and the place of a read by actor: only for its
// own read, by the actor core wrote on the row (actorOf). A service never does: the agent's
// one credential serves every person who chats with it, so core cannot tell whose read it
// may show. While auth is off every caller is anonymous, so each sees the reads that every
// anonymous caller made.
func mayView(caller auth.Caller, actor *string) bool {
	if caller.Kind == auth.KindService {
		return false
	}
	return actor != nil && *actor == actorOf(caller)
}

// listReads answers a tag's reads, newest first: at most limit (default 50, at most 200),
// those older than the read before when it is given. 404 tag_not_found for no tag.
func (s *Reads) listReads(r *http.Request) (any, error) {
	ctx := r.Context()
	id := strings.ToLower(r.PathValue("id"))
	if !crud.IsUUID(id) {
		return nil, problem(http.StatusNotFound, "tag_not_found", "no tag "+r.PathValue("id"))
	}
	limit, err := limitOf(r.URL.Query().Get("limit"))
	if err != nil {
		return nil, err
	}
	before := strings.ToLower(r.URL.Query().Get("before"))
	if before != "" && !crud.IsUUID(before) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "before"}, Msg: "before is a read's id"})
	}
	var found bool
	if err := s.Pool.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM filament_tags WHERE id = $1::uuid)", id).Scan(&found); err != nil {
		return nil, err
	}
	if !found {
		return nil, problem(http.StatusNotFound, "tag_not_found", "no tag "+id)
	}
	// The list leaves decoded out: one read (getRead) gives it.
	columns := strings.Replace(readColumns, "decoded::text", "NULL::text", 1)
	var rows pgx.Rows
	if before == "" {
		rows, err = s.Pool.Query(ctx, "SELECT "+columns+` FROM filament_tag_reads WHERE tag_id = $1::uuid
 ORDER BY at DESC, id DESC LIMIT $2`, id, limit)
	} else {
		// A before that names no read of this tag lists nothing.
		rows, err = s.Pool.Query(ctx, "SELECT "+columns+` FROM filament_tag_reads WHERE tag_id = $1::uuid
 AND (at, id) < (SELECT at, id FROM filament_tag_reads WHERE id = $3::uuid AND tag_id = $1::uuid)
 ORDER BY at DESC, id DESC LIMIT $2`, id, limit, before)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	caller := auth.CallerOf(ctx)
	reads := []tagRead{}
	for rows.Next() {
		one, err := scanRead(rows, caller)
		if err != nil {
			return nil, err
		}
		reads = append(reads, one)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return map[string]any{"reads": reads}, nil
}

// limitOf is a list's limit: readsDefault when not given, else 1 to readsMax.
func limitOf(v string) (int, error) {
	if v == "" {
		return readsDefault, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 || n > readsMax {
		return 0, httpx.Invalid(httpx.Issue{Loc: []string{"query", "limit"}, Msg: fmt.Sprintf("limit is from 1 to %d", readsMax)})
	}
	return n, nil
}

// oneRead is the read id as the caller on ctx may see it, or 404 tag_read_not_found.
func (s *Reads) oneRead(ctx context.Context, id string) (tagRead, error) {
	notFound := problem(http.StatusNotFound, "tag_read_not_found", "no tag read "+id)
	id = strings.ToLower(id)
	if !crud.IsUUID(id) {
		return tagRead{}, notFound
	}
	one, err := scanRead(s.Pool.QueryRow(ctx, "SELECT "+readColumns+" FROM filament_tag_reads WHERE id = $1::uuid", id),
		auth.CallerOf(ctx))
	if errors.Is(err, pgx.ErrNoRows) {
		return tagRead{}, notFound
	}
	return one, err
}

// getRead answers one read, with its decoded fields, its tag's kind, whether it is Bambu and
// the spool that holds its tag.
func (s *Reads) getRead(r *http.Request) (any, error) {
	answer, err := s.answerOf(r.Context(), r.PathValue("id"))
	if err != nil {
		return nil, err
	}
	return answer, nil
}

// betweenReadAndTag, when set, runs between answerOf's read and its tag query. It is for tests
// only, which fold the read's tag there; it is nil in production.
var betweenReadAndTag func()

// answerOf is the read id as the one-read route answers it: the read, its tag's kind, whether
// it is Bambu and the spool that holds its tag. A fold that removes the read's tag between the
// read and the tag query moves the read's tag_id to the tag that stays, so the read is read
// once more; a tag still missing then answers 404 tag_read_not_found.
func (s *Reads) answerOf(ctx context.Context, id string) (oneTagRead, error) {
	for range 2 {
		one, err := s.oneRead(ctx, id)
		if err != nil {
			return oneTagRead{}, err
		}
		if betweenReadAndTag != nil {
			betweenReadAndTag()
		}
		answer := oneTagRead{tagRead: one}
		err = s.withTag(ctx, &answer)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return oneTagRead{}, err
		}
		return answer, nil
	}
	return oneTagRead{}, problem(http.StatusNotFound, "tag_read_not_found", "no tag read "+id)
}

// withTag sets one's TagKind, Bambu and Spool from its tag row and the tag's open binding. A
// Bambu read has no records: its answer holds JSON null there.
func (s *Reads) withTag(ctx context.Context, one *oneTagRead) error {
	var (
		id     *string
		number *int64
	)
	err := s.Pool.QueryRow(ctx, `SELECT t.kind, s.id::text, s.number::bigint FROM filament_tags t
 LEFT JOIN filament_tag_bindings b ON b.tag_id = t.id AND b.unbound_at IS NULL
 LEFT JOIN filament_spools s ON s.id = b.spool_id WHERE t.id = $1::uuid`, one.TagID).Scan(&one.TagKind, &id, &number)
	if err != nil {
		return err
	}
	if id != nil && number != nil {
		one.Spool = &boundSpool{ID: *id, Number: *number}
	}
	one.Bambu = isBambu(one.TagKind, one.Decoded)
	if one.Bambu {
		one.Records = json.RawMessage("null")
	}
	return nil
}

// isBambu says whether a read is a Bambu tag's (the owner, 2026-11-26): its tag is kind
// bambu_mifare, or decoded holds a Bambu decode (key guide_commit), or decoded is an AMS report
// (format ams_report) that says bambu.
func isBambu(kind string, decoded json.RawMessage) bool {
	if kind == "bambu_mifare" {
		return true
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(decoded, &fields) != nil {
		return false
	}
	if _, ok := fields["guide_commit"]; ok {
		return true
	}
	var (
		format string
		bambu  bool
	)
	return json.Unmarshal(fields["format"], &format) == nil && format == amsReport &&
		json.Unmarshal(fields["bambu"], &bambu) == nil && bambu
}

// readImage answers a read's photo with its media type. 404 no_image for a read with no
// photo, or one whose photo the caller may not see.
func (s *Reads) readImage(r *http.Request) (any, error) {
	ctx := r.Context()
	one, err := s.oneRead(ctx, r.PathValue("id"))
	if err != nil {
		return nil, err
	}
	noImage := problem(http.StatusNotFound, "no_image", "the read has no photo you may see")
	if one.Image == nil || !imageKeyPattern.MatchString(one.Image.Key) {
		return nil, noImage
	}
	body, err := s.blobOf(ctx, one.Image.Key, imageKind, blobstore.Kinds[imageKind])
	if err != nil {
		return nil, err
	}
	if body == nil {
		return nil, noImage
	}
	mediaType := one.Image.MediaType
	headers := map[string]string{"X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=86400, immutable"}
	if !imageTypePattern.MatchString(mediaType) {
		mediaType = "application/octet-stream"
		headers["Content-Disposition"] = "attachment"
	}
	return &crud.Reply{Status: http.StatusOK, MediaType: mediaType, Headers: headers, Body: body}, nil
}

// readDumpOf answers a read's raw dump, the tag_dump blob its dump_key names, as stored (JSON,
// format scadbuddy.mifare_classic_1k.v1 for a MIFARE read, scadbuddy.openprinttag.v1 for an
// OpenPrintTag read). 404 no_dump for a read with none (an NDEF read with no OpenPrintTag record).
func (s *Reads) readDumpOf(r *http.Request) (any, error) {
	ctx := r.Context()
	one, err := s.oneRead(ctx, r.PathValue("id"))
	if err != nil {
		return nil, err
	}
	noDump := problem(http.StatusNotFound, "no_dump", "the read has no raw dump: it read no MIFARE blocks and no OpenPrintTag record")
	if one.DumpKey == nil || *one.DumpKey == "" {
		return nil, noDump
	}
	body, err := s.blobOf(ctx, *one.DumpKey, dumpKind, dumpMax)
	if err != nil {
		return nil, err
	}
	if body == nil {
		return nil, noDump
	}
	if !json.Valid(body) {
		return nil, errors.New("a read's stored dump is not JSON")
	}
	return &crud.Reply{Status: http.StatusOK, MediaType: mediaType, Body: body}, nil
}

// blobOf is the bytes of the blob key, nil when the store has no blob of that key and kind.
// The routes open only a key their read names, and only of the kind that names it.
func (s *Reads) blobOf(ctx context.Context, key, kind string, max int64) ([]byte, error) {
	stream, ref, err := s.Blobs.OpenKey(ctx, key)
	switch {
	case errors.Is(err, blobstore.ErrBlobNotFound):
		return nil, nil
	case errors.Is(err, blobstore.ErrNotConfigured):
		return nil, problem(http.StatusServiceUnavailable, "store_not_configured", "the blob store is not configured")
	case err != nil:
		return nil, err
	}
	defer stream.Close()
	if ref.Kind != kind {
		return nil, nil
	}
	body, err := io.ReadAll(io.LimitReader(stream, max+1))
	if err == nil && int64(len(body)) > max {
		err = fmt.Errorf("the %s blob %s is larger than %d bytes", kind, key, max)
	}
	return body, err
}
