package invoicefiles

// The area invoice-file-uploads (#9283): the page puts an invoice's file in the blob store
// itself, as area scan's photos go (internal/scan). Two public routes, class api:
//
//	POST /api/v1/inventory/invoices/{invoice_id}/file/uploads {name, size, sha256, media_type}
//	POST /api/v1/inventory/invoices/{invoice_id}/file/uploads/{upload_id}/commit
//
// The begin answers a presigned PUT of a staging object (blobstore.BeginUpload), its size,
// type and SHA-256 signed in. The page PUTs the bytes to the store, and may PUT them again on
// the same URL until it expires. The commit checks the bytes' size and SHA-256 and reads their
// type from them (blobstore.CommitFile), keeps them as the blob attachment-<sha256> in the
// form the API's multipart upload keeps them (api/filament_purchasing.py keep_invoice_file),
// so the API's GET …/invoices/{id}/file serves either alike, and then runs
// inventory.InvoiceSetFile as a Temporal standalone activity under a key of the upload's own.
// A commit sent again joins that activity, or reads its stored answer, so it records the file
// once and answers what the first did. The answer is the FileRef {name, media_type, size}.

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/activities"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

const (
	// UploadsArea is the area's name in SCADBUDDY_CORE_AREAS.
	UploadsArea = "invoice-file-uploads"
	// FileMax is the most bytes one invoice file holds.
	FileMax = 32 << 20
	// SetFileActivity is the inventory's activity that records an invoice's file.
	SetFileActivity = "inventory.InvoiceSetFile"
	// uploadKind is the uploads' kind in their tickets. The blob is kept as attachmentKey
	// names it, not under this kind.
	uploadKind = "invoice_file"
	// nameMax is the longest name kept, in characters (orders/attachments.py MAX_FILENAME).
	nameMax      = 255
	uploadsPath  = "/api/v1/inventory/invoices/{invoice_id}/file/uploads"
	commitPath   = uploadsPath + "/{upload_id}/commit"
	callerPrefix = "invoice-file:"
	// The activity's timeouts, as Python's InventoryCore.write sets them.
	scheduleToClose  = 24 * time.Hour
	startToClose     = 30 * time.Second
	retryMaxInterval = 30 * time.Second
	// CommitWait is how long a commit waits for the activity before it answers 503
	// file_pending (Python's InventoryCore.write waits as long before its 202).
	CommitWait = 15 * time.Second
)

// MediaTypes are the types an invoice's file may be: a PDF or a photo a browser shows.
var MediaTypes = []string{"application/pdf", "image/jpeg", "image/png", "image/webp"}

var uploadKinds = map[string]int64{uploadKind: FileMax}

// ErrPending is a write that did not answer within its wait: it may still run, and a commit
// sent again joins it.
var ErrPending = errors.New("invoicefiles: the file's record is still being written")

// Writes runs inventory.InvoiceSetFile for in, or joins its run under the same key, and
// answers its answer.
type Writes interface {
	SetFile(ctx context.Context, in activities.Input) (store.Answer, error)
}

// TemporalWrites starts the activity on the inventory's task queue, as Python's
// InventoryCore.write starts every inventory write (inventory/core_client.py): its id is
// store.ActivityID of the key, a start while it runs joins it, and a start after it
// succeeded reads its answer.
type TemporalWrites struct {
	Client client.Client
	Queue  string
	// Wait replaces CommitWait when set.
	Wait time.Duration
}

func (w TemporalWrites) SetFile(ctx context.Context, in activities.Input) (store.Answer, error) {
	id := store.ActivityID(SetFileActivity, in.Key)
	handle, err := w.Client.ExecuteActivity(ctx, client.StartActivityOptions{
		ID:                       id,
		TaskQueue:                w.Queue,
		ScheduleToCloseTimeout:   scheduleToClose,
		StartToCloseTimeout:      startToClose,
		ActivityIDConflictPolicy: enumspb.ACTIVITY_ID_CONFLICT_POLICY_USE_EXISTING,
		ActivityIDReusePolicy:    enumspb.ACTIVITY_ID_REUSE_POLICY_ALLOW_DUPLICATE_FAILED_ONLY,
		RetryPolicy:              &temporal.RetryPolicy{MaximumInterval: retryMaxInterval},
		Summary:                  "InvoiceSetFile invoice:" + in.Params["invoice_id"],
	}, SetFileActivity, in)
	var started *serviceerror.ActivityExecutionAlreadyStarted
	switch {
	case errors.As(err, &started):
		// It succeeded before: its answer is the answer.
		handle = w.Client.GetActivityHandle(client.GetActivityHandleOptions{ActivityID: id})
	case err != nil:
		return store.Answer{}, fmt.Errorf("start %s: %w", SetFileActivity, err)
	}
	wait := w.Wait
	if wait <= 0 {
		wait = CommitWait
	}
	waiting, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	var answer store.Answer
	if err := handle.Get(waiting, &answer); err != nil {
		// The client can end the poll with a deadline error before waiting's own
		// timer marks it done; either way the wait ran out, not the caller.
		var deadline *serviceerror.DeadlineExceeded
		ranOut := waiting.Err() != nil || errors.As(err, &deadline) || errors.Is(err, context.DeadlineExceeded)
		if ranOut && ctx.Err() == nil {
			return store.Answer{}, ErrPending
		}
		return store.Answer{}, fmt.Errorf("%s: %w", SetFileActivity, err)
	}
	return answer, nil
}

