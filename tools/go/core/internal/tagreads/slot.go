package tagreads

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// SlotPath records the tag an AMS slot reports as a read (#7905): the tray of the printer's
// latest printer_reports row.
const SlotPath = "/api/v1/filament/tags/reads/slot"

const (
	// slotBodyMax bounds the slot route's body: printer_id, ams_id and tray_id.
	slotBodyMax = 1 << 10
	// slotTextMax bounds each string the slot read copies from the report, in runes.
	slotTextMax = 64
	// amsIDMax and trayIDMax are the slot's bounds: an AMS unit's id (254 and 255 are the
	// external holders, which have no AMS tray) and a tray of a unit.
	amsIDMax  = 253
	trayIDMax = 3
	// amsReport is the format of a slot read's decoded fields.
	amsReport = "ams_report"
)

// slotStrings are the tray's string fields a slot read copies into decoded; slotNumbers its
// number fields.
var (
	slotStrings = []string{"tray_info_idx", "tray_type", "tray_sub_brands", "tray_color", "tray_weight",
		"tray_diameter", "nozzle_temp_min", "nozzle_temp_max", "tag_uid", "tray_uuid"}
	slotNumbers = []string{"remain"}
)

// The shapes candidates.go traySeen takes for a unit's and a tray's id.
var (
	unitIDPattern = regexp.MustCompile(`^[0-9]{1,3}$`)
	trayIDPattern = regexp.MustCompile(`^[0-9]{1,2}$`)
)

// slotRoute is the slot route's public route.
func (s *Reads) slotRoute() auth.Public {
	return auth.Public{
		Pattern: "POST " + SlotPath,
		Route:   auth.Route{Class: "api", Template: SlotPath},
		Handler: crud.Serve(s.slot, 0),
	}
}

// slotIn is the slot route's body, checked.
type slotIn struct {
	printerID     string
	amsID, trayID int
}

// slotInvalid is the slot route's 422 for a body of the wrong shape. Its loc names the member
// loc, or the whole body when loc is "".
func slotInvalid(loc, msg string) *httpx.Problem {
	at := []string{"body"}
	if loc != "" {
		at = append(at, loc)
	}
	p := httpx.Invalid(httpx.Issue{Loc: at, Msg: msg})
	p.Extensions = append(p.Extensions, httpx.Field{Key: "code", Value: "slot_invalid"})
	return p
}

// parseSlot checks the slot route's body: {printer_id, ams_id, tray_id} and nothing else.
func parseSlot(r *http.Request) (slotIn, error) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, slotBodyMax+1))
	if err != nil || len(raw) > slotBodyMax {
		return slotIn{}, slotInvalid("", "the body is at most 1 KiB of JSON")
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil {
		return slotIn{}, slotInvalid("", "the body is an object {printer_id, ams_id, tray_id}")
	}
	for name := range fields {
		if name != "printer_id" && name != "ams_id" && name != "tray_id" {
			return slotIn{}, slotInvalid(name, "the body has only printer_id, ams_id and tray_id")
		}
	}
	var out slotIn
	var printer *string
	if json.Unmarshal(fields["printer_id"], &printer) != nil || printer == nil || !crud.IsUUID(strings.ToLower(*printer)) {
		return slotIn{}, slotInvalid("printer_id", "printer_id is a printer's id")
	}
	out.printerID = strings.ToLower(*printer)
	for _, f := range []struct {
		name string
		max  int
		into *int
	}{{"ams_id", amsIDMax, &out.amsID}, {"tray_id", trayIDMax, &out.trayID}} {
		var n *int
		if json.Unmarshal(fields[f.name], &n) != nil || n == nil || *n < 0 || *n > f.max {
			return slotIn{}, slotInvalid(f.name, f.name+" is a whole number from 0 to "+strconv.Itoa(f.max))
		}
		*f.into = *n
	}
	return out, nil
}

// betweenSlotTagAndInsert, when set, runs between slot's tag lookup and its insert. It is for
// tests only, which fold the tag there; it is nil in production.
var betweenSlotTagAndInsert func()

