package devices

// The phone's photo, scan and image routes for a task (#8574, plan Task 5). A photo becomes
// an attachment of the entity task:<id> through Python's attachment route, as the device's
// owner; its id is what a photo field's answer takes. A scan is decoded here with the code
// core runs for device reads and code photos, and resolved as GET /codes/{code} resolves;
// nothing is stored. An image is the bytes of an attachment the task's context names.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// photoMax is the most bytes a task photo holds: a scan image's.
var photoMax = blobstore.Kinds["scan_image"]

// photoRole is the role a task photo's attachment is kept under.
const photoRole = "answer"

// taskPhoto is POST /api/v1/devices/task-photo?id=: a JPEG, PNG or WebP photo for a task the
// device follows, kept as an attachment of task:<id>. It answers {attachment_id}; any answer
// of Python's but its 200 comes back as it is.
func (s *Store) taskPhoto(r *http.Request, d Device) (any, error) {
	t, err := s.followedTask(r.Context(), d, r.URL.Query().Get("id"))
	if err != nil {
		return nil, err
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, httpx.WithReason(http.StatusRequestEntityTooLarge, "A photo is too large.", "upload_too_large")
	}
	mediaType := sniff(body)
	if mediaType == "" {
		return nil, invalid("not_a_photo", "A task photo is a JPEG, PNG or WebP image.")
	}
	var form bytes.Buffer
	w := multipart.NewWriter(&form)
	part, err := w.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="file"; filename="photo` + extension(mediaType) + `"`},
		"Content-Type":        {mediaType},
	})
	if err != nil {
		return nil, err
	}
	_, _ = part.Write(body)
	_ = w.WriteField("role", photoRole)
	if err := w.Close(); err != nil {
		return nil, err
	}
	if r.Header.Get("Idempotency-Key") == "" {
		// The same photo of the same task from the same device again is the same attachment.
		sum := sha256.Sum256(append([]byte(d.ID+"\n"+t.ID+"\n"), body...))
		r.Header.Set("Idempotency-Key", "device-photo-"+hex.EncodeToString(sum[:16]))
	}
	reply, err := s.python(r, d, t.ID, RoutePhoto, http.MethodPost,
		"/api/v1/entities/"+url.PathEscape("task:"+t.ID)+"/attachments", w.FormDataContentType(), form.Bytes())
	if err != nil || reply.Status != http.StatusOK {
		return reply, err
	}
	var added struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(reply.Body, &added) != nil || added.ID == "" {
		return reply, nil
	}
	return map[string]any{"attachment_id": added.ID}, nil
}

func extension(mediaType string) string {
	return "." + strings.TrimPrefix(mediaType, "image/")
}

// ScanResult is a task scan's answer: the code read, what it names, and whether the field
// takes it.
type ScanResult struct {
	Code     *string         `json:"code"`
	Resolved *codes.Resolved `json:"resolved"`
	Fits     bool            `json:"fits"`
}

// expects is what a scan or entity field takes: its kinds and codes, none meaning any code.
type expects struct {
	kinds, codes []string
}

func (e expects) take(r *codes.Resolved) bool {
	if r == nil {
		return false
	}
	if len(e.kinds) == 0 && len(e.codes) == 0 {
		return true
	}
	return slices.Contains(e.kinds, r.Kind) || slices.Contains(e.codes, r.Code)
}

// fieldExpects is what field of schema takes, ok false when it is no scan or code entity
// field (tasks/answer_check.py _coded_fields).
func fieldExpects(schema map[string]any, field string) (expects, bool) {
	props, _ := schema["properties"].(map[string]any)
	prop, _ := props[field].(map[string]any)
	switch prop["x-sb-widget"] {
	case "scan":
		var e expects
		raw, _ := prop["expects"].(map[string]any)
		for _, k := range listOf(raw["kinds"]) {
			e.kinds = append(e.kinds, k)
		}
		for _, c := range listOf(raw["codes"]) {
			if r := codeOf(c); r != "" {
				e.codes = append(e.codes, r)
			}
		}
		return e, true
	case "entity":
		kind, _ := prop["kind"].(string)
		if kind == "spool" || kind == "location" {
			return expects{kinds: []string{kind}}, true
		}
	}
	return expects{}, false
}

func listOf(v any) []string {
	items, _ := v.([]any)
	out := []string{}
	for _, item := range items {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// codeOf is a code as codes/parse.py format_code writes it (L-12), "" for no code.
func codeOf(text string) string {
	prefix, number, ok := codes.ParseCode(text)
	if !ok {
		return ""
	}
	return prefix + "-" + strconv.Itoa(number)
}

// tagDump is the tag the app read, as DeviceProtocol.Dump sends it (devices.checkDump): each
// record in the API's NdefRecord shape, snake case (#8910).
type tagDump struct {
	UID     string `json:"uid"`
	Tech    string `json:"tech"`
	Records []struct {
		RecordType string  `json:"record_type"`
		Encoding   *string `json:"encoding"`
		DataHex    *string `json:"data_hex"`
	} `json:"records"`
}

// texts are the record texts a tag holds that may be a code: its text records (UTF-8) and
// its URIs, in order.
func (t tagDump) texts() []string {
	out := []string{}
	for _, rec := range t.Records {
		if rec.DataHex == nil {
			continue
		}
		switch rec.RecordType {
		case "text":
			if rec.Encoding != nil && *rec.Encoding != "utf-8" {
				continue
			}
		case "url", "absolute-url":
		default:
			continue
		}
		if b, err := hex.DecodeString(*rec.DataHex); err == nil {
			out = append(out, string(b))
		}
	}
	return out
}

// taskScan is POST /api/v1/devices/task-scan?id=&field=: what the phone read for a scan or
// entity field, a tag ({"tag": <dump>}) or a photo's raw bytes, decoded and resolved. It
// answers the first code that names something, preferring one the field takes.
func (s *Store) taskScan(r *http.Request, d Device) (any, error) {
	ctx := r.Context()
	t, err := s.followedTask(ctx, d, r.URL.Query().Get("id"))
	if err != nil {
		return nil, err
	}
	want, ok := fieldExpects(t.Schema, r.URL.Query().Get("field"))
	if !ok {
		return nil, invalid("field_not_scannable", "That field of the task takes no scanned code.")
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, httpx.WithReason(http.StatusRequestEntityTooLarge, "A scan is too large.", "upload_too_large")
	}
	var texts []string
	var uid string
	if sniff(body) != "" {
		if s.Decode == nil {
			return nil, httpx.WithReason(http.StatusServiceUnavailable, "Codes in photos are not read here.", "scan_unavailable")
		}
		read, failure := s.Decode(ctx, body)
		if failure != "" {
			return nil, invalid(failure, "The photo could not be read: send a JPEG, PNG or WebP of a code.")
		}
		texts = read
	} else {
		var in struct {
			Tag *tagDump `json:"tag"`
		}
		if json.Unmarshal(body, &in) != nil || in.Tag == nil {
			return nil, invalid("scan_invalid", "A task scan is {\"tag\": <tag dump>} or a photo's bytes.")
		}
		texts, uid = in.Tag.texts(), in.Tag.UID
	}
	var found []*codes.Resolved
	for _, text := range texts {
		res, err := codes.Resolve(ctx, s.Pool, strings.TrimSpace(text))
		if err != nil {
			return nil, err
		}
		if res != nil {
			found = append(found, res)
		}
	}
	if len(found) == 0 && uid != "" {
		res, err := s.spoolOfTag(ctx, uid)
		if err != nil {
			return nil, err
		}
		if res != nil {
			found = append(found, res)
		}
	}
	out := ScanResult{}
	for _, res := range found {
		if want.take(res) {
			out.Resolved, out.Fits = res, true
			break
		}
	}
	if out.Resolved == nil && len(found) > 0 {
		out.Resolved = found[0]
	}
	if out.Resolved != nil {
		out.Code = &out.Resolved.Code
	}
	return out, nil
}

// spoolOfTag is the spool a tag of this UID is bound to now, nil for none: a Bambu spool's
// tag holds no code, only its UID (filament_tag_uids, spools/models.py clean_tag_uid).
func (s *Store) spoolOfTag(ctx context.Context, uid string) (*codes.Resolved, error) {
	clean := cleanUID(uid)
	if clean == "" {
		return nil, nil
	}
	var id string
	err := s.Pool.QueryRow(ctx, `SELECT b.spool_id::text FROM filament_tag_uids u
		JOIN filament_tag_bindings b ON b.tag_id = u.tag_id AND b.unbound_at IS NULL
		WHERE u.uid = $1 ORDER BY b.bound_at DESC LIMIT 1`, clean).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return codes.Resolve(ctx, s.Pool, "scadbuddy:spool:"+id)
}

// cleanUID is tagreads.CleanUID (spools/models.py clean_tag_uid), which this package cannot
// import (tagreads imports it): the last 16 hex digits, upper case, a 4-byte UID with the AMS's
// suffix, "" for none or zeros.
func cleanUID(s string) string {
	var b strings.Builder
	for _, c := range strings.ToUpper(s) {
		if strings.ContainsRune("0123456789ABCDEF", c) {
			b.WriteRune(c)
		}
	}
	digits := b.String()
	if len(digits) > 16 {
		digits = digits[len(digits)-16:]
	}
	if strings.Trim(digits, "0") == "" {
		return ""
	}
	if len(digits) == 8 {
		return digits + "00000100"
	}
	return digits
}

// taskImage is GET /api/v1/devices/task-image?id=&attachment=: the bytes of an attachment
// that an image block of the task's context names, else 404.
func (s *Store) taskImage(r *http.Request, d Device) (any, error) {
	t, err := s.followedTask(r.Context(), d, r.URL.Query().Get("id"))
	if err != nil {
		return nil, err
	}
	attachment := r.URL.Query().Get("attachment")
	entity := ""
	for _, block := range t.Context {
		m, _ := block.(map[string]any)
		img, _ := m["image"].(map[string]any)
		if id, _ := img["attachment_id"].(string); len(m) == 1 && id != "" && id == attachment {
			entity, _ = img["entity"].(string)
			break
		}
	}
	if entity == "" {
		return nil, notFound("image")
	}
	reply, err := s.python(r, d, t.ID, RouteImage, http.MethodGet, "/api/v1/entities/"+url.PathEscape(entity)+
		"/attachments/"+url.PathEscape(attachment)+"/content", "", nil)
	if err != nil {
		return nil, err
	}
	if reply.Status == http.StatusOK && !strings.HasPrefix(reply.MediaType, "image/") {
		// Only an image: a context block may name any attachment.
		return nil, notFound("image")
	}
	return reply, nil
}