// Uploads serves the area over the pool, the blob store and the inventory's writes.
type Uploads struct {
	Pool   *pgxpool.Pool
	Blobs  *blobstore.Blobs
	Writes Writes
}

// Public are the area's routes.
func (u *Uploads) Public() []auth.Public {
	route := func(p string, handle func(*http.Request) (any, error), maxBody int64) auth.Public {
		return auth.Public{
			Pattern: "POST " + p,
			Route:   auth.Route{Class: "api", Template: p},
			Handler: crud.Serve(handle, maxBody),
		}
	}
	return []auth.Public{route(uploadsPath, u.begin, beginBodyMax), route(commitPath, u.commit, 0)}
}

// principal is who the request is from, as orders/actor.py current_actor names a browser's
// request: the signed-in person, else no one ("").
func principal(ctx context.Context) string {
	if c := auth.CallerOf(ctx); c.Principal != "" && (c.Kind == auth.KindPerson || c.Kind == auth.KindToken) {
		return c.Principal
	}
	return ""
}

// uploader is the upload's caller in its ticket: the invoice, the file's name (base64url, so
// it holds no colon or newline) and the person, so only the same person's commit of the same
// invoice takes it, and the commit knows the name begin was given.
func uploader(invoiceID, name, who string) string {
	return callerPrefix + invoiceID + ":" + base64.RawURLEncoding.EncodeToString([]byte(name)) + ":" + who
}

// uploaded reads uploader's caller back: the name, when it is this invoice's and this
// person's upload.
func uploaded(caller, invoiceID, who string) (string, bool) {
	rest, ok := strings.CutPrefix(caller, callerPrefix+invoiceID+":")
	if !ok {
		return "", false
	}
	encoded, person, ok := strings.Cut(rest, ":")
	if !ok || person != who {
		return "", false
	}
	name, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil || !utf8.Valid(name) {
		return "", false
	}
	return string(name), true
}

// attachmentKey is the blob the bytes are kept as (orders/attachments.py blob_key).
func attachmentKey(sha string) string { return "attachment-" + sha }

var controls = regexp.MustCompile(`[\x00-\x1f\x7f]`)