// slot records the tag that an AMS slot of the printer's printer_reports row holds as a read of
// source ams, and answers it as the one-read route does, with 201. It writes that row only:
// no tag, no tag kind, no raw_blob and no blob hold. An AMS report gives no blocks, so the
// read has no dump.
func (s *Reads) slot(r *http.Request) (any, error) {
	ctx := r.Context()
	in, err := parseSlot(r)
	if err != nil {
		return nil, err
	}
	var (
		units  *string
		seenAt time.Time
	)
	err = s.Pool.QueryRow(ctx, `SELECT (report->'ams'->'ams')::text, seen_at FROM printer_reports
 WHERE printer_id = $1::uuid`, in.printerID).Scan(&units, &seenAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, problem(http.StatusConflict, "no_report", "the printer has sent no report")
	}
	if err != nil {
		return nil, err
	}
	tray := trayOf(units, in.amsID, in.trayID)
	if tray == nil {
		return nil, problem(http.StatusNotFound, "slot_not_found", "the printer's report has no such AMS tray")
	}
	trayUUID, uid := cleanTray(stringOf(tray["tray_uuid"])), CleanUID(stringOf(tray["tag_uid"]))
	if trayUUID == "" && uid == "" {
		return nil, problem(http.StatusConflict, "no_tag", "the AMS tray reports no tag")
	}
	decoded, _ := json.Marshal(slotDecoded(tray, seenAt, trayUUID != ""))
	text := func(v string) any {
		if v == "" {
			return nil
		}
		return v
	}
	var id string
	for range tries {
		var tagID string
		tagID, err = s.slotTag(ctx, trayUUID, uid)
		if err != nil {
			return nil, err
		}
		if betweenSlotTagAndInsert != nil {
			betweenSlotTagAndInsert()
		}
		err = s.Pool.QueryRow(ctx, `INSERT INTO filament_tag_reads
 (tag_id, source, actor, uid, tray_uuid, decoded, printer_id, ams_id, tray_id)
 VALUES ($1::uuid, 'ams', $2, $3, $4, $5::jsonb, $6::uuid, $7, $8) RETURNING id::text`,
			tagID, actorOf(auth.CallerOf(ctx)), text(uid), text(trayUUID), string(decoded),
			in.printerID, in.amsID, in.trayID).Scan(&id)
		var pg *pgconn.PgError
		if errors.As(err, &pg) && pg.Code == "23503" {
			// A fold removed the tag between the lookup and the insert: look again.
			continue
		}
		break
	}
	if err != nil {
		return nil, err
	}
	answer, err := s.answerOf(ctx, id)
	if err != nil {
		return nil, err
	}
	return &crud.Reply{Status: http.StatusCreated, Value: answer}, nil
}

// slotTag is the tag of the tray UUID, else of the UID (both cleaned, "" for none), or 404
// tag_not_found.
func (s *Reads) slotTag(ctx context.Context, trayUUID, uid string) (string, error) {
	for _, q := range []struct{ sql, arg string }{{trayTag, trayUUID}, {uidTag, uid}} {
		if q.arg == "" {
			continue
		}
		var id string
		err := s.Pool.QueryRow(ctx, q.sql, q.arg).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		return id, err
	}
	return "", problem(http.StatusNotFound, "tag_not_found", "no tag has the tray's tray UUID or UID")
}

// trayOf is the tray trayID of the unit amsID in a report's ams.ams, or nil. A unit or a tray
// of another shape is skipped, as candidates.go traySeen skips it.
func trayOf(units *string, amsID, trayID int) map[string]json.RawMessage {
	if units == nil {
		return nil
	}
	var list []json.RawMessage
	if json.Unmarshal([]byte(*units), &list) != nil {
		return nil
	}
	for _, raw := range list {
		var unit map[string]json.RawMessage
		if json.Unmarshal(raw, &unit) != nil || unit == nil || idOf(unit["id"], unitIDPattern) != amsID {
			continue
		}
		var trays []json.RawMessage
		if json.Unmarshal(unit["tray"], &trays) != nil {
			continue
		}
		for _, raw := range trays {
			var tray map[string]json.RawMessage
			if json.Unmarshal(raw, &tray) == nil && tray != nil && idOf(tray["id"], trayIDPattern) == trayID {
				return tray
			}
		}
	}
	return nil
}

// idOf is a unit's or a tray's id as Postgres's ->> gives it (a string, or a number's text)
// when that text matches pattern, else -1.
func idOf(raw json.RawMessage, pattern *regexp.Regexp) int {
	var text string
	if json.Unmarshal(raw, &text) != nil {
		var n json.Number
		if json.Unmarshal(raw, &n) != nil {
			return -1
		}
		text = n.String()
	}
	if !pattern.MatchString(text) {
		return -1
	}
	n, err := strconv.Atoi(text)
	if err != nil {
		return -1
	}
	return n
}

// stringOf is raw as a JSON string, "" for any other value.
func stringOf(raw json.RawMessage) string {
	var s string
	_ = json.Unmarshal(raw, &s)
	return s
}

// slotDecoded is a slot read's decoded fields: the format, the decoder version, when the
// printer reported the tray, whether it is a Bambu tag (true when the tray's tray UUID is not
// empty or all zeros, cleanTray), and the tray's fields of the right JSON type, each string cut
// to slotTextMax runes.
func slotDecoded(tray map[string]json.RawMessage, seenAt time.Time, bambu bool) map[string]any {
	out := map[string]any{
		"format":          amsReport,
		"decoder_version": 1,
		"reported_at":     seenAt.UTC().Format(time.RFC3339Nano),
		"bambu":           bambu,
	}
	for _, name := range slotStrings {
		var s *string
		if json.Unmarshal(tray[name], &s) == nil && s != nil {
			out[name] = cutRunes(*s, slotTextMax)
		}
	}
	for _, name := range slotNumbers {
		var n *float64
		if json.Unmarshal(tray[name], &n) == nil && n != nil && !math.IsInf(*n, 0) && !math.IsNaN(*n) {
			out[name] = *n
		}
	}
	return out
}

// cutRunes is s cut to at most max runes.
func cutRunes(s string, max int) string {
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	return string([]rune(s)[:max])
}
