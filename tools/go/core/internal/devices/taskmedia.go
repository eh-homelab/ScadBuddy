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
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// photoMax is the most bytes a task photo holds: a scan image's.
var photoMax = blobstore.Kinds["scan_image"]

// photoRole is the role a task photo's attachment is kept under.
const photoRole = "answer"

// photosMax is the most photos task-photos lists, newest first.
const photosMax = 50

// target is where a photo or file field's upload goes (#9003): its entity ("task:<id>" with
// no attach_to), the attachment's role, whether the field has an attach_to, and the code core
// resolved to that entity (a field's attach_to only), which Python checks again.
type target struct {
	entity, role, code string
	attached           bool
}

// uploadField is the photo or file field of t's schema the query names, or the one such field
// when the query names none (an app from before #9003). ok false when there is none.
func uploadField(t DeviceTask, field string) (map[string]any, bool) {
	props, _ := t.Schema["properties"].(map[string]any)
	isUpload := func(raw any) (map[string]any, bool) {
		prop, _ := raw.(map[string]any)
		w, _ := prop["x-sb-widget"].(string)
		return prop, w == "photo" || w == "file"
	}
	if field != "" {
		return isUpload(props[field])
	}
	var found map[string]any
	for _, raw := range props {
		if prop, ok := isUpload(raw); ok {
			if found != nil {
				return nil, false
			}
			found = prop
		}
	}
	return found, found != nil
}

// anyAttached is whether a photo or file field of t's schema has an attach_to.
func anyAttached(t DeviceTask) bool {
	props, _ := t.Schema["properties"].(map[string]any)
	for _, raw := range props {
		prop, _ := raw.(map[string]any)
		if w, _ := prop["x-sb-widget"].(string); (w == "photo" || w == "file") && prop["attach_to"] != nil {
			return true
		}
	}
	return false
}

// attachTarget is where an upload for field of t goes (tasks/widgets.py attach_to): the task,
// a fixed entity, or the row source (a code) names when the field attaches to a scan or entity
// field and that field takes the row. The answer route checks the same again.
func (s *Store) attachTarget(ctx context.Context, t DeviceTask, field, source string) (target, error) {
	prop, ok := uploadField(t, field)
	if !ok {
		return target{}, invalid("field_not_upload", "That field of the task takes no photo or file.")
	}
	role, _ := prop["role"].(string)
	switch to := prop["attach_to"].(type) {
	case string:
		if role == "" {
			role = defaultRole(prop)
		}
		return target{entity: to, role: role, attached: true}, nil
	case map[string]any:
		name, _ := to["field"].(string)
		want, ok := fieldExpects(t.Schema, name)
		if !ok {
			return target{}, invalid("field_not_upload", "That field of the task attaches to no scan field.")
		}
		if role == "" {
			role = defaultRole(prop)
		}
		res, err := codes.Resolve(ctx, s.Pool, strings.TrimSpace(source))
		if err != nil {
			return target{}, err
		}
		if strings.TrimSpace(source) == "" || res == nil || res.Archived || !want.take(res) {
			return target{}, invalid("attach_source_unresolved",
				"Scan the field this photo goes on first: it names nothing the field takes yet.")
		}
		return target{entity: res.Kind + ":" + res.ID, role: role, code: res.Code, attached: true}, nil
	}
	return target{entity: "task:" + t.ID, role: photoRole}, nil
}

// defaultRole is an attached upload's role when its field names none: photo for a photo.
func defaultRole(prop map[string]any) string {
	if prop["x-sb-widget"] == "photo" {
		return "photo"
	}
	return "other"
}