// CleanName is orders/attachments.py clean_filename: the last path segment of what was
// sent, without control characters, at most nameMax characters with its extension kept;
// "file" when nothing is left.
func CleanName(sent string) string {
	name := path.Base("/" + strings.ReplaceAll(sent, `\`, "/"))
	name = strings.TrimSpace(controls.ReplaceAllString(name, ""))
	if name == "" || name == "." || name == ".." || name == "/" {
		return "file"
	}
	runes := []rune(name)
	if len(runes) <= nameMax {
		return name
	}
	if dot := strings.LastIndex(name, "."); dot >= 0 {
		ext := []rune(name[dot+1:])
		if len(ext) > 0 && len(ext) < 16 {
			stem := []rune(name[:dot])
			return string(stem[:nameMax-len(ext)-1]) + "." + string(ext)
		}
	}
	return string(runes[:nameMax])
}

// sniff is the type of a file from its first bytes (orders/attachments.py sniff), "" for
// none of MediaTypes.
func sniff(head []byte) string {
	s := string(head)
	switch {
	case strings.HasPrefix(s, "%PDF-"):
		return "application/pdf"
	case strings.HasPrefix(s, "\x89PNG\r\n\x1a\n"):
		return "image/png"
	case strings.HasPrefix(s, "\xff\xd8\xff"):
		return "image/jpeg"
	case len(s) >= 12 && s[:4] == "RIFF" && s[8:12] == "WEBP":
		return "image/webp"
	}
	return ""
}

func notSupported(detail string) error {
	return httpx.WithReason(http.StatusUnsupportedMediaType, detail, "file_not_supported")
}

// refusal is the store's refusal of the invoice as the routes answer it, its code the reason.
func refusal(err error) error {
	var refused *problem.Refused
	if errors.As(err, &refused) {
		return httpx.WithReason(refused.Status, refused.Detail, refused.Code)
	}
	return err
}

// mediaUploadSetting is core/settings.py's media_upload_max_bytes, the most bytes the API's
// multipart routes take (api/limits.py BodySizeGate), an invoice's file among them.
const mediaUploadSetting = "media_upload_max_bytes"

// readFileLimit is fileLimit over the setting's row, read at each begin: Settings can change
// it while core runs.
func (u *Uploads) readFileLimit(ctx context.Context) (int64, error) {
	var stored []byte
	err := u.Pool.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, mediaUploadSetting).Scan(&stored)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return 0, err
	}
	lookupEnv := os.LookupEnv
	if u.Blobs != nil && u.Blobs.LookupEnv != nil {
		lookupEnv = u.Blobs.LookupEnv
	}
	return fileLimit(ctx, stored, lookupEnv), nil
}

// fileLimit is the most bytes begin takes: FileMax, or media_upload_max_bytes when that is
// lower. The setting resolves as backend/scadbuddy/library/settings_store.py does: its stored
// row (nil when there is none) when core/settings.py check_value takes it, else
// SCADBUDDY_MEDIA_UPLOAD_MAX_BYTES, else the default, core/config.py
// DEFAULT_MEDIA_UPLOAD_MAX_BYTES (1 GiB), which is above FileMax.
func fileLimit(ctx context.Context, stored []byte, lookupEnv func(string) (string, bool)) int64 {
	limit := int64(FileMax)
	if stored != nil {
		decoder := json.NewDecoder(bytes.NewReader(stored))
		decoder.UseNumber()
		var v any
		if decoder.Decode(&v) == nil {
			if n, ok := positiveInt(v); ok {
				return min(limit, n)
			}
		}
		slog.WarnContext(ctx, "ignoring a stored setting this version refuses", "setting", mediaUploadSetting)
	}
	if v, ok := lookupEnv("SCADBUDDY_" + strings.ToUpper(mediaUploadSetting)); ok {
		if n, ok := positiveInt(v); ok {
			return min(limit, n)
		}
		// Python's API does not start with it.
		slog.WarnContext(ctx, "ignoring an environment setting the API refuses", "setting", mediaUploadSetting)
	}
	return limit
}

// positiveInt is pydantic's lax int above 0 (core/settings.py `gt=0`): a JSON integer, a
// whole float, a string of an integer with space around it, or true. One past int64 is
// math.MaxInt64, as far past FileMax as Python's integer.
func positiveInt(v any) (int64, bool) {
	var n int64
	switch v := v.(type) {
	case bool:
		if v {
			n = 1
		}
	case json.Number:
		if i, ok := parseInt(v.String()); ok {
			n = i
		} else if f, err := v.Float64(); err == nil && f == math.Trunc(f) {
			// float64(math.MaxInt64) is 2^63, one past int64: converted, it would overflow.
			if f >= math.MaxInt64 {
				n = math.MaxInt64
			} else {
				n = int64(f)
			}
		}
	case string:
		n, _ = parseInt(strings.TrimSpace(v))
	}
	return n, n > 0
}

// parseInt is s as a base-10 integer; one past int64 is math.MaxInt64 or math.MinInt64.
func parseInt(s string) (int64, bool) {
	n, err := strconv.ParseInt(s, 10, 64)
	if errors.Is(err, strconv.ErrRange) {
		return n, true
	}
	return n, err == nil
}

// begin answers a presigned PUT of the invoice's file: {name, size, sha256, media_type}, the
// type one of MediaTypes, at most fileLimit bytes. An invoice that is not there is a 404
// invoice_not_found before any upload is signed.
func (u *Uploads) begin(r *http.Request) (any, error) {
	ctx := r.Context()
	id := r.PathValue("invoice_id")
	body, err := crud.ReadBody(r, "name", "size", "sha256", "media_type")
	if err != nil {
		return nil, err
	}
	name := body.Text("name", 1, fileNameInput)
	size := body.Int("size", 0)
	sum := body.Match("sha256", 64, 64, sha256Pattern)
	mediaType := body.Text("media_type", 1, 129)
	if err := body.Err(); err != nil {
		return nil, err
	}
	switch {
	case !contains(MediaTypes, mediaType):
		return nil, notSupported("an invoice's file is a PDF, or a JPEG, PNG or WebP photo")
	case size == 0:
		return nil, httpx.WithReason(http.StatusUnprocessableEntity, "the file is empty", "file_empty")
	}
	limit, err := u.readFileLimit(ctx)
	if err != nil {
		return nil, err
	}
	if size > limit {
		detail := fmt.Sprintf("the file is %d bytes; an invoice's file is at most %d", size, limit)
		if limit < FileMax {
			detail += " (media_upload_max_bytes in Settings)"
		}
		return nil, httpx.WithReason(http.StatusRequestEntityTooLarge, detail, "upload_too_large")
	}
	if _, err := store.InvoiceFileGet(ctx, u.Pool, id); err != nil {
		var refused *problem.Refused
		if !errors.As(err, &refused) || refused.Code != "invoice_file_not_found" {
			return nil, refusal(err)
		}
	}
	return u.Blobs.BeginUpload(ctx, uploader(id, CleanName(name), principal(ctx)), uploadKinds, uploadKind, size, sum, mediaType)
}

// fileNameInput is the longest name begin takes, before CleanName keeps at most nameMax.
const fileNameInput = 1024

// beginBodyMax bounds a begin's JSON: a name of fileNameInput characters and the rest.
const beginBodyMax = 8 << 10

func contains(list []string, s string) bool {
	for _, one := range list {
		if one == s {
			return true
		}
	}
	return false
}

// commit keeps the upload's bytes and records them as the invoice's file. Bytes that are not
// the type begin was given are a 415 file_not_supported, and nothing is recorded.
func (u *Uploads) commit(r *http.Request) (any, error) {
	ctx := r.Context()
	id := r.PathValue("invoice_id")
	who := principal(ctx)
	var name string
	accept := func(caller string) bool {
		got, ok := uploaded(caller, id, who)
		name = got
		return ok
	}
	check := func(mediaType string, head []byte) error {
		if found := sniff(head); found != mediaType {
			if found == "" {
				return notSupported("the file's bytes are not a PDF or a photo")
			}
			return notSupported(fmt.Sprintf("the file's bytes are a %s, not the %s it was sent as", found, mediaType))
		}
		return nil
	}
	done, err := u.Blobs.CommitFile(ctx, accept, uploadKinds, r.PathValue("upload_id"), attachmentKey, check)
	if err != nil {
		return nil, err
	}
	var actor any
	if who != "" {
		actor = who
	}
	by, _ := json.Marshal(map[string]any{"kind": "browser", "principal": actor, "session": nil, "run_id": nil})
	file, _ := json.Marshal(wire.InvoiceFile{Key: done.Key, Name: name, MediaType: done.MediaType, Size: done.Size})
	answer, err := u.Writes.SetFile(ctx, activities.Input{
		// Python's operation_key shape, under a key no other upload has.
		Key:    "browser:" + who + ":invoice-file-upload:" + done.Nonce,
		Actor:  by,
		Params: map[string]string{"invoice_id": id},
		Body:   file,
	})
	switch {
	case errors.Is(err, ErrPending):
		return nil, httpx.WithReason(http.StatusServiceUnavailable,
			"The file is stored, and its record is still being written. Commit the upload again.", "file_pending")
	case err != nil:
		return nil, httpx.WithReason(http.StatusServiceUnavailable,
			"ScadBuddy's background service did not answer. The file is stored; commit the upload again.", "inventory_unavailable")
	}
	if answer.Status >= http.StatusBadRequest {
		return nil, answered(answer)
	}
	return json.RawMessage(answer.Body), nil
}

// answered is the activity's refusal as the route answers it: its status, detail and type,
// its code as the reason too.
func answered(a store.Answer) error {
	var body struct {
		Type   string `json:"type"`
		Detail string `json:"detail"`
		Code   string `json:"code"`
	}
	_ = json.Unmarshal(a.Body, &body)
	return &httpx.Problem{Status: a.Status, Detail: body.Detail, Type: body.Type,
		Extensions: []httpx.Field{{Key: "code", Value: body.Code}, {Key: "reason", Value: body.Code}}}
}