// taskPhoto is POST /api/v1/devices/task-photo?id=&field=&source=: a JPEG, PNG or WebP photo
// for a task the device follows, kept as an attachment of task:<id>, or of the entity the
// field's attach_to names (#9003; source is the code its scan field holds). With no field
// named, on a task of several photo or file fields where one has an attach_to, 422
// field_not_upload. It answers {attachment_id}; any answer of Python's but its 200 comes back
// as it is.
func (s *Store) taskPhoto(r *http.Request, d Device) (any, error) {
	q := r.URL.Query()
	t, err := s.followedTask(r.Context(), d, q.Get("id"))
	if err != nil {
		return nil, err
	}
	to := target{entity: "task:" + t.ID, role: photoRole}
	_, has := uploadField(t, q.Get("field"))
	if !has && q.Get("field") == "" && anyAttached(t) {
		// An app from before #9003, on a task of several photo or file fields: the answer
		// check would refuse a task photo for the one that attaches elsewhere.
		return nil, invalid("field_not_upload",
			"The task has several photo or file fields and the app names none: update the app.")
	}
	if has || q.Get("field") != "" {
		if to, err = s.attachTarget(r.Context(), t, q.Get("field"), q.Get("source")); err != nil {
			return nil, err
		}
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
	_ = w.WriteField("role", to.role)
	if err := w.Close(); err != nil {
		return nil, err
	}
	if r.Header.Get("Idempotency-Key") == "" {
		// The same photo of the same task from the same device again is the same attachment.
		seed := d.ID + "\n" + t.ID + "\n"
		if to.attached {
			seed += to.entity + "\n"
		}
		sum := sha256.Sum256(append([]byte(seed), body...))
		r.Header.Set("Idempotency-Key", "device-photo-"+hex.EncodeToString(sum[:16]))
	}
	path := "/api/v1/entities/" + url.PathEscape(to.entity) + "/attachments"
	if to.attached {
		// Python checks the assertion against the task, and that it attaches here: for a
		// field's attach_to, that the code core resolved names this row.
		path += "?task=" + url.QueryEscape(t.ID)
		if to.code != "" {
			path += "&source=" + url.QueryEscape(to.code)
		}
	}
	reply, err := s.python(r, d, t.ID, RoutePhoto, http.MethodPost, path, w.FormDataContentType(), form.Bytes())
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

// Photo is one image attachment task-photos lists.
type Photo struct {
	ID        string    `json:"id"`
	Filename  string    `json:"filename"`
	MediaType string    `json:"media_type"`
	Role      string    `json:"role"`
	CreatedAt crud.Time `json:"created_at"`
}

// taskPhotos is GET /api/v1/devices/task-photos?id=&field=&source=: the image attachments of
// the entity a photo field's attach_to names (#9003), newest first, for the phone to offer
// beside "Take a photo". 422 field_not_attached for a field with no attach_to.
func (s *Store) taskPhotos(r *http.Request, d Device) (any, error) {
	ctx := r.Context()
	q := r.URL.Query()
	t, err := s.followedTask(ctx, d, q.Get("id"))
	if err != nil {
		return nil, err
	}
	to, err := s.attachTarget(ctx, t, q.Get("field"), q.Get("source"))
	if err != nil {
		return nil, err
	}
	if !to.attached {
		return nil, invalid("field_not_attached", "That field keeps its photo on the task: it offers no photos.")
	}
	rows, err := s.Pool.Query(ctx, `SELECT id::text, filename, media_type, role, created_at
		FROM entity_attachments WHERE subject = $1 AND kind = 'image'
		ORDER BY created_at DESC, id DESC LIMIT $2`, to.entity, photosMax)
	if err != nil {
		return nil, err
	}
	photos, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Photo, error) {
		var p Photo
		err := row.Scan(&p.ID, &p.Filename, &p.MediaType, &p.Role, &p.CreatedAt)
		return p, err
	})
	if err != nil {
		return nil, err
	}
	if photos == nil {
		photos = []Photo{}
	}
	return map[string]any{"entity": to.entity, "photos": photos}, nil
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
// that an image block of the task's context names, else 404. With field= (and source=), an
// attachment of the entity that photo field's attach_to names (#9003): Python serves only an
// attachment of that entity.
func (s *Store) taskImage(r *http.Request, d Device) (any, error) {
	q := r.URL.Query()
	t, err := s.followedTask(r.Context(), d, q.Get("id"))
	if err != nil {
		return nil, err
	}
	attachment := q.Get("attachment")
	entity := ""
	if q.Get("field") != "" {
		to, err := s.attachTarget(r.Context(), t, q.Get("field"), q.Get("source"))
		if err != nil {
			return nil, err
		}
		if to.attached {
			entity = to.entity
		}
	}
	for _, block := range t.Context {
		if entity != "" {
			break
		}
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
